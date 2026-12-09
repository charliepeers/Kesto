// Waiting until they've stopped typing, on a clock the test owns: fifteen seconds of waiting
// take a millisecond, and every run is the same.
import { test } from "node:test";
import assert from "node:assert/strict";
import { afterBurst, Bursts, MemoryBurstStore, takeTurns } from "../src/bursts.ts";
import { FakeClock } from "../testing.ts";

interface Msg {
  id: string;
  text: string;
}
const msg = (id: string, text = id): Msg => ({ id, text });

// A Bursts on a fake clock that records every turn: when it started and what it answered.
function setup(more: { answerMs?: number; fail?: (batch: Msg[]) => boolean; rounds?: number } = {}) {
  const clock = new FakeClock();
  const turns: { at: number; chatId: string; ids: string[] }[] = [];
  const errors: { ids: string[]; error: unknown }[] = [];
  let running = 0;
  let overlapped = false;
  const bursts = new Bursts<Msg>({
    idOf: (m) => m.id,
    sleep: clock.sleep,
    now: clock.now,
    rounds: more.rounds,
    answer: async (chatId, batch) => {
      if (++running > 1) overlapped = true;
      turns.push({ at: clock.now(), chatId, ids: batch.map((m) => m.id) });
      await clock.sleep(more.answerMs ?? 0);
      running--;
      if (more.fail?.(batch)) throw new Error("the model is down");
    },
    onError: (_chatId, batch, error) => void errors.push({ ids: batch.map((m) => m.id), error }),
  });
  return { clock, bursts, turns, errors, overlapped: () => overlapped };
}

test("three messages in a burst are answered once, together, 2.5 s after the last", async () => {
  const { clock, bursts, turns } = setup();
  clock.at(0, () => bursts.message("chat", msg("a", "hey")));
  clock.at(1200, () => bursts.message("chat", msg("b", "quick question")));
  clock.at(3100, () => bursts.message("chat", msg("c", "can we move friday")));
  await clock.run();
  assert.deepEqual(turns, [{ at: 5600, chatId: "chat", ids: ["a", "b", "c"] }]);
  assert.equal(clock.pending, 0, "nothing is left waiting");
});

test("one message on its own is answered after the quiet time", async () => {
  const { clock, bursts, turns } = setup();
  clock.at(0, () => bursts.message("chat", msg("a")));
  await clock.run();
  assert.deepEqual(turns, [{ at: 2500, chatId: "chat", ids: ["a"] }]);
});

test("while they're typing the answer waits, and goes as soon as they stop", async () => {
  const { clock, bursts, turns } = setup();
  clock.at(0, () => bursts.message("chat", msg("a")));
  clock.at(1000, () => bursts.typing("chat", true));
  clock.at(6200, () => bursts.typing("chat", false));
  await clock.run();
  // looked at 2.5 s, 3.5 s, ... and found them done at 6.5 s
  assert.deepEqual(turns, [{ at: 6500, chatId: "chat", ids: ["a"] }]);
});

test("typing that ends in a message hands the wait to that message", async () => {
  const { clock, bursts, turns } = setup();
  clock.at(0, () => bursts.message("chat", msg("a")));
  clock.at(1000, () => bursts.typing("chat", true));
  clock.at(9000, () => bursts.message("chat", msg("b")));
  await clock.run();
  assert.deepEqual(turns, [{ at: 11_500, chatId: "chat", ids: ["a", "b"] }]);
});

test("a draft left open can't hold the answer: typing is waited on for 15 s at most", async () => {
  const { clock, bursts, turns } = setup();
  clock.at(0, () => bursts.message("chat", msg("a")));
  // "started typing" every 5 s and never a "stopped": the signal never runs out
  for (let t = 1000; t < 60_000; t += 5000) clock.at(t, () => bursts.typing("chat", true));
  await clock.run();
  assert.equal(turns.length, 1);
  assert.deepEqual(turns[0].ids, ["a"]);
  // 2.5 s of quiet and 15 s of patience, to the millisecond
  assert.equal(turns[0].at, 17_500);
});

test("a turn that outlives its lock is still the only one: the lock is renewed while it runs", async () => {
  // The lock lasts 120 s by default, and this turn takes 200.
  const { clock, bursts, turns, overlapped } = setup({ answerMs: 200_000 });
  clock.at(0, () => bursts.message("chat", msg("a")));
  clock.at(130_000, () => bursts.message("chat", msg("b")));
  await clock.run();
  assert.equal(overlapped(), false);
  assert.deepEqual(turns.map((t) => [t.at, t.ids]), [[2500, ["a"]], [205_000, ["b"]]]);
});

