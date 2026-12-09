// The demo is the README's proof, so it's held to what it prints: the same thing on every run,
// on Deno and on Node, and the same thing examples/demo.txt and the README show.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { render, runDemo } from "../examples/demo.ts";

const read = (path: string) => readFile(new URL(path, import.meta.url), "utf8");

test("the demo prints exactly what examples/demo.txt says it prints", async () => {
  assert.equal(render(await runDemo()), await read("../examples/demo.txt"));
});

test("the demo is the same on every run: its clock is its own", async () => {
  assert.deepEqual(await runDemo(), await runDemo());
});

test("the conversation in the GIF is this one, word for word, and the library sent it", async () => {
  const events = (await runDemo()).filter((e) => e.chat === "morning");
  const seen = events.filter((e) => e.who !== "library").map((e) => [e.at, e.who, e.kind === "text" ? e.text : e.kind]);
  assert.deepEqual(seen, [
    // the app starts it: the dots while the model writes, then its two lines as two bubbles
    [0, "me", "typing"],
    [
      1.2,
      "me",
      "Good morning, Charlie. You slept 7\u00a0hours and 3\u00a0minutes with good deep sleep. Your HRV is 62 and your resting heart rate is\u00a048, both right at your usual.",
    ],
    [1.2, "me", "typing"],
    [2.838, "me", "Today, the plan is a 45-\u2060minute run in zone\u00a02."],
    // their text is read as it arrives, and answered only after 2.5 s of quiet
    [7, "them", "Sounds good. What shoes should I wear today?"],
    [7, "me", "read"],
    [9.5, "me", "typing"],
    [10.7, "me", "Wear your Superblast. It\u2019s a zone\u00a02 run, so save the race shoes for Thursday\u2019s 800s."],
  ]);
  // what the model wrote is what was sent: one line a bubble, and the full stops stayed
  const wrote = events.filter((e) => e.kind === "writes").map((e) => e.text).join("\n").split("\n");
  assert.deepEqual(wrote, events.filter((e) => e.who === "me" && e.kind === "text").map((e) => e.text));
  // one turn, for the one message, and the wait before it is the note's 2.5 s
  const wait = events.find((e) => e.waits !== undefined)!;
  const turn = events.find((e) => e.kind === "note" && e.text.includes("one turn"))!;
  assert.deepEqual([wait.at, wait.waits, turn.at, turn.text], [7, 2.5, 9.5, "quiet: one turn for 1 message"]);
  assert.deepEqual(events.filter((e) => e.kind === "reads").map((e) => e.text), [
    "[m1] [Fri 9:41am] Sounds good. What shoes should I wear today?",
  ]);
});

test("what the second conversation shows is what the library did", async () => {
  const events = (await runDemo()).filter((e) => e.chat === "evening");
  const texts = (who: string) => events.filter((e) => e.who === who && e.kind === "text").map((e) => e.text);
  // three texts and a deleted draft became one turn, not three
  const turns = events.filter((e) => e.kind === "note" && e.text.startsWith("one turn"));
  assert.deepEqual(turns.map((e) => [e.at, e.text]), [[7.6, "one turn for all 3 messages"], [
    26.5,
    "one turn for 1 message",
  ]]);
  // the reply's markers and its final full stop never reached them
  assert.deepEqual(texts("me"), [
    "saturday works. 7pm at the same place?",
    "it was menya, on 4th",
    "done, saturday 7pm it is",
  ]);
  // the bubble that answers the older question went out as a reply to it; the other didn't
  assert.deepEqual(events.filter((e) => e.who === "me" && e.kind === "text").map((e) => e.replyTo ?? null), [
    "can we move friday's dinner to saturday?",
    null,
    null,
  ]);
  // the model ran twice (two requests each); the thumbs-up was settled without it
  assert.equal(events.filter((e) => e.kind === "reads").length, 2);
  assert.ok(events.some((e) => e.kind === "note" && e.text.includes("with no model call")));
  // and "thanks!!" got a heart and no words
  assert.ok(events.some((e) => e.who === "me" && e.kind === "tapback" && e.text.endsWith('on "thanks!!"')));
  assert.equal(events.at(-1)!.text, "nothing is texted");
});
