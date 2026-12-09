// The model's reply -> bubbles. Runs on Deno (`deno task test`) and on Node (`npm test`).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  type Bubble,
  capBubbles,
  cleanLine,
  dropFinalStop,
  isQuestion,
  MAX_REPLY_CHARS,
  splitBubbles,
  stripLinks,
  stripTags,
  toBubbles,
  typingDelayMs,
  typingPauseMs,
} from "../src/bubbles.ts";

const b = (text: string, re: string | null = null): Bubble => ({ text, re });

// ---------- lines, groups, markdown ----------

test("each line is its own bubble", () => {
  assert.deepEqual(toBubbles("hey\nhow'd you sleep?"), ["hey", "how'd you sleep?"]);
});

test("blank lines, surrounding whitespace and Windows line endings disappear", () => {
  assert.deepEqual(toBubbles("\n\n  easy today  \n\n\nyour call\n"), ["easy today", "your call"]);
  assert.deepEqual(toBubbles("one\r\ntwo\r\n"), ["one", "two"]);
});

test("a <group> stays in one bubble", () => {
  const raw = "got it\n<group>\n- mon: 8 easy\n- tue: 10x400\n</group>\nlooks solid";
  assert.deepEqual(toBubbles(raw), ["got it", "- mon: 8 easy\n- tue: 10x400", "looks solid"]);
});

test("an unclosed <group> falls back to one bubble per line", () => {
  assert.deepEqual(toBubbles("<group>\nmon\ntue"), ["mon", "tue"]);
});

test("list lines stay in one bubble even without <group>", () => {
  assert.deepEqual(toBubbles("got it\n- mon: 8 easy\n- tue: 10x400\nlooks solid"), [
    "got it",
    "- mon: 8 easy\n- tue: 10x400",
    "looks solid",
  ]);
  assert.deepEqual(toBubbles("bring:\n1. a jacket\n2) your charger"), ["bring:", "1. a jacket\n2) your charger"]);
});

test("markdown is stripped", () => {
  assert.equal(cleanLine("**easy** today"), "easy today");
  assert.equal(cleanLine("__easy__ today"), "easy today");
  assert.equal(cleanLine("# Plan"), "Plan");
  assert.equal(cleanLine("* slow pace"), "- slow pace");
  assert.equal(cleanLine("• slow pace"), "- slow pace");
  assert.equal(cleanLine("keep it *really* easy"), "keep it really easy");
  assert.equal(cleanLine("`40 min`"), "40 min");
});

test("shorthand with symbols in it survives the markdown strip", () => {
  const pace = "10x400 @ 5k pace, bail if rep 2 is slower than 3:35";
  assert.equal(cleanLine(pace), pace);
  assert.equal(cleanLine("4 * 1 mile"), "4 * 1 mile");
  assert.equal(cleanLine("2 * 3 * 4 = 24"), "2 * 3 * 4 = 24");
});

test("marks inside a word or a number are what was written: exponents, file names and links keep them", () => {
  for (
    const said of [
      "2**10 is 1024 and 2**8 is 256",
      "x**2 + y**2 = z**2",
      "https://example.com/a_b/c__d__e",
      "see __init__.py",
      "snake__case__name here",
      "f(*args, **kwargs)",
      "it's 5`2 and she's 5`9",
      "# of people coming?",
    ]
  ) {
    assert.equal(cleanLine(said), said, said);
  }
  // where markdown would show emphasis, the marks still go
  assert.equal(cleanLine("**Mon**: easy"), "Mon: easy");
  assert.equal(cleanLine("**Mon:** easy"), "Mon: easy");
  assert.equal(cleanLine('(**bold**), "__quoted__" and ***both***.'), '(bold), "quoted" and both.');
  assert.equal(cleanLine("the `id`s and ```code```"), "the ids and code");
  assert.equal(cleanLine("## notes"), "notes");
});

test("a fenced block loses its fences, and a line with nothing to see on it is no bubble", () => {
  assert.deepEqual(toBubbles("```js\nconst a = 1;\n```"), ["const a = 1;"]);
  assert.deepEqual(toBubbles("\u200B"), []);
  assert.deepEqual(toBubbles("hi\n\u200B\u200D\uFEFF\nthere"), ["hi", "there"]);
  assert.deepEqual(toBubbles("<group/>\nhello\n<group />"), ["hello"]);
});

test("every kind of line break is a line break, and a control character never reaches a bubble", () => {
  assert.deepEqual(toBubbles("one\rtwo\u0085three\u2028four\u2029five\fsix"), [
    ...["one", "two", "three", "four", "five", "six"],
  ]);
  assert.deepEqual(toBubbles("be\u0000ep\u0007"), ["beep"]);
});