test("the lock is a lease: its holder extends it, and nobody else gets it until it runs out", async () => {
  const clock = new FakeClock();
  const store = new MemoryBurstStore<Msg>((m) => m.id, clock.now);
  assert.equal(await store.claim("chat", "one", 120), true);
  await clock.advance(100_000);
  assert.equal(await store.claim("chat", "two", 120), false);
  assert.equal(await store.claim("chat", "one", 120), true);
  await clock.advance(100_000);
  // 200 s after the first claim, and still held: the second claim counted from when it was made
  assert.equal(await store.claim("chat", "two", 120), false);
  await clock.advance(20_000);
  assert.equal(await store.claim("chat", "two", 120), true);
});

test("a renewal that fails or hangs can't hold a turn that has finished", async () => {
  for (const renewal of ["throws", "hangs"]) {
    const clock = new FakeClock();
    let claims = 0;
    class Flaky extends MemoryBurstStore<Msg> {
      override claim(chatId: string, token: string, seconds: number): Promise<boolean> {
        if (claims++ === 0) return super.claim(chatId, token, seconds);
        return renewal === "throws" ? Promise.reject(new Error("the database is away")) : new Promise(() => {});
      }
    }
    const store = new Flaky((m) => m.id, clock.now);
    store.add("chat", msg("a"));
    let finished = -1;
    // a turn of 50 s under a 120 s lock: one renewal comes due, at 40 s
    const turn = takeTurns(store, "chat", {
      answer: () => clock.sleep(50_000),
      sleep: clock.sleep,
      now: clock.now,
    }).then(() => (finished = clock.now()));
    await clock.run(60_000);
    await turn;
    assert.equal(claims, 2, renewal);
    assert.equal(finished, 50_000, renewal);
    assert.deepEqual(await store.unanswered("chat"), []);
  }
});

test("a message that lands during a turn waits out their typing like any other", async () => {
  const { clock, bursts, turns } = setup({ answerMs: 6000 });
  clock.at(0, () => bursts.message("chat", msg("a")));
  // the first turn runs from 2.5 s to 8.5 s
  clock.at(4000, () => bursts.message("chat", msg("b")));
  clock.at(9000, () => bursts.typing("chat", true));
  clock.at(11_800, () => bursts.typing("chat", false));
  await clock.run();
  // not at 11 s, 2.5 s after the first turn ended: they were still typing
  assert.deepEqual(turns.map((t) => [t.at, t.ids]), [[2500, ["a"]], [12_000, ["b"]]]);
});

test("and a text that lands in that wait gets its own quiet time, in the same turn", async () => {
  const { clock, bursts, turns, overlapped } = setup({ answerMs: 6000 });
  clock.at(0, () => bursts.message("chat", msg("a")));
  clock.at(4000, () => bursts.message("chat", msg("b")));
  clock.at(10_900, () => bursts.message("chat", msg("c")));
  await clock.run();
  assert.equal(overlapped(), false);
  // "c" arrived 0.1 s before "b" was due: both wait until "c" has had its 2.5 s
  assert.deepEqual(turns.map((t) => [t.at, t.ids]), [[2500, ["a"]], [13_400, ["b", "c"]]]);
});

test("texts that keep landing after a turn are one burst: each restarts the wait, as it would before a turn", async () => {
  const { clock, bursts, turns, overlapped } = setup({ answerMs: 1000 });
  const typing = () => bursts.typing("chat", true);
  clock.at(0, () => bursts.message("chat", msg("a")));
  // the turn for "a" runs from 2.5 s to 3.5 s; "b" lands in it, and they keep going
  clock.at(3000, () => bursts.message("chat", msg("b")));
  clock.at(3100, typing);
  clock.at(12_050, () => bursts.message("chat", msg("c")));
  clock.at(12_100, typing);
  clock.at(20_800, () => bursts.message("chat", msg("d")));
  clock.at(20_900, typing);
  clock.at(26_000, () => bursts.message("chat", msg("e")));
  await clock.run();
  assert.equal(overlapped(), false);
  // one more turn, 2.5 s after the last of them: never 0.2 s after "d", mid-sentence
  assert.deepEqual(turns.map((t) => [t.at, t.ids]), [[2500, ["a"]], [28_500, ["b", "c", "d", "e"]]]);
});

