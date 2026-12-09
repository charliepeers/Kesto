// Waiting until they've stopped typing.
//
// People text in bursts: "hey", "quick question", "can we move friday", three messages in six
// seconds. An agent that answers each one as it lands answers the first before the question
// has arrived, and then talks over the rest. So a message doesn't start a turn. It starts a
// wait:
//   1. `quietMs` after it arrived, look again. If a newer message came in, that one's wait
//      decides and this one is done. Only the newest message goes on.
//   2. While they're typing (the provider says so), keep waiting, a second at a time, for
//      `maxWaitMs` at most: a draft left open in the text box mustn't hold the answer forever.
//   3. Then take the turn: one at a time per chat, behind a lock, answering everything that's
//      waiting as one batch. Nobody queues for the lock. Whoever holds it looks again when its
//      turn ends, waits the same way, and answers what arrived meanwhile.
//
// The lock is a lease. It's renewed while the turn runs, so a turn that takes longer than the
// lease is still the only one, and it runs out only when whatever held it has died or hung: a
// turn is renewed for `maxTurnSeconds` and no longer.
//
// The state lives behind `BurstStore`, because where it can live depends on where you run:
//   - One long-running process (a laptop, a VM, a hackathon demo): `Bursts` below keeps it in
//     memory and is all you need.
//   - Serverless (each webhook is its own short-lived invocation, maybe several at once): keep
//     it in your database and call `afterBurst` from each invocation. The lock then has to be
//     a row that only one writer can win. Set `rounds` too, and sweep for what's left: an
//     invocation killed at its wall clock answers nothing more.
// The defaults: 2.5 s of quiet, 15 s at most while they type, and a typing signal believed for
// 20 s if no "stopped" ever follows it.

export interface BurstStore<M> {
  // The id of their newest message that hasn't been answered, or null.
  latestUnanswered(chatId: string): Promise<string | null>;
  // Until when they count as typing (ms since the epoch), or null.
  typingUntil(chatId: string): Promise<number | null>;
  // Take the chat's turn lock for `seconds`: true if this token now holds it. Must be atomic.
  // Called again with the token that holds it, it extends the lock by `seconds` from now.
  claim(chatId: string, token: string, seconds: number): Promise<boolean>;
  // Give the lock back, if this token holds it. If this fails the lock runs out by itself, and
  // a message that arrives before it has is answered with the next one (or by your sweep).
  release(chatId: string, token: string): Promise<void>;
  // Everything of theirs that's waiting for an answer, oldest first.
  unanswered(chatId: string): Promise<M[]>;
  // The batch has been answered (or given up on): it's no longer waiting. If this fails after
  // the answer went out, the batch is answered again with their next message: store what you
  // sent as you send it (send.ts, onSent), so a second turn can see the first one's texts.
  markAnswered(chatId: string, batch: M[]): Promise<void>;
}

export interface BurstOptions<M> {
  // Called with everything that's waiting, once the burst is over. Never twice at once for one
  // chat. If it throws, the batch is still marked answered (see `onError`).
  answer: (chatId: string, batch: M[]) => Promise<void>;
  // Quiet time after a message before it's answered. 2500 by default.
  quietMs?: number;
  // The longest the wait goes on because they're typing. 15000 by default.
  maxWaitMs?: number;
  // How often typing is looked at again. 1000 by default.
  pollMs?: number;
  // How long the turn lock lasts without being renewed, in seconds. 120 by default. A running
  // turn renews it every third of that, so this is how long a chat waits after a crash, not
  // how long a turn may take.
  lockSeconds?: number;
  // How long a running turn goes on renewing its lock, in seconds. 900 by default (15
  // minutes). A turn still running then is taken for hung: its lock is left to run out, and
  // the chat is answered again from whatever is waiting, that turn's batch included. Without
  // this an `answer` that never settles would hold its chat for good.
  maxTurnSeconds?: number;
  // How many turns in a row one call takes when they keep texting while it answers. No limit
  // by default: each further turn is their doing, and that's a conversation. On serverless an
  // invocation has a wall clock, so set a limit there (three, say) and sweep on a timer for
  // anything left unanswered: after the last round nobody is waiting on it.
  rounds?: number;
  // A turn that threw. The batch isn't answered again on its own: a turn that fails every time
  // would text someone an apology in a loop. Retry from here if you want to, with a limit. The
  // default logs the error's class and nothing else: an error's message can quote the text it
  // failed on, and their words don't go in a log. Pass this to see the error itself.
  onError?: (chatId: string, batch: M[], error: unknown) => void | Promise<void>;
  // For tests.
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  token?: () => string;
}

// The longest a timer can be set for: past 2^31 - 1 ms, setTimeout fires at once.
const MAX_TIMER_MS = 2 ** 31 - 1;
const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.min(ms, MAX_TIMER_MS)));