test("speaker labels, tags and timestamps the model copied are removed", () => {
  assert.equal(cleanLine("[assistant] hey"), "hey");
  assert.equal(cleanLine("[Assistant] hey"), "hey");
  assert.equal(cleanLine("assistant: hey"), "hey");
  assert.equal(cleanLine("Assistant: hey"), "hey");
  assert.equal(cleanLine("[m1] [Sun 7:02am] hi"), "hi");
  // your agent's own name, when you say what it is
  assert.equal(cleanLine("[sam] hey", ["sam"]), "hey");
  assert.equal(cleanLine("[Sam] hey", ["sam"]), "hey");
  assert.equal(cleanLine("sam: hey", ["sam"]), "hey");
  assert.equal(cleanLine("[sam] [m2] sam: hey", ["sam"]), "hey");
  assert.deepEqual(toBubbles("sam: [re:m1] hi\n[sam] hey", { names: ["sam"] }), ["hi", "hey"]);
  // a name is a label only as a whole word before a colon or in brackets
  assert.equal(cleanLine("same: as last time", ["sam"]), "same: as last time");
  assert.equal(cleanLine("sam said yes", ["sam"]), "sam said yes");
  // and a name with regex characters in it is taken literally
  assert.equal(cleanLine("a.i: hey", ["a.i"]), "hey");
  assert.equal(cleanLine("abi: hey", ["a.i"]), "abi: hey");
});

test("without brackets a name is a label only as you spelled it: a sentence that starts with the name keeps it", () => {
  assert.equal(cleanLine("Sam: short for Samantha", ["sam"]), "Sam: short for Samantha");
  assert.equal(cleanLine("Sam, short for Samantha", ["sam"]), "Sam, short for Samantha");
  assert.deepEqual(toBubbles("Sam: that's me. Samantha: also me", { names: ["sam"] }), [
    "Sam: that's me. Samantha: also me",
  ]);
  // pass the capital too if your prompt writes it that way
  assert.equal(cleanLine("Sam: hey", ["sam", "Sam"]), "hey");
  // reply markers after a label still thread, in any case
  assert.deepEqual(splitBubbles("[sam] [re:m1] hi\nsam: [re:m3] hey", { names: ["sam"] }), [
    { text: "hi", re: "m1" },
    { text: "hey", re: "m3" },
  ]);
  assert.deepEqual(splitBubbles("[RE: M2] ok"), [{ text: "ok", re: "m2" }]);
});

test("only the thread's own timestamp is taken off the start of a line: a day label stays", () => {
  // the stamp as transcript.ts writes it, with the date on older messages
  assert.equal(cleanLine("[Sun 7:02am] hi"), "hi");
  assert.equal(cleanLine("[Tue Oct 27 9:00pm] hi"), "hi");
  assert.equal(cleanLine("[sat 11:45 PM] hi"), "hi");
  // a label the model wrote for a day
  assert.equal(cleanLine("[Mon 11/30] dinner at 7"), "[Mon 11/30] dinner at 7");
  assert.equal(cleanLine("[Sat morning] farmers market"), "[Sat morning] farmers market");
  assert.equal(cleanLine("[Sun] brunch"), "[Sun] brunch");
  assert.equal(cleanLine("[Mon Nov 30] day off"), "[Mon Nov 30] day off");
  assert.deepEqual(toBubbles("<group>\n[Mon 11/30] dinner at 7\n[Tue 12/01] nothing\n</group>"), [
    "[Mon 11/30] dinner at 7\n[Tue 12/01] nothing",
  ]);
});

test("an empty reply sends nothing", () => {
  assert.deepEqual(toBubbles(""), []);
  assert.deepEqual(toBubbles("  \n "), []);
});

test("<silent/> and placeholder replies send nothing", () => {
  assert.deepEqual(toBubbles("<silent/>"), []);
  assert.deepEqual(toBubbles("<silent />"), []);
  assert.deepEqual(toBubbles("[tapback: love]"), []);
  assert.deepEqual(toBubbles("[no new message]"), []);
  assert.deepEqual(toBubbles("[earlier messages not shown]"), []);
  assert.deepEqual(toBubbles("nice work\n<silent/>"), ["nice work"]);
  const placeholders = [
    ...["(no reply)", "[no reply]", "(silent)", "[silent]", "(empty)", "[empty message]", "(nothing to add)"],
    ...["(nothing to send)", "[nothing to say]", "(no response needed)", "(No message sent.)"],
    ...["No message needed.", "No reply needed", "no response", "No reply", "No text needed!"],
  ];
  for (const text of placeholders) assert.deepEqual(toBubbles(text), [], text);
  assert.deepEqual(toBubbles("nice work\n(no reply)"), ["nice work"]);
  // but a sentence that merely starts like one is a sentence
  assert.deepEqual(toBubbles("no reply yet from the venue"), ["no reply yet from the venue"]);
});