test("a typing signal with no 'stopped' after it is believed for 20 s, not forever", async () => {
  const clock = new FakeClock();
  const turns: number[] = [];
  const bursts = new Bursts<Msg>({
    idOf: (m) => m.id,
    sleep: clock.sleep,
    now: clock.now,
    maxWaitMs: 120_000,
    answer: () => {
      turns.push(clock.now());
      return Promise.resolve();
    },
  });
  clock.at(0, () => bursts.message("chat", msg("a")));
  clock.at(500, () => bursts.typing("chat", true));
  await clock.run();
  // looked at 2.5 s, 3.5 s, ...: at 20.5 s the signal, 20 s old, has run out
  assert.deepEqual(turns, [20_500]);
});

test("a message that arrives mid-turn waits for the turn in flight, then gets its own: never two turns at once", async () => {
  const { clock, bursts, turns, overlapped } = setup({ answerMs: 6000 });
  clock.at(0, () => bursts.message("chat", msg("a")));
  clock.at(4000, () => bursts.message("chat", msg("b"))); // the first turn runs from 2.5 s to 8.5 s
  await clock.run();
  assert.deepEqual(turns.map((t) => t.ids), [["a"], ["b"]]);
  assert.equal(turns[0].at, 2500);
  // the turn in flight looks again when it ends (8.5 s), waits the quiet time, and answers
  assert.equal(turns[1].at, 11_000);
  assert.equal(overlapped(), false);
  assert.equal(clock.pending, 0);
});

test("two chats don't wait on each other", async () => {
  const { clock, bursts, turns } = setup({ answerMs: 6000 });
  clock.at(0, () => bursts.message("one", msg("a")));
  clock.at(100, () => bursts.message("two", msg("b")));
  await clock.run();
  assert.deepEqual(turns.map((t) => [t.chatId, t.at]), [["one", 2500], ["two", 2600]]);
});

test("a webhook delivered twice is one message", async () => {
  const { clock, bursts, turns } = setup();
  clock.at(0, () => bursts.message("chat", msg("a")));
  clock.at(300, () => bursts.message("chat", msg("a")));
  await clock.run();
  assert.deepEqual(turns.map((t) => t.ids), [["a"]]);
});

test("a turn that throws is reported once and never retried on its own", async () => {
  const { clock, bursts, turns, errors } = setup({ fail: (batch) => batch.some((m) => m.id === "a") });
  clock.at(0, () => bursts.message("chat", msg("a")));
  clock.at(60_000, () => bursts.message("chat", msg("b")));
  await clock.run();
  assert.deepEqual(turns.map((t) => t.ids), [["a"], ["b"]], "the failed batch isn't answered again with the next");
  assert.equal(errors.length, 1);
  assert.deepEqual(errors[0].ids, ["a"]);
  assert.match(String(errors[0].error), /the model is down/);
});

test("an onError that throws still can't turn one failed turn into a loop", async () => {
  const clock = new FakeClock();
  let calls = 0;
  const logged: string[] = [];
  const realError = console.error;
  console.error = (line: unknown) => void logged.push(String(line));
  try {
    const bursts = new Bursts<Msg>({
      idOf: (m) => m.id,
      sleep: clock.sleep,
      now: clock.now,
      answer: () => {
        calls++;
        return Promise.reject(new Error("down"));
      },
      onError: () => {
        throw new Error("the alert failed too");
      },
    });
    clock.at(0, () => bursts.message("chat", msg("a", "my secret words")));
    await clock.run();
    assert.equal(calls, 1);
    assert.deepEqual(await bursts.store.unanswered("chat"), []);
  } finally {
    console.error = realError;
  }
  assert.equal(logged.length, 1);
  assert.match(logged[0], /onError failed/);
  assert.ok(!logged.join("\n").includes("my secret words"), "their words never go in a log line");
});

test("the default error line names the error's class and the count, never its message or theirs", async () => {
  const clock = new FakeClock();
  const logged: string[] = [];
  const realError = console.error;
  console.error = (line: unknown) => void logged.push(String(line));
  try {
    const bursts = new Bursts<Msg>({
      idOf: (m) => m.id,
      sleep: clock.sleep,
      now: clock.now,
      // an error whose message quotes what it failed on, as JSON.parse's does
      answer: (_chat, batch) => Promise.resolve(void JSON.parse(batch[0].text)),
    });
    clock.at(0, () => bursts.message("chat", msg("a", "my secret words")));
    await clock.run();
  } finally {
    console.error = realError;
  }
  assert.deepEqual(logged, ["kesto: a turn failed (SyntaxError); its 1 message(s) are not retried"]);
});