// The options as numbers, or a RangeError naming the one that can't be used. A wait of NaN
// would spin, a lock of zero seconds locks nothing, and zero rounds would never answer.
function settings<M>(opts: BurstOptions<M>) {
  const need = (name: string, value: number | undefined, fallback: number, min: number, endless = false) => {
    const n = value ?? fallback;
    if (typeof n === "number" && n >= min && (endless || Number.isFinite(n))) return n;
    throw new RangeError(`kesto: ${name} must be a number, ${min} or more`);
  };
  return {
    quietMs: need("quietMs", opts.quietMs, 2500, 0),
    maxWaitMs: need("maxWaitMs", opts.maxWaitMs, 15_000, 0, true),
    pollMs: need("pollMs", opts.pollMs, 1000, 1),
    lockSeconds: need("lockSeconds", opts.lockSeconds, 120, 1, true),
    maxTurnSeconds: need("maxTurnSeconds", opts.maxTurnSeconds, 900, 1, true),
    rounds: need("rounds", opts.rounds, Number.POSITIVE_INFINITY, 1, true),
  };
}
// An error by its class alone. Its message can quote what it choked on ("Unexpected token 'h',
// "hey there" is not valid JSON"), and what someone texted doesn't go in a log line. A class
// that never set its own name (many SDKs' errors) is named by its constructor.
export const errorName = (e: unknown): string =>
  e instanceof Error ? (e.name === "Error" ? e.constructor.name : e.name) : typeof e;

// The wait itself: `quietMs` with nothing newer, then for as long as they're typing, `maxWaitMs`
// at most. With `messageId`, it's that message's wait, and false means a newer message took
// over. Without, it's the lock holder between turns: a newer message starts the wait over, as
// that message's own wait would.
async function burstOver<M>(store: BurstStore<M>, chatId: string, opts: BurstOptions<M>, messageId?: string) {
  const sleep = opts.sleep ?? realSleep;
  const now = opts.now ?? Date.now;
  const { quietMs: quiet, maxWaitMs: patience, pollMs } = settings(opts);
  let newest = messageId ?? (await store.latestUnanswered(chatId));
  await sleep(quiet);
  let deadline = now() + patience;
  while (true) {
    const latest = await store.latestUnanswered(chatId);
    if (latest !== newest) {
      if (messageId !== undefined) return false;
      if (latest === null) return true;
      newest = latest;
      await sleep(quiet);
      deadline = now() + patience;
      continue;
    }
    const until = await store.typingUntil(chatId);
    const left = deadline - now();
    if (until === null || until <= now() || left <= 0) return true;
    await sleep(Math.min(pollMs, left));
  }
}

// Call once for each message of theirs, after it's stored. Resolves when this message has been
// answered, or handed to a newer one's wait, or left to the turn in flight.
export async function afterBurst<M>(
  store: BurstStore<M>,
  chatId: string,
  messageId: string,
  opts: BurstOptions<M>,
): Promise<void> {
  if (await burstOver(store, chatId, opts, messageId)) await takeTurns(store, chatId, opts);
}

// Runs `work` and calls `renew` every `everyMs` until it settles, or until `over()` says the
// renewing has gone on long enough. With the real clock the last timer is cleared, so nothing
// keeps a finished process alive.
async function renewing<T>(
  work: Promise<T>,
  renew: () => Promise<unknown>,
  everyMs: number,
  over: () => boolean,
  sleep?: (ms: number) => Promise<void>,
) {
  let settled = false;
  const done = work.then(() => {}, () => {}).finally(() => (settled = true));
  const going = () => !settled && !over();
  while (going()) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = sleep ? sleep(everyMs) : new Promise<void>((resolve) => (timer = setTimeout(resolve, everyMs)));
    await Promise.race([done, tick]);
    if (timer !== undefined) clearTimeout(timer);
    // A renewal that fails changes nothing here: the turn can't be taken back, and the next
    // renewal tries again. One that hangs is not waited for once the turn is over.
    if (going()) await Promise.race([done, renew().catch(() => {})]);
  }
  return work;
}

// Answer everything unanswered, one turn at a time. If another turn holds the lock, return:
// that holder checks for new messages when it finishes, and answers them (up to `rounds`).
export async function takeTurns<M>(store: BurstStore<M>, chatId: string, opts: BurstOptions<M>): Promise<void> {
  const { lockSeconds, maxTurnSeconds, rounds } = settings(opts);
  const now = opts.now ?? Date.now;
  // One token for the whole call: if a release fails, the next round's claim is this holder
  // extending its own lock, not a stranger waiting for it to run out.
  const token = (opts.token ?? (() => crypto.randomUUID()))();
  for (let round = 0; round < rounds; round++) {
    if (!(await store.claim(chatId, token, lockSeconds))) return;
    let answered = 0;
    try {
      const batch = await store.unanswered(chatId);
      if (batch.length > 0) {
        try {
          const renew = () => store.claim(chatId, token, lockSeconds);
          const hungAt = now() + maxTurnSeconds * 1000;
          const every = Math.min((lockSeconds * 1000) / 3, MAX_TIMER_MS);
          await renewing(opts.answer(chatId, batch), renew, every, () => now() >= hungAt, opts.sleep);
        } catch (e) {
          // Whatever onError does, the batch is marked answered below: a handler that throws
          // must not turn one failed turn into a loop of them.
          const line = `kesto: a turn failed (${errorName(e)}); its ${batch.length} message(s) are not retried`;
          try {
            if (opts.onError) await opts.onError(chatId, batch, e);
            else console.error(line);
          } catch (e2) {
            console.error(`kesto: onError failed (${errorName(e2)})`);
          }
        }
        await store.markAnswered(chatId, batch);
        answered = batch.length;
      }
    } finally {
      // A release that fails mustn't undo a turn that went out: the lock runs out by itself.
      await store.release(chatId, token).catch((e: unknown) => {
        console.error(`kesto: releasing the turn lock failed (${errorName(e)})`);
      });
    }
    if (answered === 0 || (await store.unanswered(chatId)).length === 0) return;
    if (round + 1 < rounds) await burstOver(store, chatId, opts);
  }
}

