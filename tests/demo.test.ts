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

test("what the demo shows is what the library did", async () => {
  const events = await runDemo();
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
