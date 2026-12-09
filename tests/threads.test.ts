// Which bubbles go out as threaded replies.
import { test } from "node:test";
import assert from "node:assert/strict";
import { type Bubble, splitBubbles } from "../src/bubbles.ts";
import { planThreads, type Tagged, threadPlan } from "../src/threads.ts";
import { batchTags, type ThreadMessage } from "../src/transcript.ts";

const b = (text: string, re: string | null = null): Bubble => ({ text, re });
const to = (id: string) => ({ messageId: id, partIndex: 0 });
const tag = (id: string, inThread = false): Tagged => ({ id, text: "", inThread });
const tagsOf = (...tagged: Tagged[]) => new Map(tagged.map((t, i) => [`m${i + 1}`, t]));

test("selective is the default, and an answer to their newest message goes out normally", () => {
  const tags = tagsOf(tag("L1"), tag("L2"));
  const out = planThreads([b("yes"), b("how are the legs?")], tags);
  assert.deepEqual(out, [{ text: "yes", replyTo: null }, { text: "how are the legs?", replyTo: null }]);
  assert.deepEqual(planThreads([b("yes")], tags, { mode: "selective" }), [{ text: "yes", replyTo: null }]);
});

test("selective: when they wrote inside a thread, every bubble of the answer goes into it", () => {
  const out = planThreads([b("moved"), b("sunday is your long run now")], tagsOf(tag("L1"), tag("L2", true)));
  assert.deepEqual(out.map((o) => o.replyTo), [to("L2"), to("L2")]);
  assert.deepEqual(out.map((o) => o.text), ["moved", "sunday is your long run now"]);
});

test("selective: [re:mN] threads an answer to an older message of the batch", () => {
  const tags = tagsOf(tag("L1"), tag("L2"));
  const out = planThreads([b("friday works", "m1"), b("thursday goes easy", "m1"), b("the ones you raced in")], tags);
  assert.deepEqual(out.map((o) => o.replyTo), [to("L1"), to("L1"), null]);
  // A marker on the newest message changes nothing: answers to it aren't threaded.
  assert.equal(planThreads([b("sure", "m2")], tags)[0].replyTo, null);
  // An older message they wrote in a thread doesn't pull the answer to the newest into it.
  const older = tagsOf(tag("L1", true), tag("L2"));
  assert.deepEqual(planThreads([b("yes", "m1"), b("and sure")], older).map((o) => o.replyTo), [to("L1"), null]);
});

test("always: every reply bubble replies to the newest message, or to its [re:mN] message", () => {
  const tags = tagsOf(tag("L1"), tag("L2"));
  const out = planThreads([b("friday works", "m1"), b("the ones you raced in"), b("ok", "m2")], tags, {
    mode: "always",
  });
  assert.deepEqual(out.map((o) => o.replyTo), [to("L1"), to("L2"), to("L2")]);
});

test("never: nothing is threaded, whatever the markers say", () => {
  const out = planThreads([b("friday works", "m1"), b("ok")], tagsOf(tag("L1"), tag("L2", true)), { mode: "never" });
  assert.deepEqual(out, [{ text: "friday works", replyTo: null }, { text: "ok", replyTo: null }]);
});

test("a marker that names no message of the batch is sent unthreaded, in both modes", () => {
  const tags = tagsOf(tag("L1"), tag("L2", true));
  for (const mode of ["selective", "always"] as const) {
    const out = planThreads([b("x", "m9"), b("y", "your question"), b("z", "")], tags, { mode });
    assert.deepEqual(
      out,
      [{ text: "x", replyTo: null }, { text: "y", replyTo: null }, { text: "z", replyTo: null }],
      mode,
    );
  }
});

test("a text you start is never threaded", () => {
  for (const mode of ["selective", "always"] as const) {
    const out = planThreads([b("morning. how'd you sleep?"), b("x", "m1")], tagsOf(tag("L1", true)), {
      mode,
      proactive: true,
    });
    assert.deepEqual(out.map((o) => o.replyTo), [null, null], mode);
  }
});

test("selective: once they've texted again mid-answer, the answer threads to what it answers", () => {
  const tags = tagsOf(tag("L1"), tag("L2"));
  const late = { mode: "selective", newerArrived: true } as const;
  const bubbles = [b("friday works", "m1"), b("the ones you raced in"), b("sure", "m2"), b("x", "m9")];
  assert.deepEqual(planThreads(bubbles, tags, late).map((o) => o.replyTo), [to("L1"), to("L2"), to("L2"), null]);
  // before that, the answer to their newest message goes out normally
  assert.deepEqual(
    planThreads(bubbles, tags, { ...late, newerArrived: false }).map((o) => o.replyTo),
    [to("L1"), null, null, null],
  );
  // a text you start and a batch with nothing to reply to stay unthreaded
  assert.equal(planThreads([b("morning")], tags, { ...late, proactive: true })[0].replyTo, null);
  assert.equal(planThreads([b("ok")], new Map(), late)[0].replyTo, null);
  // always mode threads the same either way
  for (const newerArrived of [false, true]) {
    assert.deepEqual(planThreads([b("ok")], tags, { mode: "always", newerArrived })[0].replyTo, to("L2"));
  }
});