test("a bare placeholder among other lines is news, and is sent", () => {
  const news = ["checked with the venue", "no response", "will try again tomorrow"];
  assert.deepEqual(toBubbles(news.join("\n")), news);
  assert.deepEqual(toBubbles("No reply\nNo message needed."), []);
  assert.deepEqual(toBubbles("on it\n(no reply)"), ["on it"]);
});

test("a short answer that looks like a placeholder is still an answer, and is sent", () => {
  const answers = [
    ...["Nothing to add", "Empty", "Silent", "Nothing to say", "Nothing to send", "Empty message"],
    ...["Empty.", "Silent!", "Nothing to add to that plan"],
  ];
  for (const text of answers) assert.equal(toBubbles(text).length, 1, text);
  assert.deepEqual(toBubbles("anything to change?\nNothing to add"), ["anything to change?", "Nothing to add"]);
  assert.deepEqual(toBubbles("Empty\nthe fridge, I mean"), ["Empty", "the fridge, I mean"]);
});

// ---------- the ceiling, and smaller caps ----------

test("more than six bubbles are folded into the sixth", () => {
  const bubbles = toBubbles("1\n2\n3\n4\n5\n6\n7\n8");
  assert.equal(bubbles.length, 6);
  assert.equal(bubbles[5], "6\n7\n8");
});

test("a higher max raises the ceiling", () => {
  assert.equal(toBubbles("1\n2\n3\n4\n5\n6\n7\n8", { max: 8 }).length, 8);
  assert.deepEqual(toBubbles("1\n2\n3\n4\n5\n6\n7\n8\n9", { max: 8 }).at(-1), "8\n9");
});

test("a cap that isn't a number is the usual cap, never no cap", () => {
  assert.equal(toBubbles("1\n2\n3\n4\n5\n6\n7\n8", { max: Number.NaN }).length, 6);
  assert.equal(capBubbles("12345678".split("").map((text) => b(text)), Number.NaN).length, 6);
});

test("a reply is read up to 20,000 characters and cut at a whole line: what took seconds takes milliseconds", () => {
  assert.equal(MAX_REPLY_CHARS, 20_000);
  const lines = toBubbles("see you at seven\n".repeat(2000), { max: 5000 }); // 34,000 characters in
  assert.ok(lines.length > 1000 && lines.every((line) => line === "see you at seven"));
  assert.ok(lines.join("\n").length <= MAX_REPLY_CHARS);
  // one line with no break in it is cut at the bound, and never through the middle of an emoji
  const [one] = toBubbles("a" + "😀".repeat(15_000));
  assert.equal(one, "a" + "😀".repeat(9999));
  // the replies that took between one and seven seconds before the bound and the patterns'
  // own limits (measured on 60,000 to 100,000 characters): each is done in well under one
  const strip = { links: "strip" as const };
  const slow: [string, { links?: "strip" }][] = [["a", strip], ["a-", strip], [" [re:", {}], [" *a", {}], ["[", strip]];
  for (const [unit, options] of [...slow, ["a.co\n", strip] as const, [" ", {}] as const, [": ", strip] as const]) {
    const started = performance.now();
    splitBubbles(unit.repeat(40_000), options);
    assert.ok(performance.now() - started < 1000, JSON.stringify(unit));
  }
});

test("a question is a question in Chinese, Japanese and Arabic too", () => {
  assert.ok(isQuestion("土曜日の7時でいい？") && isQuestion("هل يناسبك السبت؟") && !isQuestion("明天见。"));
  // folded as a statement and the question after it, with no Latin full stop put after "？"
  assert.deepEqual(toBubbles("你好。\n今天怎么样？\n明天见。", { max: 2 }), ["你好。 今天怎么样？", "明天见。"]);
});

const texts = (raw: string, max: number) => splitBubbles(raw, { max }).map((x) => x.text);

test("a smaller cap: a statement goes with what follows it, and a question stays a one-line bubble", () => {
  const draft = "nice work on the 10k\nlegs ok?\nfor tomorrow i'd swap the 6x800 for 40 min easy\nsound good?";
  assert.deepEqual(texts(draft, 3), [
    "nice work on the 10k",
    "legs ok?",
    "for tomorrow i'd swap the 6x800 for 40 min easy. sound good?",
  ]);
  assert.deepEqual(texts(draft, 2), [
    "nice work on the 10k. legs ok?",
    "for tomorrow i'd swap the 6x800 for 40 min easy. sound good?",
  ]);
  assert.deepEqual(texts(draft, 1), [
    "nice work on the 10k. legs ok? for tomorrow i'd swap the 6x800 for 40 min easy. sound good?",
  ]);
  assert.deepEqual(texts("done!\neasy it is\nsee you thursday", 2), ["done!", "easy it is. see you thursday"]);
  assert.deepEqual(texts("hey\nhow'd you sleep?", 3), ["hey", "how'd you sleep?"], "within the cap, as it was");
  assert.deepEqual(texts(draft, 6), toBubbles(draft), "six, unchanged");
  assert.deepEqual(texts(draft, 0), texts(draft, 1), "a cap below one is one");
});

