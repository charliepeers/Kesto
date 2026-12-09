// Tapbacks: theirs read as an answer, and the model's checked before it's sent.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  answerableBubbles,
  canAnswer,
  mentions,
  normalizeEmoji,
  OWN_TAPBACKS,
  REACT_TOOL,
  reactTarget,
  reactTool,
  tapbackAnswer,
  TAPBACKS,
} from "../src/tapbacks.ts";
import type { Tagged } from "../src/threads.ts";

test("the six tapbacks: like, love and emphasize are yes, dislike is no, the rest aren't answers", () => {
  const read = (type: string) => tapbackAnswer({ type });
  assert.deepEqual(TAPBACKS.map((t) => [t, read(t)]), [
    ["love", "yes"],
    ["like", "yes"],
    ["dislike", "no"],
    ["laugh", null],
    ["emphasize", "yes"],
    ["question", null],
  ]);
  assert.equal(read("sticker"), null);
  assert.equal(read(""), null);
});

test("an emoji tapback is read by its emoji, whatever the skin tone or variation selector", () => {
  const read = (emoji: string) => tapbackAnswer({ type: "custom", emoji });
  // "\u2764\uFE0E" is the heart in its text style: the same heart
  for (const yes of ["👍", "👍🏽", "❤️", "❤", "\u2764\uFE0E", "✅", "👌", "🙌🏿", "💯", "🔥", "✔️", "✔"]) {
    assert.equal(read(yes), "yes", yes);
  }
  for (const no of ["👎", "👎🏻", "❌"]) assert.equal(read(no), "no", no);
  for (const neither of ["😂", "🤔", "🎉", "👀"]) assert.equal(read(neither), null, neither);
  assert.equal(normalizeEmoji(" 👍🏽 "), "👍");
  // A provider that sends no emoji for a standard tapback: the type decides.
  assert.equal(tapbackAnswer({ type: "like", emoji: null }), "yes");
  assert.equal(tapbackAnswer({ type: "like", emoji: "" }), "yes");
});

test("strict: only an unmistakable yes or no counts", () => {
  const strict = { strict: true };
  assert.equal(tapbackAnswer({ type: "like" }, strict), "yes");
  assert.equal(tapbackAnswer({ type: "love" }, strict), "yes");
  assert.equal(tapbackAnswer({ type: "dislike" }, strict), "no");
  // "!!" is emphasis, not agreement
  assert.equal(tapbackAnswer({ type: "emphasize" }, strict), null);
  for (const yes of ["👍", "✅", "✔️", "❤️"]) {
    assert.equal(tapbackAnswer({ type: "custom", emoji: yes }, strict), "yes");
  }
  assert.equal(tapbackAnswer({ type: "custom", emoji: "👎🏽" }, strict), "no");
  for (const neither of ["👌", "🙌", "💯", "🔥", "❌", "😂"]) {
    assert.equal(tapbackAnswer({ type: "custom", emoji: neither }, strict), null, neither);
  }
});

test("only a tapback on one of your own texts can be an answer", () => {
  assert.equal(canAnswer({ from: "me" }), true);
  assert.equal(canAnswer({ from: "them" }), false);
  assert.equal(canAnswer(null), false);
  assert.equal(canAnswer(undefined), false);
});

// ---------- which bubble a tapback answers ----------

const sent = (...texts: string[]) => texts.map((text, i) => ({ id: `B${i + 1}`, text }));
// What was proposed: dinner moved to saturday at 7.
const aboutSaturday = (text: string) => mentions(text, ["saturday", "7"]);

test("a tapback answers the question that names what you asked, and no other bubble", () => {
  const turn = sent("nice, that works", "saturday at 7 then?", "how was the trip?");
  assert.deepEqual(answerableBubbles(turn, aboutSaturday), ["B2"]);
});

