// Sending a reply's bubbles one at a time.
import { test } from "node:test";
import assert from "node:assert/strict";
import { typingDelayMs } from "../src/bubbles.ts";
import { type Channel, sendBubbles, type Sent } from "../src/send.ts";
import type { ReplyTo } from "../src/threads.ts";
import { FakeClock } from "../testing.ts";

// A channel that records what it was asked to do, on the test's clock.
function recorder(clock: FakeClock, more: { failOn?: number; typing?: () => Promise<void> } = {}) {
  const log: string[] = [];
  const sends: { at: number; text: string; key: string; replyTo: ReplyTo | null }[] = [];
  const channel: Channel = {
    sendText(text, key, replyTo) {
      if (more.failOn === sends.length) return Promise.reject(new Error("provider down"));
      sends.push({ at: clock.now(), text, key, replyTo });
      log.push(`send ${text}`);
      return Promise.resolve({ id: `P${sends.length}`, replyTo });
    },
    startTyping: more.typing ?? (() => {
      log.push("typing");
      return Promise.resolve();
    }),
  };
  return { channel, log, sends };
}
const run = async <T>(clock: FakeClock, work: Promise<T>): Promise<T> => {
  await clock.run();
  return await work;
};

test("bubbles go out in order, with the typing dots and a typing-length pause before each one after the first", async () => {
  const clock = new FakeClock();
  const { channel, log, sends } = recorder(clock);
  const texts = ["yes, saturday works", "bring a jacket", "see you at 7"];
  const sent = await run(clock, sendBubbles(texts, { channel, turnId: "turn-1", sleep: clock.sleep, now: clock.now }));
  assert.deepEqual(log, [
    "send yes, saturday works",
    "typing",
    "send bring a jacket",
    "typing",
    "send see you at 7",
  ]);
  assert.deepEqual(sends.map((s) => s.at), [
    0,
    typingDelayMs(texts[1]),
    typingDelayMs(texts[1]) + typingDelayMs(texts[2]),
  ]);
  assert.deepEqual(sent.map((s) => s.id), ["P1", "P2", "P3"]);
});

test("each bubble has its own idempotency key, the same on a retry of the turn", async () => {
  const keys = async () => {
    const clock = new FakeClock();
    const { channel, sends } = recorder(clock);
    await run(clock, sendBubbles(["a", "b"], { channel, turnId: "turn-7", sleep: clock.sleep, now: clock.now }));
    return sends.map((s) => s.key);
  };
  assert.deepEqual(await keys(), ["turn-7:0", "turn-7:1"]);
  assert.deepEqual(await keys(), await keys());
});

test("the pause is as long as the bubble takes to type, between 0.7 s and 2.6 s", () => {
  assert.equal(typingDelayMs("ok"), 700);
  assert.equal(typingDelayMs("x".repeat(30)), 350 + 30 * 28);
  assert.equal(typingDelayMs("x".repeat(500)), 2600);
});

test("near the deadline the pauses shrink, so the whole answer still goes out", async () => {
  const clock = new FakeClock();
  const { channel, sends } = recorder(clock);
  const texts = ["one", "a second bubble that would take a while to type out", "three"];
  // 4 s left for two more bubbles: each keeps 1.5 s for being sent
  await run(clock, sendBubbles(texts, { channel, turnId: "t", deadline: 4000, sleep: clock.sleep, now: clock.now }));
  assert.deepEqual(sends.map((s) => s.at), [0, 1000, 1700]);
  // no time left at all: no pauses, and nothing is dropped
  const late = new FakeClock(10_000);
  const second = recorder(late);
  await run(
    late,
    sendBubbles(texts, { channel: second.channel, turnId: "t", deadline: 9000, sleep: late.sleep, now: late.now }),
  );
  assert.deepEqual(second.sends.map((s) => s.at), [10_000, 10_000, 10_000]);
  assert.equal(second.sends.length, 3);
});

test("each bubble is stored as it goes, so what's stored is always what was sent", async () => {
  const clock = new FakeClock();
  const { channel } = recorder(clock, { failOn: 1 });
  const stored: [Sent, string, number][] = [];
  const work = sendBubbles(["first", "second", "third"], {
    channel,
    turnId: "t",
    sleep: clock.sleep,
    now: clock.now,
    onSent: (sent, text, i) => void stored.push([sent, text, i]),
  });
  // listening before the clock runs: the send fails while it does
  const failed = assert.rejects(work, /provider down/);
  await clock.run();
  await failed;
  assert.deepEqual(stored, [[{ id: "P1", replyTo: null }, "first", 0]]);
});

test("shouldStop is asked before every bubble: after an opt-out nothing more goes", async () => {
  const clock = new FakeClock();
  const { channel, sends } = recorder(clock);
  let asked = 0;
  const sent = await run(
    clock,
    sendBubbles(["one", "two", "three"], {
      channel,
      turnId: "t",
      sleep: clock.sleep,
      now: clock.now,
      shouldStop: () => ++asked > 1, // they texted STOP while the first bubble was going out
    }),
  );
  assert.deepEqual(sends.map((s) => s.text), ["one"]);
  assert.equal(sent.length, 1);
  // stopped before the first bubble: nothing at all
  const none = recorder(clock);
  assert.deepEqual(await sendBubbles(["one"], { channel: none.channel, turnId: "t", shouldStop: () => true }), []);
  assert.equal(none.sends.length, 0);
});

test("the typing dots are best effort: one that fails, either way, never stops a reply", async () => {
  for (
    const typing of [
      () => Promise.reject(new Error("typing failed")),
      () => {
        throw new Error("typing threw");
      },
    ]
  ) {
    const clock = new FakeClock();
    const { channel, sends } = recorder(clock, { typing });
    await run(clock, sendBubbles(["one", "two"], { channel, turnId: "t", sleep: clock.sleep, now: clock.now }));
    assert.deepEqual(sends.map((s) => s.text), ["one", "two"]);
  }
  // and a channel with no typing dots at all is fine
  const clock = new FakeClock();
  const bare = recorder(clock);
  const channel: Channel = { sendText: bare.channel.sendText };
  await run(clock, sendBubbles(["one", "two"], { channel, turnId: "t", sleep: clock.sleep, now: clock.now }));
  assert.equal(bare.sends.length, 2);
});

test("where a bubble threads is asked right before it's sent, bubble by bubble", async () => {
  const clock = new FakeClock();
  const { channel, sends } = recorder(clock);
  const asked: number[] = [];
  const sent = await run(
    clock,
    sendBubbles(["one", "two"], {
      channel,
      turnId: "t",
      sleep: clock.sleep,
      now: clock.now,
      replyTo: (i) => {
        asked.push(i);
        return i === 1 ? { messageId: "L1", partIndex: 0 } : null;
      },
    }),
  );
  assert.deepEqual(asked, [0, 1]);
  assert.deepEqual(sends.map((s) => s.replyTo), [null, { messageId: "L1", partIndex: 0 }]);
  assert.deepEqual(sent[1], { id: "P2", replyTo: { messageId: "L1", partIndex: 0 } });
});

test("an empty reply sends nothing and starts no typing", async () => {
  const clock = new FakeClock();
  const { channel, log } = recorder(clock);
  assert.deepEqual(await sendBubbles([], { channel, turnId: "t", sleep: clock.sleep, now: clock.now }), []);
  assert.deepEqual(log, []);
});