test("a smaller cap keeps plans whole: a lead-in joins the plan, the question stays out of it", () => {
  const plan =
    "here's next week\n<group>\n- mon: 20 min easy\n- wed: 20 min easy\n</group>\nall easy, walk breaks are fine\nwork for you?";
  assert.deepEqual(texts(plan, 3), [
    "here's next week",
    "- mon: 20 min easy\n- wed: 20 min easy",
    "all easy, walk breaks are fine. work for you?",
  ]);
  assert.deepEqual(texts(plan, 2), [
    "here's next week\n- mon: 20 min easy\n- wed: 20 min easy",
    "all easy, walk breaks are fine. work for you?",
  ]);
  const groups = ["- a\n- b", "- c\n- d", "- e\n- f"].map((text) => ({ text, re: null }));
  assert.deepEqual(
    capBubbles(groups, 2).map((x) => x.text),
    ["- a\n- b", "- c\n- d\n- e\n- f"],
    "only plans left: the last ones together",
  );
});

test("a smaller cap keeps answers to different messages apart when it can", () => {
  const two = "[re:m1] yes, friday works\n[re:m1] thursday goes easy\nthe pair you've done your long runs in";
  assert.deepEqual(splitBubbles(two, { max: 2 }).map((x) => [x.text, x.re]), [
    ["yes, friday works. thursday goes easy", "m1"],
    ["the pair you've done your long runs in", null],
  ]);
  const four = `${two}\nwhich ones are those again?`;
  assert.deepEqual(splitBubbles(four, { max: 3 }).map((x) => [x.text, x.re]), [
    ["yes, friday works", "m1"],
    ["thursday goes easy", "m1"],
    ["the pair you've done your long runs in. which ones are those again?", null],
  ]);
});

test("capBubbles leaves its input alone", () => {
  const input = [b("a"), b("b"), b("c")];
  capBubbles(input, 1);
  assert.deepEqual(input, [b("a"), b("b"), b("c")]);
});

// ---------- [re:mN] markers ----------

test("list lines that answer different messages are separate bubbles; one answer's list stays together", () => {
  assert.deepEqual(splitBubbles("[re:m1] 1. yes\n[re:m2] 2. no"), [b("1. yes", "m1"), b("2. no", "m2")]);
  assert.deepEqual(splitBubbles("- a\n- b\n[re:m1] - c"), [b("- a\n- b", null), b("- c", "m1")]);
  // the same answer, marked once or on every line, is one list
  assert.deepEqual(splitBubbles("[re:m1] 1. yes\n2. no"), [b("1. yes\n2. no", "m1")]);
  assert.deepEqual(splitBubbles("[re:m1] - a\n[re:m1] - b"), [b("- a\n- b", "m1")]);
});

test("a leading [re:mN] comes off the bubble and is kept for threading", () => {
  assert.deepEqual(splitBubbles("[re:m1] yes, friday works\nthe pair you've done your long runs in"), [
    b("yes, friday works", "m1"),
    b("the pair you've done your long runs in"),
  ]);
  assert.deepEqual(splitBubbles("[RE: M2] ok"), [b("ok", "m2")]);
  // after a copied speaker label or tag
  assert.deepEqual(splitBubbles("[assistant] [re:m1] hi\nassistant: [re:m3] hey"), [b("hi", "m1"), b("hey", "m3")]);
});

test("unknown and malformed tags are stripped too", () => {
  assert.deepEqual(splitBubbles("[re:m9] hi"), [b("hi", "m9")]);
  assert.deepEqual(splitBubbles("[re:your question] sure"), [b("sure", "your question")]);
  assert.deepEqual(toBubbles("[re:] ok\n[re:m7] there"), ["ok", "there"]);
});

test("a marker anywhere but the start is removed and not used", () => {
  assert.deepEqual(splitBubbles("ok [re:m1] then"), [b("ok then")]);
  assert.deepEqual(splitBubbles("- [re:m1] mon: easy"), [b("- mon: easy")]);
  assert.equal(cleanLine("[re:m2] **easy** today"), "easy today");
});