test("a like on a question about something else, or on one that names nothing, decides nothing", () => {
  // "how did you sleep?" + 👍 is not a yes to moving dinner
  assert.deepEqual(answerableBubbles(sent("moved it", "how did you sleep?"), aboutSaturday), []);
  // "sound ok?" may be about the proposal or about anything else in the turn
  assert.deepEqual(answerableBubbles(sent("I can do saturday at 7", "sound ok?"), aboutSaturday), []);
  // a statement isn't a question, even one that names it
  assert.deepEqual(answerableBubbles(sent("saturday at 7 it is"), aboutSaturday), []);
});

test("a list that names the proposal carries it too, with or without a question", () => {
  const alone = sent("here's the plan", "- saturday: dinner at 7\n- sunday: brunch", "work for you?");
  assert.deepEqual(answerableBubbles(alone, aboutSaturday), ["B2"]);
  const both = sent("here's the plan", "- saturday: dinner at 7\n- sunday: brunch", "saturday at 7 ok?");
  assert.deepEqual(answerableBubbles(both, aboutSaturday), ["B2", "B3"]);
});

test("a multi-line bubble that isn't the proposal decides nothing: a like on an address is not a yes", () => {
  const turn = sent("12 Main St\nApt 4", "saturday at 7?");
  assert.deepEqual(answerableBubbles(turn, aboutSaturday), ["B2"]);
  // and with nothing named anywhere, nothing counts
  assert.deepEqual(
    answerableBubbles(sent("here's the week", "- mon: easy\n- wed: rest", "work for you?"), () => 0),
    [],
  );
});

test("two questions that name it equally: a tie is no answer", () => {
  assert.deepEqual(answerableBubbles(sent("saturday?", "or saturday night?"), aboutSaturday), []);
  // one names more of it than the other
  assert.deepEqual(answerableBubbles(sent("saturday?", "saturday at 7?"), aboutSaturday), ["B2"]);
});

test("nothing sent, nothing to answer", () => {
  assert.deepEqual(answerableBubbles([], aboutSaturday), []);
});

test("mentions reads a word with punctuation in it as its parts in a row, and a phrase as its words in a row", () => {
  assert.equal(mentions("saturday at 7:30?", ["saturday", "7:30"]), 2);
  assert.equal(mentions("7 or 30?", ["7:30"]), 0);
  assert.equal(mentions("next friday then?", ["next friday"]), 1);
  assert.equal(mentions("friday next week?", ["next friday"]), 0);
  assert.equal(mentions("half-day on friday?", ["half-day", "friday"]), 2);
  assert.equal(mentions("$20 each ok?", ["$20"]), 1);
  assert.equal(mentions("new year's eve at 8?", ["new year's", "8"]), 2);
  // the same letters however they're encoded, and marks stay inside their word
  assert.equal(mentions("caf\u00e9 at 7?", ["cafe\u0301"]), 1);
  assert.equal(
    mentions("\u0936\u0928\u093f\u0935\u093e\u0930 \u0915\u094b 7 \u092c\u091c\u0947?", [
      "\u0936\u0928\u093f\u0935\u093e\u0930",
      "7",
    ]),
    2,
  );
  assert.equal(mentions("Stra\u00dfe 7?", ["STRASSE"]), 1);
  // nothing but punctuation names nothing
  assert.equal(mentions("?!", ["?", "", "  "]), 0);
});

test("mentions counts whole words once each, in any case", () => {
  assert.equal(mentions("Saturday at 7?", ["saturday", "7"]), 2);
  assert.equal(mentions("saturday saturday SATURDAY", ["saturday", "Saturday"]), 1);
  // "7" is not in "17" or "7:30pm" as a word of its own... but "7" in "7:30" is
  assert.equal(mentions("the 17th?", ["7"]), 0);
  assert.equal(mentions("7:30?", ["7"]), 1);
  assert.equal(mentions("anything", []), 0);
  assert.equal(mentions("", ["saturday"]), 0);
});

// ---------- the model's own tapbacks ----------

const tags = new Map<string, Tagged>([
  ["m1", { id: "L1", text: "can we do saturday?", inThread: false }],
  ["m2", { id: "L2", text: "thanks!!", inThread: false }],
]);