test("the newest message an answer goes to by default skips empty ones", () => {
  const empty = (id: string, inThread = false): Tagged => ({ ...tag(id, inThread), empty: true });
  const always = { mode: "always" } as const;
  assert.deepEqual(planThreads([b("yes")], tagsOf(tag("L1"), empty("L2")), always)[0].replyTo, to("L1"));
  // selective: their newest real message was in a thread, so the answer goes into it...
  assert.deepEqual(planThreads([b("yes")], tagsOf(tag("L1", true), empty("L2")))[0].replyTo, to("L1"));
  // ...and an empty one sent in a thread doesn't pull the answer into its thread
  assert.equal(planThreads([b("yes")], tagsOf(tag("L1"), empty("L2", true)))[0].replyTo, null);
  // nothing but empty messages: nothing to thread to
  assert.equal(planThreads([b("ok")], tagsOf(empty("L1")), always)[0].replyTo, null);
  // a marker can still name one
  assert.deepEqual(planThreads([b("ok", "m2")], tagsOf(tag("L1"), empty("L2")))[0].replyTo, to("L2"));
});

test("tapbacks are never reply targets", () => {
  const at = "2026-11-01T12:02:00Z";
  const batch: ThreadMessage[] = [
    { id: "L2", from: "them", at, text: "also my calf is tight" },
    { id: "R1", from: "them", at, text: "", tapback: { type: "like", on: "L1" } },
  ];
  const tags = batchTags(batch);
  assert.deepEqual([...tags.keys()], ["m1"]);
  const out = planThreads([b("moved it"), b("how tight?")], tags, { mode: "always" });
  assert.deepEqual(out.map((o) => o.replyTo), [to("L2"), to("L2")]);

  const tapbackOnly = batchTags([batch[1]]);
  assert.equal(tapbackOnly.size, 0);
  assert.equal(planThreads([b("moved it")], tapbackOnly, { mode: "always" })[0].replyTo, null);
});

test("from the model's text to the plan: two asks in one burst", () => {
  const at = "2026-11-01T12:02:00Z";
  const tags = batchTags([
    { id: "L1", from: "them", at, text: "can we do saturday instead?" },
    { id: "L2", from: "them", at, text: "also what was that ramen place called" },
  ]);
  const out = planThreads(splitBubbles("[re:m1] saturday works, 7?\nkiraku, on 4th street"), tags);
  assert.deepEqual(out, [
    { text: "saturday works, 7?", replyTo: to("L1") },
    { text: "kiraku, on 4th street", replyTo: null },
  ]);
});

// ---------- threadPlan: the plan while it's being sent ----------

test("threadPlan re-plans the rest once they text mid-answer, and asks only while the answer could change", async () => {
  const tags = tagsOf(tag("L1"), tag("L2"));
  const bubbles = [b("friday works", "m1"), b("the ones you raced in"), b("see you then")];
  let asked = 0;
  let arrived = false;
  const plan = threadPlan(bubbles, tags, {}, () => {
    asked++;
    return arrived;
  });
  assert.deepEqual(plan.texts, ["friday works", "the ones you raced in", "see you then"]);
  // Bubble 0 is threaded to m1 either way: nothing to ask.
  assert.deepEqual(await plan.replyTo(0), to("L1"));
  assert.equal(asked, 0);
  // Bubble 1 would move: asked, and nothing has arrived yet.
  assert.equal(await plan.replyTo(1), null);
  assert.equal(asked, 1);
  // They text again before bubble 2: it now threads to what it answers.
  arrived = true;
  assert.deepEqual(await plan.replyTo(2), to("L2"));
  assert.equal(asked, 2);
  // Once the answer is yes it isn't asked again.
  assert.deepEqual(await plan.replyTo(1), to("L2"));
  assert.equal(asked, 2);
});

test("threadPlan takes an async check, and never asks for a proactive text", async () => {
  const tags = tagsOf(tag("L1"));
  const plan = threadPlan([b("ok")], tags, {}, () => Promise.resolve(true));
  assert.deepEqual(await plan.replyTo(0), to("L1"));

  let asked = 0;
  const proactive = threadPlan([b("morning")], tags, { proactive: true }, () => {
    asked++;
    return true;
  });
  assert.equal(await proactive.replyTo(0), null);
  assert.equal(asked, 0);
});

test("a check that fails sends the bubble as planned and asks again at the next: threading never costs a reply", async () => {
  const tags = tagsOf(tag("L1"), tag("L2"));
  let asked = 0;
  const plan = threadPlan([b("yes"), b("see you then")], tags, {}, () => {
    if (asked++ === 0) throw new Error("the store is away");
    return true;
  });
  assert.equal(await plan.replyTo(0), null);
  assert.deepEqual(await plan.replyTo(1), to("L2"));
  assert.equal(asked, 2);
  // and a bubble the plan doesn't have is no reply to anything
  assert.equal(await plan.replyTo(7), null);
});