test("a marker on its own line goes with the next bubble and is never sent alone", () => {
  assert.deepEqual(splitBubbles("[re:m1]\nfriday works"), [b("friday works", "m1")]);
  assert.deepEqual(splitBubbles("fine\n[re:m2]"), [b("fine")]);
  assert.deepEqual(splitBubbles("[re:m1]"), []);
  assert.deepEqual(splitBubbles("  [re:m1]  \n\n"), []);
  // a bubble's own marker wins over a carried one
  assert.deepEqual(splitBubbles("[re:m1]\n[re:m2] hi"), [b("hi", "m2")]);
});

test("a marked placeholder or silence still sends nothing", () => {
  assert.deepEqual(splitBubbles("[re:m1] <silent/>"), []);
  assert.deepEqual(splitBubbles("[re:m1] (no reply)"), []);
  assert.deepEqual(splitBubbles("[re:m2] [tapback: love]"), []);
});

test("a marked list or <group> stays one bubble", () => {
  const plan = "- mon: easy\n- tue: rest";
  assert.deepEqual(splitBubbles("[re:m1] <group>\n- mon: easy\n- tue: rest\n</group>"), [b(plan, "m1")]);
  assert.deepEqual(splitBubbles("<group>\n[re:m2] - mon: easy\n[re:m2] - tue: rest\n</group>"), [b(plan, "m2")]);
  assert.deepEqual(splitBubbles("[re:m1] - mon: easy\n- tue: rest\nlooks good?"), [b(plan, "m1"), b("looks good?")]);
});

test("folding past six bubbles keeps the sixth one's marker and drops the rest", () => {
  const bubbles = splitBubbles("1\n2\n3\n4\n5\n[re:m1] 6\n[re:m2] 7\n8");
  assert.equal(bubbles.length, 6);
  assert.deepEqual(bubbles[5], b("6\n7\n8", "m1"));
});

test("a separator right after a leading reply marker comes off with it", () => {
  for (
    const raw of [
      "[re:m1]: yes, friday works",
      "[re:m1] : yes, friday works",
      "[re:m1] — yes, friday works",
      "[re:m1] – yes, friday works",
      "[re:m1] -- yes, friday works",
      "[re:m1] -> yes, friday works",
      "[re:m1]- yes, friday works",
      "[assistant] [re:m1]: yes, friday works",
    ]
  ) {
    assert.deepEqual(splitBubbles(raw), [b("yes, friday works", "m1")], raw);
  }
  // "- " after a marker is a separator on its own, and a list bullet next to the answer's list.
  assert.deepEqual(splitBubbles("[re:m1] - yes, friday works\nthe pair you raced in"), [
    b("yes, friday works", "m1"),
    b("the pair you raced in"),
  ]);
  assert.deepEqual(splitBubbles("[re:m1] - mon: easy\n- tue: rest"), [b("- mon: easy\n- tue: rest", "m1")]);
  assert.deepEqual(splitBubbles("[re:m1] - yes\n[re:m2] - the ones you raced in"), [
    b("yes", "m1"),
    b("the ones you raced in", "m2"),
  ]);
  // A marker and its separator alone still go with the next bubble; text without a marker is untouched.
  assert.deepEqual(splitBubbles("[re:m1]:\nfriday works"), [b("friday works", "m1")]);
  assert.deepEqual(splitBubbles("sure: 30 min, easy"), [b("sure: 30 min, easy")]);
  // An emoticon right after a marker is text, not a separator.
  assert.deepEqual(splitBubbles("[re:m1] :) sounds good"), [b(":) sounds good", "m1")]);
  assert.deepEqual(splitBubbles("[re:m1] ;) fair"), [b(";) fair", "m1")]);
  assert.equal(cleanLine("[re:m2] — **easy** today"), "easy today");
});

test("a sign after a reply marker that belongs to the words stays with them", () => {
  assert.deepEqual(splitBubbles("[re:m1] > 5k is too far"), [b("> 5k is too far", "m1")]);
  assert.deepEqual(splitBubbles("[re:m1] ~ 20 min"), [b("~ 20 min", "m1")]);
  assert.deepEqual(splitBubbles("[re:m1] -5 degrees out"), [b("-5 degrees out", "m1")]);
  assert.deepEqual(splitBubbles("[re:m1] : )"), [b(": )", "m1")]);
});

test("only what the app writes is taken for a tag: a road and a subject line stay, a tag in two brackets is read", () => {
  assert.deepEqual(toBubbles("[M25] is closed tonight"), ["[M25] is closed tonight"]);
  assert.deepEqual(toBubbles("the subject was [Re: invoice] right?"), ["the subject was [Re: invoice] right?"]);
  assert.deepEqual(splitBubbles("[re:[m1]] yes"), [b("yes", "m1")]);
  assert.deepEqual(toBubbles("ok [re:2] then [re:] fine"), ["ok then fine"]);
});

