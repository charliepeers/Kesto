// The guide teaches the model the format; the code reads it. One test keeps the two in step.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_BUBBLES, splitBubbles } from "../src/bubbles.ts";
import { GUIDE_EXAMPLE, TEXTING_GUIDE, textingGuide } from "../src/guide.ts";
import { OWN_TAPBACKS, REACT_TOOL } from "../src/tapbacks.ts";
import { planThreads } from "../src/threads.ts";
import { renderThread } from "../src/transcript.ts";

test("the example the guide shows is split exactly as the guide says", () => {
  assert.ok(TEXTING_GUIDE.includes(GUIDE_EXAMPLE.reply));
  assert.deepEqual(splitBubbles(GUIDE_EXAMPLE.reply), GUIDE_EXAMPLE.bubbles.map((b) => ({ ...b })));
});

test("the example threads the way the guide says: the marked bubble replies to m1, the rest are sent normally", () => {
  const at = "2026-11-01T12:00:00Z";
  const { tags } = renderThread([], [
    { id: "L1", from: "them", at, text: "is saturday ok?" },
    { id: "L2", from: "them", at, text: "what should I bring" },
  ], { now: new Date(at) });
  const out = planThreads(splitBubbles(GUIDE_EXAMPLE.reply), tags);
  assert.deepEqual(out.map((b) => b.replyTo?.messageId ?? null), ["L1", null, null]);
});

test("every piece of markup the guide names is one the code reads", () => {
  // the tags and the timestamp, as renderThread writes them
  const at = "2026-11-01T12:02:00Z";
  const { turns } = renderThread([], [{ id: "L1", from: "them", at, text: "hey" }], {
    timeZone: "America/New_York",
    now: new Date(at),
  });
  assert.equal(turns[0].content, "[m1] [Sun 7:02am] hey");
  assert.ok(TEXTING_GUIDE.includes("[Sun 7:02am]"));
  assert.ok(TEXTING_GUIDE.includes("[m1], [m2]"));
  // a tapback line, as renderThread writes it
  const tapped = renderThread([{ id: "B1", from: "me", at, text: "saturday at 7?" }], [
    { id: "R1", from: "them", at, text: "", tapback: { type: "like", on: "B1" } },
  ], { now: new Date(at) });
  assert.ok(tapped.turns.at(-1)!.content.endsWith('; tapback: like on "saturday at 7?"]'));
  assert.ok(TEXTING_GUIDE.includes('; tapback: like on "saturday at 7?"]'));
  // <silent/> sends nothing; the tool is the one the guide names
  assert.deepEqual(splitBubbles("<silent/>"), []);
  assert.ok(TEXTING_GUIDE.includes("<silent/>"));
  assert.ok(TEXTING_GUIDE.includes(`the ${REACT_TOOL.name} tool`));
});

test("what the guide says the thread looks like is what the thread looks like", () => {
  const at = "2026-11-01T12:02:00Z";
  const { turns } = renderThread(
    [{ id: "B1", from: "me", at, text: "saturday at 7?" }],
    [
      { id: "L1", from: "them", at, text: "yes", replyTo: "B1" },
      { id: "L2", from: "them", at, text: "the menu\nand the map", attachments: 2 },
    ],
    { timeZone: "America/New_York", now: new Date(at) },
  );
  assert.deepEqual(turns.at(-1)!.content.split("\n"), [
    '[m1] [Sun 7:02am; replying to your message: "saturday at 7?"] yes',
    "[m2] [Sun 7:02am; 2 attachments] the menu",
    "> and the map",
  ]);
  // each of those is in the guide, character for character
  assert.ok(TEXTING_GUIDE.includes('[Sun 7:02am; replying to your message: "saturday at 7?"]'));
  assert.ok(TEXTING_GUIDE.includes("[Sun 7:02am; 2 attachments]"));
  assert.ok(TEXTING_GUIDE.includes('A line that starts with "> " is the next line of the same message.'));
  assert.ok(TEXTING_GUIDE.includes("in the same brackets as its time, after a semicolon"));
});

test("the guide's own examples of tapbacks are ones the model is allowed to send", () => {
  const named = [...TEXTING_GUIDE.matchAll(/\ba (like|love|laugh|dislike|emphasize|question) on\b/g)].map((m) => m[1]);
  assert.ok(named.length >= 2);
  for (const name of named) assert.ok((OWN_TAPBACKS as readonly string[]).includes(name), name);
});

test("parts you don't use are left out, so the model is never told about a convention you won't honour", () => {
  const plain = textingGuide({ threads: false, tapbacks: false });
  assert.ok(!plain.includes("[re:"));
  assert.ok(!plain.includes("react tool"));
  assert.ok(!plain.toLowerCase().includes("tapback"));
  // its example has no marker, and still splits into the same three bubbles
  const example = plain.split("Example reply:\n")[1];
  assert.deepEqual(splitBubbles(example).map((b) => b.text), GUIDE_EXAMPLE.bubbles.map((b) => b.text));
  assert.ok(textingGuide({ threads: false }).includes("react tool"));
  assert.ok(textingGuide({ tapbacks: false }).includes("[re:m1]"));
});

test("the guide asks for fewer bubbles than the splitter allows", () => {
  assert.ok(TEXTING_GUIDE.includes("3 bubbles or fewer"));
  assert.ok(textingGuide({ bubbles: 1 }).includes("Keep it to one bubble"));
  assert.ok(textingGuide({ bubbles: 5 }).includes("5 bubbles or fewer"));
  assert.ok(3 <= MAX_BUBBLES);
});