// A `BurstStore` in memory, for one process. `idOf` reads a message's id.
export class MemoryBurstStore<M> implements BurstStore<M> {
  #idOf: (message: M) => string;
  #now: () => number;
  #waiting = new Map<string, M[]>();
  #typing = new Map<string, number>();
  #locks = new Map<string, { token: string; until: number }>();

  constructor(idOf: (message: M) => string, now: () => number = Date.now) {
    this.#idOf = idOf;
    this.#now = now;
  }

  add(chatId: string, message: M): void {
    const list = this.#waiting.get(chatId) ?? [];
    // A webhook delivered twice while its message is still waiting is one message.
    const id = this.#idOf(message);
    if (!list.some((m) => this.#idOf(m) === id)) list.push(message);
    this.#waiting.set(chatId, list);
    // A message is what the typing was for.
    this.#typing.delete(chatId);
  }

  setTyping(chatId: string, until: number | null): void {
    if (until === null) this.#typing.delete(chatId);
    else this.#typing.set(chatId, until);
  }

  latestUnanswered(chatId: string): Promise<string | null> {
    const list = this.#waiting.get(chatId) ?? [];
    return Promise.resolve(list.length ? this.#idOf(list[list.length - 1]) : null);
  }

  typingUntil(chatId: string): Promise<number | null> {
    return Promise.resolve(this.#typing.get(chatId) ?? null);
  }

  claim(chatId: string, token: string, seconds: number): Promise<boolean> {
    const held = this.#locks.get(chatId);
    if (held && held.until > this.#now() && held.token !== token) return Promise.resolve(false);
    this.#locks.set(chatId, { token, until: this.#now() + seconds * 1000 });
    return Promise.resolve(true);
  }

  release(chatId: string, token: string): Promise<void> {
    if (this.#locks.get(chatId)?.token === token) this.#locks.delete(chatId);
    return Promise.resolve();
  }

  unanswered(chatId: string): Promise<M[]> {
    return Promise.resolve([...(this.#waiting.get(chatId) ?? [])]);
  }

  markAnswered(chatId: string, batch: M[]): Promise<void> {
    const done = new Set(batch.map((m) => this.#idOf(m)));
    const left = (this.#waiting.get(chatId) ?? []).filter((m) => !done.has(this.#idOf(m)));
    if (left.length) this.#waiting.set(chatId, left);
    else this.#waiting.delete(chatId);
    return Promise.resolve();
  }
}

// The whole thing for one process: hand it messages and typing signals, and it calls `answer`
// once per burst.
//
//   const bursts = new Bursts<Incoming>({ idOf: (m) => m.id, answer: async (chatId, batch) => { ... } });
//   bursts.message(chatId, incoming);        // each message of theirs
//   bursts.typing(chatId, true);             // "started typing"; false for "stopped"
export class Bursts<M> {
  readonly store: MemoryBurstStore<M>;
  #opts: BurstOptions<M> & { idOf: (message: M) => string; typingHoldMs?: number };

  constructor(opts: BurstOptions<M> & { idOf: (message: M) => string; typingHoldMs?: number }) {
    settings(opts); // an option that can't be used is an error here, not at the first message
    this.#opts = opts;
    this.store = new MemoryBurstStore<M>(opts.idOf, opts.now ?? Date.now);
  }

  // Resolves when the message has been answered or handed on, and never rejects, so it's safe
  // to call without awaiting: in a webhook handler, answer the webhook first.
  message(chatId: string, message: M): Promise<void> {
    this.store.add(chatId, message);
    return afterBurst(this.store, chatId, this.#opts.idOf(message), this.#opts).catch((e: unknown) => {
      console.error(`kesto: a burst failed (${errorName(e)})`);
    });
  }

  // A "started typing" is believed for `typingHoldMs` (20 s by default): a "stopped" can be
  // lost on the way, and a signal believed forever would hold every answer for maxWaitMs.
  typing(chatId: string, started: boolean): void {
    const now = (this.#opts.now ?? Date.now)();
    this.store.setTyping(chatId, started ? now + (this.#opts.typingHoldMs ?? 20_000) : null);
  }
}