// ---------- links ----------

test("links are kept unless you ask for them to come out", () => {
  const raw = "here's the menu: https://example.com/menu";
  assert.deepEqual(toBubbles(raw), [raw]);
  assert.deepEqual(toBubbles(raw, { links: "strip" }), []);
});

test("stripped links: web addresses, www. hosts, bare domains, emails and markdown links (their words stay)", () => {
  const cases: [string, string, number][] = [
    ["see https://www.runnersworld.com/training/a123/ for more", "see for more", 1],
    ["check www.example.org/people/1, it's good", "check, it's good", 1],
    ["here's one: runnersworld.com", "", 1],
    ["the study (bjsm.bmj.com) says so", "the study says so", 1],
    ["parkrun.org.uk has the times", "has the times", 1],
    ["nhs.uk/live-well and cdc.gov both say so", "and both say so", 2],
    ["[tips](https://x.y/tips) for treadmills", "tips for treadmills", 1],
    ["[the BJSM paper](bjsm.bmj.com/content/59) is the one", "the BJSM paper is the one", 1],
    ["email sam@example.com anytime", "email anytime", 1],
    ["<https://example.com/a>", "", 1],
    ["bit.ly/3xyz", "", 1],
    // Nothing left half-cut: brackets inside an address, quotes around one, mailto:, a link in
    // <...> inside a markdown link, a shortener's ending, a longer country ending.
    ["see (https://en.wikipedia.org/wiki/Running_(sport)) for more", "see for more", 1],
    ["see https://x.com/a_(b)/c for more", "see for more", 1],
    ["[wiki](https://en.wikipedia.org/wiki/Foo_(bar)) is good", "wiki is good", 1],
    ['see "https://x.com/a" for it', "see for it", 1],
    ["[the treadmill piece](<https://x.com>) is good", "the treadmill piece is good", 1],
    ["write to mailto:sam@example.com", "write to", 1],
    ["watch youtu.be/xyz for race povs", "watch for race povs", 1],
    ["go to runnersworld.com.au/x", "go to", 1],
    ["365tips.org", "", 1],
    // A clause that only pointed at the link goes with it.
    ["here's the study: www.bjsm.bmj.com.", "", 1],
    ["the sleep study is solid. here's where I read about it: https://x.com/a", "the sleep study is solid.", 1],
    ["the study: bjsm.bmj.com, worth a read", "the study, worth a read", 1],
  ];
  for (const [raw, text, removed] of cases) assert.deepEqual(stripLinks(raw), { text, removed }, raw);
});

test("shorthand, plan lines and other dots are never taken for links", () => {
  const keep = [
    "5k easy, then 6:30 tomorrow",
    "e.g. a 5k parkrun",
    "i.e. easy",
    "headwind at 30 km/h",
    "4:30/km for the reps",
    "hills w/ strides",
    "21.1 km in 1:52, so 1.5 to 2.3 times the rate",
    "7 a.m. start, the U.S. trials, per the NWS",
    "- sat: parkrun (5k) at 9:00",
    "- sun: 2.5h long w/ 3x10' @ MP",
    "- wed: 6x(3' on/2' off)",
    "- thu: 45' easy + 6x20'' strides",
    "Tue: 8x400 @ 5k pace, 90s jog",
    "5.2k, No.1, St.Louis, Node.js, plan.pdf, ok.so",
    "[re:m1] yes, friday works",
    "[easy](ish) is not a link",
    "ran 10k.net time 52:00",
    "up to 10k, back to easy",
    // A host that goes on past a known ending is left whole, never cut in two.
    "maps.app.xyz/abc",
  ];
  for (const line of keep) assert.deepEqual(stripLinks(line), { text: line, removed: 0 }, line);
});

test("a bubble that was only a link is dropped, and the rest of the reply is untouched", () => {
  const strip = { links: "strip" } as const;
  // The line that led in to it goes too (its last clause, or all of it); a plan line never does.
  assert.deepEqual(toBubbles("good one on treadmill runs:\nhttps://example.com/treadmill\nkeep it chatty", strip), [
    "keep it chatty",
  ]);
  assert.deepEqual(
    toBubbles("the sleep study is solid. here's where I read about it:\nhttps://example.com/x\nsunday stays", strip),
    ["the sleep study is solid", "sunday stays"],
  );
  assert.deepEqual(toBubbles("this week:\n<group>\n- mon: easy\n</group>", strip), ["this week:", "- mon: easy"]);
  assert.equal(stripLinks("- tue: www.track.co").text, "- tue");
  assert.deepEqual(
    splitBubbles("[re:m1] see www.example.org.\nsunday stays", strip).map((x) => [x.text, x.re]),
    [["see", "m1"], ["sunday stays", null]],
  );
  // A reply that was only a link leaves no marker behind to thread the next bubble.
  assert.deepEqual(
    splitBubbles("[re:m1] https://example.com/a\nsunday stays", strip).map((x) => [x.text, x.re]),
    [["sunday stays", null]],
  );
  assert.deepEqual(toBubbles("got it\n<group>\n- mon: 8 easy\n- tue: 10x400 www.track.co\n</group>", strip), [
    "got it",
    "- mon: 8 easy\n- tue: 10x400",
  ]);
});

