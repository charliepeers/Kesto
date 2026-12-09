// examples/chat.ts with a scripted model and the test's clock: the terminal as a provider.
import { test } from "node:test";
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import type { CreateMessage } from "../examples/agent.ts";
import { startChat } from "../examples/chat.ts";
import { FakeClock } from "../testing.ts";

type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: unknown };
const says = (stop_reason: string, ...content: Block[]) => ({ stop_reason, content }) as unknown as Anthropic.Message;
const text = (t: string): Block => ({ type: "text", text: t });

function setup(...script: Anthropic.Message[]) {
  const clock = new FakeClock(Date.parse("2026-11-01T12:02:00Z"));
  const printed: string[] = [];
  const requests: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const create: CreateMessage = (params) => {
    requests.push(structuredClone(params));
    const next = script[requests.length - 1];
    return next ? Promise.resolve(next) : Promise.reject(new Error("the script ran out"));
  };
  const chat = startChat({
    create,
    print: (line) => printed.push(line),
    timeZone: "UTC",
    sleep: clock.sleep,
    now: clock.now,
  });
  const at = (ms: number, fn: () => unknown) => clock.at(clock.now() + ms, fn);
  return { clock, chat, printed, requests, at };
}

test("lines entered quickly are one burst, and the reply prints as texts, a threaded one saying what it answers", async () => {
  const t = setup(says("end_turn", text("[re:m1] yes, saturday works\n<group>\nbring:\n- a jacket\n</group>")));
  t.at(0, () => t.chat.line("can we do saturday?"));
  t.at(900, () => t.chat.line("  what should I bring  "));
  await t.clock.run();
  assert.equal(t.requests.length, 1);
  assert.equal(
    t.requests[0].messages[0].content,
    "[m1] [Sun 12:02pm] can we do saturday?\n[m2] [Sun 12:02pm] what should I bring",
  );
  assert.deepEqual(t.printed, [
    '  < yes, saturday works  (replying to "can we do saturday?")',
    "  < bring:",
    "    - a jacket",
  ]);
});

test("a key press holds the answer for four seconds, as typing does on a phone", async () => {
  const t = setup(says("end_turn", text("hi")));
  t.at(0, () => t.chat.line("hey"));
  t.at(2000, () => t.chat.typing());
  await t.clock.advance(5900);
  assert.equal(t.requests.length, 0, "2.5 s have passed, but a key was pressed at 2 s");
  await t.clock.run();
  assert.equal(t.requests.length, 1);
});

test("/like puts a tapback on its last text, and the model reads it in the thread", async () => {
  const t = setup(says("end_turn", text("saturday at 7?")), says("end_turn", text("booked")));
  t.at(0, () => t.chat.line("dinner?"));
  await t.clock.run();
  t.at(1000, () => t.chat.line("/like"));
  await t.clock.run();
  assert.equal(t.requests[1].messages.at(-1)!.content, '[Sun 12:02pm; tapback: like on "saturday at 7?"]');
  assert.deepEqual(t.printed, ["  < saturday at 7?", "  < booked"]);
});

test("a tapback that isn't one, or with nothing to go on, is explained and starts no turn", async () => {
  const t = setup();
  await t.chat.line("/like");
  await t.chat.line("/shrug");
  await t.chat.line("   ");
  await t.clock.run();
  assert.equal(t.requests.length, 0);
  assert.equal(t.printed.length, 2);
  assert.match(t.printed[0], /a tapback is one of \/love \/like \/dislike \/laugh \/emphasize \/question/);
  assert.deepEqual(t.chat.history, []);
});

test("the model's own tapback prints as one, and a failed turn says so by the error's name only", async () => {
  const t = setup(
    says("tool_use", { type: "tool_use", id: "c1", name: "react", input: { reaction: "love" } }),
    says("end_turn", text("<silent/>")),
  );
  t.at(0, () => t.chat.line("thanks!!"));
  await t.clock.run();
  assert.deepEqual(t.printed, ['  < [love] on "thanks!!"']);
  // the script has run out: the next turn's request fails
  t.at(1000, () => t.chat.line("my secret words"));
  await t.clock.run();
  assert.deepEqual(t.printed.slice(1), ["  ! that turn failed (Error)"]);
});