test("message() never rejects, so a webhook handler can call it without awaiting", async () => {
  const clock = new FakeClock();
  const logged: string[] = [];
  const realError = console.error;
  console.error = (line: unknown) => void logged.push(String(line));
  try {
    const bursts = new Bursts<Msg>({ idOf: (m) => m.id, sleep: clock.sleep, now: clock.now, answer: async () => {} });
    // the store itself breaks (a database that's down, in a store of your own)
    bursts.store.unanswered = () => Promise.reject(new Error("store down"));
    let settled: unknown = "pending";
    clock.at(
      0,
      () => bursts.message("chat", msg("a")).then(() => (settled = "resolved"), () => (settled = "rejected")),
    );
    await clock.run();
    assert.equal(settled, "resolved");
  } finally {
    console.error = realError;
  }
  assert.deepEqual(logged, ["kesto: a burst failed (Error)"]);
});

// ---------- the pieces, for a store of your own ----------

test("with `rounds`, a call stops after that many turns and leaves the rest for a sweep", async () => {
  const { clock, bursts, turns } = setup({ answerMs: 6000, rounds: 1 });
  clock.at(0, () => bursts.message("chat", msg("a")));
  clock.at(4000, () => bursts.message("chat", msg("b")));
  await clock.run();
  assert.deepEqual(turns.map((t) => t.ids), [["a"]]);
  assert.deepEqual((await bursts.store.unanswered("chat")).map((m) => m.id), ["b"]);
  // the sweep: takeTurns answers what's left
  const swept: string[][] = [];
  await takeTurns(bursts.store, "chat", {
    sleep: clock.sleep,
    now: clock.now,
    answer: (_chat, batch) => {
      swept.push(batch.map((m) => m.id));
      return Promise.resolve();
    },
  });
  assert.deepEqual(swept, [["b"]]);
  assert.deepEqual(await bursts.store.unanswered("chat"), []);
});

test("the lock: one holder at a time, released only by its holder, and it expires on its own", async () => {
  const clock = new FakeClock();
  const store = new MemoryBurstStore<Msg>((m) => m.id, clock.now);
  assert.equal(await store.claim("chat", "first", 120), true);
  assert.equal(await store.claim("chat", "second", 120), false);
  assert.equal(await store.claim("other chat", "second", 120), true);
  await store.release("chat", "second"); // not the holder: nothing happens
  assert.equal(await store.claim("chat", "second", 120), false);
  await store.release("chat", "first");
  assert.equal(await store.claim("chat", "second", 120), true);
  // a holder that was killed never releases: the lock runs out
  await clock.advance(119_999);
  assert.equal(await store.claim("chat", "third", 120), false);
  await clock.advance(1);
  assert.equal(await store.claim("chat", "third", 120), true);
});

test("while another turn holds the lock, a wait that ends takes no turn of its own", async () => {
  const clock = new FakeClock();
  const store = new MemoryBurstStore<Msg>((m) => m.id, clock.now);
  await store.claim("chat", "someone else", 120);
  store.add("chat", msg("a"));
  let answered = 0;
  const done = afterBurst(store, "chat", "a", {
    sleep: clock.sleep,
    now: clock.now,
    answer: () => {
      answered++;
      return Promise.resolve();
    },
  });
  await clock.run();
  await done;
  assert.equal(answered, 0);
  assert.deepEqual((await store.unanswered("chat")).map((m) => m.id), ["a"], "still waiting for the holder");
});

test("only the newest message's wait goes on: an older one's ends without a turn", async () => {
  const clock = new FakeClock();
  const store = new MemoryBurstStore<Msg>((m) => m.id, clock.now);
  let answered = 0;
  const opts = {
    sleep: clock.sleep,
    now: clock.now,
    answer: () => {
      answered++;
      return Promise.resolve();
    },
  };
  store.add("chat", msg("a"));
  const older = afterBurst(store, "chat", "a", opts);
  store.add("chat", msg("b"));
  await clock.run();
  await older;
  assert.equal(answered, 0, "b's own wait decides, and nobody started one here");
});