// ---------- tags ----------

const kept = (text: string) => assert.deepEqual(stripTags(text), { text, removed: 0 }, text);

test("a link wrapped in markdown comes out with its wrapping, and an emoticon keeps its space", () => {
  const strip = { links: "strip" as const };
  for (const raw of ["try __https://example.com/a__ now", "try **https://example.com/a** now"]) {
    assert.deepEqual(toBubbles(raw, strip), ["try now"], raw);
  }
  assert.deepEqual(toBubbles("try `https://example.com/a` now", strip), ["try now"]);
  assert.deepEqual(toBubbles("see https://example.com :)", strip), ["see :)"]);
  assert.deepEqual(toBubbles("<b>nice</b> :) <i>really</i> , yes"), ["nice :) really, yes"]);
});

test("what stripping can't tell from a link goes too: a name spelled like a domain", () => {
  const strip = { links: "strip" as const };
  assert.deepEqual(toBubbles("socket.io is down", strip), ["is down"]);
  assert.deepEqual(toBubbles("I use ASP.NET daily", strip), ["I use daily"]);
  assert.deepEqual(toBubbles("I use ASP.NET daily"), ["I use ASP.NET daily"]);
});

test("a comparison written with < and > is not taken for a tag, one-letter names included", () => {
  const comparisons = [
    "keep it <z2 for the first half, >z3 only on the hills",
    "anything <$20 is fine, >$50 ask me first",
    "HR <zone 2 today -> full rest tomorrow",
    "if it's <mild> carry on, if it's <sharp> stop and call 911",
    "- mon: <z2 30 min",
    "stay <budget for the first week and >budget after",
    "send me <distance> and <time> after each run",
    "<easy> means you can talk in full sentences",
    "if the answer is <yes> to any of those, call me",
    "sleep <6h -> shorten it; sleep >7h -> as planned",
    "a<b and b>c, so a<c",
    "if a<b>c then stop",
    "n<i>m and x<p>y, so p<u>v",
    "pace2<b>3",
    "love you <3",
    "under 20 min < 5k pace",
  ];
  for (const text of comparisons) kept(text);
  // and they reach the reader whole: with the middle gone, the first one says the opposite
  assert.deepEqual(toBubbles("keep it <z2 for the first half, >z3 only on the hills"), [
    "keep it <z2 for the first half, >z3 only on the hills",
  ]);
  assert.deepEqual(toBubbles("<group>\n- mon: <z2 30 min\n- tue: rest\n- wed: >z3 intervals\n</group>"), [
    "- mon: <z2 30 min\n- tue: rest\n- wed: >z3 intervals",
  ]);
});

test("what reads as markup comes out: closing tags, self-closing ones, attributes, pairs, common formatting tags", () => {
  const cases: [string, string, number][] = [
    ["stop if it goes <b>above</b> 180", "stop if it goes above 180", 2],
    ["<strong>not</strong> before friday", "not before friday", 2],
    ['<source id="menu-3"/> open until ten', "open until ten", 1],
    ["<source id='menu-3'> open until ten", "open until ten", 1],
    ['<span style="color:red">closed</span> today', "closed today", 2],
    ["today<br>thursday<br/>sunday<br />", "today\nthursday\nsunday", 3], // a break is a break
    ["<p>first</p><p>second</p>", "first\nsecond", 4],
    ["<ul><li>mon: easy</li><li>tue: rest</li></ul>", "mon: easy\ntue: rest", 6],
    ["<p>40 min", "40 min", 1],
    ["<b>40 min", "40 min", 1], // cut off before its closing tag
    ["40 min</b>", "40 min", 1],
    ["<cite>the menu</cite>, the new one", "the menu, the new one", 2],
    ["<mild>pain</mild> is fine", "pain is fine", 2], // a pair is markup whatever its name
    ["<note/>see you there", "see you there", 1],
    ["<I>short</I> and <EM>sweet</EM>", "short and sweet", 4],
    ["<a href=https://example.com/x>the menu</a>", "the menu", 2],
  ];
  for (const [raw, text, removed] of cases) assert.deepEqual(stripTags(raw), { text, removed }, raw);
  // a pair split over two lines is still a pair
  assert.deepEqual(stripTags("<reply>\nsee you there\n</reply>"), { text: "\nsee you there\n", removed: 2 });
  assert.deepEqual(toBubbles("<b>easy</b> today\n<group>\n- mon: <i>8k</i> easy\n</group>"), [
    "easy today",
    "- mon: 8k easy",
  ]);
  // a tag that breaks a line in HTML breaks the bubble here: the words never run together
  assert.deepEqual(toBubbles("see you at 7<br>bring the bike"), ["see you at 7", "bring the bike"]);
  // the reply's own markup is left for splitBubbles
  for (const own of ["<group>\n- mon: easy\n</group>", "<silent/>", "<silent />", '<group id="1">']) kept(own);
});