test("react defaults to their latest message and takes a tag in any case, with or without brackets", () => {
  assert.deepEqual(reactTarget({ reaction: "love" }, tags), { ok: true, id: "L2", text: "thanks!!", reaction: "love" });
  assert.deepEqual(reactTarget({ reaction: "like", message: null }, tags), {
    ok: true,
    id: "L2",
    text: "thanks!!",
    reaction: "like",
  });
  for (const message of [" M1 ", "[m1]", " [M1] "]) {
    assert.deepEqual(reactTarget({ reaction: "like", message }, tags), {
      ok: true,
      id: "L1",
      text: "can we do saturday?",
      reaction: "like",
    }, message);
  }
});

test("a tool input is text a model wrote: anything off is refused, with an error that says what is accepted", () => {
  const refused = (input: unknown, t = tags) => {
    const result = reactTarget(input, t);
    assert.equal(result.ok, false, JSON.stringify(input));
    return result.ok ? "" : result.error;
  };
  assert.match(refused({ reaction: "thumbsup" }), /must be one of love, like, emphasize/);
  assert.match(refused({}), /must be one of/);
  assert.match(refused(null), /must be one of/);
  assert.match(refused("like"), /must be one of/);
  assert.match(refused({ reaction: "like", message: 2 }), /must be a tag/);
  // a tag it made up, or the provider's id passed directly: never a guess at another message
  assert.match(refused({ reaction: "like", message: "m9" }), /no message is tagged m9\. The tags are m1, m2/);
  assert.match(refused({ reaction: "like", message: "L1" }), /no message is tagged l1/);
  assert.match(refused({ reaction: "like", message: "" }), /no message is tagged that/);
  // a turn with no new message of theirs (a tapback, a text you start)
  assert.match(refused({ reaction: "like" }, new Map()), /nothing to react to/);
});

test("by default the model can send love, like and emphasize, and nothing that reads as a jab", () => {
  assert.deepEqual([...OWN_TAPBACKS], ["love", "like", "emphasize"]);
  assert.equal(REACT_TOOL.name, "react");
  assert.deepEqual(REACT_TOOL.input_schema.properties.reaction.enum, [...OWN_TAPBACKS]);
  assert.deepEqual(REACT_TOOL.input_schema.required, ["reaction"]);
  for (const reaction of OWN_TAPBACKS) assert.equal(reactTarget({ reaction }, tags).ok, true, reaction);
  // the schema asks; the check is what holds when a model sends one anyway
  for (const reaction of ["dislike", "question", "laugh"]) {
    assert.equal(reactTarget({ reaction }, tags).ok, false, reaction);
  }
});

test("the list of tapbacks the model may send is yours to change, in the schema and the check alike", () => {
  const all = reactTool(TAPBACKS);
  assert.deepEqual(all.input_schema.properties.reaction.enum, [...TAPBACKS]);
  for (const reaction of TAPBACKS) assert.equal(reactTarget({ reaction }, tags, TAPBACKS).ok, true, reaction);
  assert.equal(reactTarget({ reaction: "love" }, tags, ["like"]).ok, false);
});

test("one of the six is read by its type, whatever emoji an adapter sent along with it", () => {
  assert.equal(tapbackAnswer({ type: "dislike", emoji: "👍" }), "no");
  assert.equal(tapbackAnswer({ type: "emphasize", emoji: "‼️" }), "yes");
  assert.equal(tapbackAnswer({ type: "emphasize", emoji: "‼️" }, { strict: true }), null);
  assert.equal(tapbackAnswer({ type: "sticker", emoji: "👍" }), "yes");
});

test("a question asked with a full-width or an Arabic question mark is one a tapback can answer", () => {
  assert.deepEqual(answerableBubbles([{ id: "B1", text: "土曜日の7時でいい？" }], () => 1), ["B1"]);
  assert.deepEqual(answerableBubbles([{ id: "B1", text: "هل يناسبك السبت؟" }], () => 1), ["B1"]);
  assert.deepEqual(answerableBubbles([{ id: "B1", text: "土曜日の7時にしよう。" }], () => 1), []);
});