test("a turn that never ends can't hold its chat for good: after 15 minutes its lock is left to run out", async () => {
  const clock = new FakeClock();
  const turns: { at: number; ids: string[] }[] = [];
  const bursts = new Bursts<Msg>({
    idOf: (m) => m.id,
    sleep: clock.sleep,
    now: clock.now,
    answer: (_chat, batch) => {
      turns.push({ at: clock.now(), ids: batch.map((m) => m.id) });
      return turns.length === 1 ? new Promise(() => {}) : Promise.resolve();
    },
  });
  clock.at(0, () => bursts.message("chat", msg("a")));
  clock.at(10 * 60_000, () => bursts.message("chat", msg("b"))); // ten minutes in: still the hung turn's chat
  clock.at(60 * 60_000, () => bursts.message("chat", msg("c"))); // an hour in: free again
  // and the clock runs dry: a hung turn doesn't go on setting timers for ever
  await clock.run();
  assert.deepEqual(turns, [{ at: 2500, ids: ["a"] }, { at: 60 * 60_000 + 2500, ids: ["a", "b", "c"] }]);
  assert.equal(clock.pending, 0);
});

test("with maxTurnSeconds the lock of a hung turn is free one lease after its last renewal, and not before", async () => {
  const clock = new FakeClock();
  const store = new MemoryBurstStore<Msg>((m) => m.id, clock.now);
  store.add("chat", msg("a"));
  void takeTurns(store, "chat", {
    answer: () => new Promise(() => {}),
    sleep: clock.sleep,
    now: clock.now,
    maxTurnSeconds: 100, // renewed at 40 s and 80 s, and no more
    lockSeconds: 120,
  });
  await clock.run();
  assert.equal(clock.now(), 120_000, "the last timer was the third tick, where the renewing stopped");
  await clock.advance(80_000 - 1); // 200 s less a millisecond: 80 s + the 120 s lease
  assert.equal(await store.claim("chat", "next", 120), false);
  await clock.advance(1);
  assert.equal(await store.claim("chat", "next", 120), true);
});

test("an option that can't be used is an error when the Bursts is made, never a loop that spins", () => {
  const make = (more: object) => new Bursts<Msg>({ idOf: (m) => m.id, answer: () => Promise.resolve(), ...more });
  const unusable = [
    ...[{ lockSeconds: 0 }, { lockSeconds: Number.NaN }, { rounds: 0 }, { rounds: Number.NaN }],
    ...[{ quietMs: -1 }, { quietMs: Number.POSITIVE_INFINITY }, { pollMs: 0 }, { maxWaitMs: Number.NaN }],
    { maxTurnSeconds: 0 },
  ];
  for (const bad of unusable) assert.throws(() => make(bad), RangeError, Object.keys(bad)[0]);
  // no limit is a limit you can ask for, where one makes sense
  const none = Number.POSITIVE_INFINITY;
  make({ lockSeconds: none, maxWaitMs: none, rounds: none, maxTurnSeconds: none, quietMs: 0 });
});

test("a lock that never runs out is renewed on a timer that can be set, not a thousand times a second", async () => {
  let claims = 0;
  class Counting extends MemoryBurstStore<Msg> {
    override claim(chatId: string, token: string, seconds: number): Promise<boolean> {
      claims++;
      return super.claim(chatId, token, seconds);
    }
  }
  const store = new Counting((m) => m.id);
  store.add("chat", msg("a"));
  // the real clock: 30 ms of turn under a lock of Infinity seconds
  await takeTurns(store, "chat", {
    lockSeconds: Number.POSITIVE_INFINITY,
    answer: () => new Promise((resolve) => setTimeout(resolve, 30)),
  });
  assert.equal(claims, 1);
  assert.deepEqual(await store.unanswered("chat"), []);
});

test("a release that fails doesn't undo the turn, and the same call still answers what came in meanwhile", async () => {
  const clock = new FakeClock();
  let releases = 0;
  class Sticky extends MemoryBurstStore<Msg> {
    override release(chatId: string, token: string): Promise<void> {
      return releases++ === 0 ? Promise.reject(new Error("the database is away")) : super.release(chatId, token);
    }
  }
  const store = new Sticky((m) => m.id, clock.now);
  const turns: string[][] = [];
  const logged: string[] = [];
  const realError = console.error;
  console.error = (line: unknown) => void logged.push(String(line));
  try {
    store.add("chat", msg("a"));
    clock.at(0, () =>
      takeTurns(store, "chat", {
        sleep: clock.sleep,
        now: clock.now,
        answer: async (_chat, batch) => {
          turns.push(batch.map((m) => m.id));
          await clock.sleep(5000);
        },
      }));
    clock.at(1000, () => store.add("chat", msg("b"))); // lands while the first turn runs
    await clock.run();
  } finally {
    console.error = realError;
  }
  assert.deepEqual(turns, [["a"], ["b"]]);
  assert.deepEqual(await store.unanswered("chat"), []);
  assert.deepEqual(logged, ["kesto: releasing the turn lock failed (Error)"]);
});