test("a <group> with attributes groups its lines and is never texted", () => {
  assert.deepEqual(toBubbles('<group id="1">\n- a\n- b\n</group>'), ["- a\n- b"]);
  assert.deepEqual(
    toBubbles('here you go\n<group id="week" n=2>\n- mon: easy\n- tue: rest\n</group >\nwork for you?'),
    ["here you go", "- mon: easy\n- tue: rest", "work for you?"],
  );
  // unclosed: one bubble per line, without the tag
  assert.deepEqual(toBubbles('<group id="1">\nmon\ntue'), ["mon", "tue"]);
  // "<group" before a comparison isn't the tag
  assert.deepEqual(toBubbles("price <group rate is fine, effort >7 is not"), [
    "price <group rate is fine, effort >7 is not",
  ]);
});

test("onRemoved says how many links and tags came out, never what they said", () => {
  const seen: unknown[] = [];
  const onRemoved = (removed: { links: number; tags: number }) => void seen.push(removed);
  toBubbles("the zebrafinch study: https://zebrafinch.example.com/p\n<b>quokka</b> pace today", {
    links: "strip",
    onRemoved,
  });
  assert.deepEqual(seen, [{ links: 1, tags: 2 }]);
  toBubbles("nothing to take out", { links: "strip", onRemoved });
  assert.equal(seen.length, 1, "not called when nothing came out");
});

// ---------- the final full stop ----------

test("a one-line bubble loses its final full stop; one between sentences stays", () => {
  assert.deepEqual(toBubbles("done. easy it is.\nNo.\n40 min."), ["done. easy it is", "No", "40 min"]);
  assert.equal(dropFinalStop("(only if it doesn't hurt)."), "(only if it doesn't hurt)");
  assert.equal(dropFinalStop("21.1."), "21.1");
  assert.deepEqual(toBubbles("done.", { finalStop: "keep" }), ["done."]);
});

test("an ellipsis, an abbreviation's dot, ? and ! stay, and so do the dots in a plan", () => {
  for (
    const s of [
      "see you at 7 a.m.",
      "e.g.",
      "fuel, fluids, etc.",
      "hmm...",
      "the U.S.",
      "vs.",
      "how'd it feel?",
      "a PB!",
      "ok",
    ]
  ) {
    assert.equal(dropFinalStop(s), s, s);
  }
  assert.deepEqual(toBubbles("<group>\n- mon: easy.\n- tue: rest.\n</group>"), ["- mon: easy.\n- tue: rest."]);
});

test("an abbreviation with dots inside keeps its last one; a unit or an address loses the sentence's", () => {
  for (const kept of ["She has a Ph.D.", "(e.g.", "the U.S.A.", "at 7\u00A0a.m."]) {
    assert.equal(dropFinalStop(kept), kept);
  }
  assert.equal(dropFinalStop("5 ft."), "5 ft");
  assert.equal(dropFinalStop("see example.com."), "see example.com");
  assert.equal(dropFinalStop("."), ".");
});

// ---------- typing time ----------

test("typing time stays between 0.7 and 2.6 seconds", () => {
  assert.equal(typingDelayMs("ok"), 700);
  assert.equal(typingDelayMs("x".repeat(500)), 2600);
});

test("the pause shrinks to fit the deadline and never goes below zero", () => {
  const long = "x".repeat(500);
  assert.equal(typingPauseMs(long, Number.POSITIVE_INFINITY, 3), 2600, "no deadline: the full typing time");
  assert.equal(typingPauseMs(long, 10_000, 2), 2600, "plenty of time");
  assert.equal(typingPauseMs(long, 4_000, 2), 1_000, "each bubble left keeps 1.5 s for its send");
  assert.equal(typingPauseMs(long, 2_000, 2), 0);
  assert.equal(typingPauseMs(long, -5_000, 1), 0);
});
