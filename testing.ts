// A clock for tests. Everything in this library that waits takes `sleep` and `now` as options,
// so a test of a 15-second wait takes a millisecond and runs the same every time:
//
//   const clock = new FakeClock();
//   const bursts = new Bursts({ ..., sleep: clock.sleep, now: clock.now });
//   clock.at(0, () => bursts.message("chat", first));
//   clock.at(1200, () => bursts.message("chat", second));
//   await clock.run();   // every timer, in order, until none are left
//
// It knows its own timers and nothing else: what waits on something real (a network call, a
// setTimeout of its own) is not waited for, and `run` can return while that is still going.

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export class FakeClock {
  #now: number;
  #seq = 0;
  #timers: { at: number; seq: number; resolve: () => void }[] = [];
  #errors: unknown[] = [];

  constructor(start = 0) {
    this.#now = start;
  }

  // Bound, so they can be handed over as options.
  now = (): number => this.#now;
  sleep = (ms: number): Promise<void> =>
    new Promise<void>((resolve) => {
      // A wait that isn't a positive number (NaN, a negative) is no wait.
      this.#timers.push({ at: this.#now + (ms > 0 ? ms : 0), seq: this.#seq++, resolve });
    });

  // Run `fn` when the clock reaches `ms` (an absolute time). What it returns is not awaited by
  // the clock: a message's wait runs alongside everything else, as it does for real. If it
  // throws or rejects, `run` rethrows that once it has finished (several at once, as one
  // AggregateError).
  at(ms: number, fn: () => unknown): void {
    void this.sleep(ms - this.#now).then(fn).catch((e: unknown) => void this.#errors.push(e));
  }

  // Fire timers in order (earliest first; ties in the order they were set) until none is due
  // at or before `until`. Between timers, everything that was waiting on one gets to run.
  async run(until = Number.POSITIVE_INFINITY): Promise<void> {
    while (true) {
      await settle();
      this.#timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const next = this.#timers[0];
      // A sleep with no end never fires: it stays in `pending`.
      if (!next || next.at > until || next.at === Number.POSITIVE_INFINITY) break;
      this.#timers.shift();
      this.#now = Math.max(this.#now, next.at);
      next.resolve();
    }
    if (Number.isFinite(until)) this.#now = Math.max(this.#now, until);
    await settle();
    const errors = this.#errors.splice(0);
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, `${errors.length} callbacks failed`);
  }

  advance(ms: number): Promise<void> {
    return this.run(this.#now + ms);
  }

  // How many timers are waiting: zero after a `run()` means nothing was left asleep.
  get pending(): number {
    return this.#timers.length;
  }
}
