// Turn a model's reply into iMessage bubbles. Each line is a bubble, and a block wrapped in
// <group>...</group> stays in one bubble (lists and plans). Consecutive list lines stay together
// even without the wrapper. iMessage shows plain text, so markdown is stripped as a safety net,
// and "<silent/>" or a placeholder like "(no reply)" means send nothing.
// A bubble that answers an earlier message starts with a reply marker like [re:m2]. It comes
// off the text here and is kept as the bubble's `re`; threads.ts decides what it threads to.
// Stray tags come out too (stripTags), links when asked (stripLinks), and a one-line bubble
// loses its final full stop (dropFinalStop): people don't end a text with one.
//
// Apart from that full stop, what comes out here is what reads as markup, or as a marker
// copied from the thread. That is a judgement, and it can be wrong: "__init__ runs first" loses
// its underscores, like any other bold. Where a pattern is as likely a sentence as markup
// ("keep it <z2 for the first half", "if a<b>c", "2**10 is 1024", "# of people coming?",
// "Nothing to add", "[Mon 11/30] easy 5k", "Sam: short for Samantha") the words stay: a stray
// label in a text costs less than an instruction with its condition missing.
//
// No dependencies, and nothing here reads a clock, a file or the network.

export const MAX_BUBBLES = 6;
// The most of a reply that is read, in UTF-16 units. A text is a few hundred characters; a
// reply past this is a model stuck in a loop, and what is past the last whole line before it is
// dropped. It also bounds the work: every pattern below runs over at most this much.
export const MAX_REPLY_CHARS = 20_000;
// A placeholder for "send nothing". In brackets it's a note to the app, whatever it says
// ("(no reply)", "[silent]", "(nothing to add)"). Without them only "no reply", "no message
// needed" and the like count, which say nothing to the reader either way; "Nothing to add",
// "Empty" or "Silent" on its own can be the answer to what they asked, and is sent.
// The bare ones count only when they are all there is: as one line among others, "no response"
// is news ("checked with the venue", "no response", "will try again tomorrow").
const NO_REPLY = "no (?:reply|response|message|text)(?: (?:needed|sent))?";
const NOTE = new RegExp(
  `^[(\\[](?:silent|${NO_REPLY}|nothing to (?:send|say|add)|empty(?: message)?)[.!]*[)\\]][.!]*$`,
  "i",
);
const BARE_NOTE = new RegExp(`^${NO_REPLY}[.!]*$`, "i");
// Notes from the thread the model may copy back (transcript.ts writes them): a tapback, and the
// notes that stand in for messages that aren't shown. (A tapback line copied with its time is
// already gone by then: the time's bracket comes off with everything in it.)
const MARKER = /^\[(?:tapback|earlier messages|no new message)[^\]]*\]$/i;
// Labels the model sometimes copies from the thread, and the reply marker, in any order at the
// start of a line: [m1], [re:m1], a speaker's name in brackets ([assistant], or one of `names`),
// and the stamp exactly as transcript.ts writes it ([Sun 7:02am], [Tue Oct 27 9:00pm], with
// whatever notes follow a semicolon inside the same bracket). A
// bracket that only starts with a weekday ("[Mon 11/30] easy 5k", "[Sat long run] 18k") is a
// label the model wrote for a day, and stays.
// A speaker's name without brackets ("assistant: ...") comes off only as it is spelled in
// `names`, capitals included: "sam:" is a label when you passed "sam", and "Sam: short for
// Samantha" is a sentence.
const DEFAULT_NAMES = ["assistant", "Assistant"];
const STAMP = "(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?: [a-z]{3} \\d{1,2}(?:, \\d{4})?)? \\d{1,2}:\\d{2}\\s?[ap]m";
// What a reply marker names: a tag, with or without brackets of its own ("[re:[m1]]"), or a few
// words the model wrote in its place ("[re:your question]": threads.ts sends that unthreaded).
const RE_TAG = "\\s*\\[?([^\\[\\]\\n]{0,40}?)\\]?\\s*";
interface Labels {
  mark: RegExp;
  name: RegExp;
}
const labelCache = new Map<string, Labels>();
function labels(names: readonly string[]): Labels {
  const key = names.join("\n");
  let found = labelCache.get(key);
  if (!found) {
    const alt = names.map((n) => n.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).filter(Boolean).join("|") ||
      "assistant";
    found = {
      mark: new RegExp(`^\\s*\\[(?:m\\d+|re:${RE_TAG}|${alt}|${STAMP}(?:;[^\\]\\n]*)?)\\]\\s*`, "i"),
      name: new RegExp(`^\\s*(?:${alt})\\s*:\\s*`),
    };
    labelCache.set(key, found);
  }
  return found;
}
const REPLY = new RegExp(`\\[re:${RE_TAG}\\]`, "i");
// Past the start of a line only what can't be anything but a marker comes out ("[re:m1]",
// "[re:2]", "[re:]"): "the subject was [Re: invoice]" is a sentence.
const REPLY_ANYWHERE = /(?<!\s)\s*\[re:\s*\[?(?:m?\d+)?\]?\s*\]/gi;
// A separator the model may put between a reply marker and the words: "[re:m1]: yes",
// "[re:m1] — yes", "[re:m1] -> yes". A hyphen and a space can also start a list line
// ("[re:m1] - mon: easy"), so for that one the lines around it decide (pushLines). A sign that
// belongs to the words stays: "> 5k is too far", "~ 20 min", ":)" and ": )".
const SEPARATOR = /^(?![:;]\s*[)(])(?:[:;,|→–—]|-{2,}|->|=>)+(?:\s+|$)/;
const DASH = /^-\s+/;
const LIST = /^(?:- |\d+[.)] )/;

export interface Bubble {
  text: string;
  // The tag in the bubble's leading [re:...] marker, lowercased ("m2"), or null. It may not
  // name a real message; threads.ts sends those unthreaded.
  re: string | null;
}

export interface SplitOptions {
  // The most bubbles one reply becomes. Six by default; fewer where you want fewer, folded the
  // way capBubbles does.
  max?: number;
  // "strip" takes links out. A link a model writes from memory may not exist, and iMessage
  // previews a link inside a text: strip them unless the model was handed the address (a tool
  // result, a search). "keep", the default, leaves them as written.
  links?: "keep" | "strip";
  // "keep" leaves a one-line bubble's final full stop where it is.
  finalStop?: "drop" | "keep";
  // Labels to take off the start of a line beside the defaults: your agent's name, if your
  // prompt's examples are written "[sam] ..." or "sam: ...".
  names?: readonly string[];
  // How many links and tags came out. Counts only: what one said is message text, and message
  // text doesn't belong in a log.
  onRemoved?: (removed: { links: number; tags: number }) => void;
}

export function splitBubbles(raw: string, options: SplitOptions = {}): Bubble[] {
  const asked = options.max ?? MAX_BUBBLES;
  const max = Number.isNaN(asked) ? MAX_BUBBLES : asked;
  const normal = bounded(raw.replace(LINE_BREAK, "\n").replace(CONTROL, ""));
  // Markdown around a link comes off first, so the link inside it is seen: "**https://example.com**".
  const plain = options.links === "strip" ? normal.split("\n").map(unmark).join("\n") : normal;
  const unlinked = options.links === "strip" ? stripLinks(plain) : { text: normal, removed: 0 };
  const untagged = stripTags(unlinked.text);
  if (unlinked.removed > 0 || untagged.removed > 0) {
    options.onRemoved?.({ links: unlinked.removed, tags: untagged.removed });
  }
  const text = untagged.text.replace(/<\/?silent\s*\/?>/gi, "").trim();
  if (!text) return [];
  const lead = labels([...DEFAULT_NAMES, ...(options.names ?? [])]);
  const parse = (line: string) => parseLine(line, lead);
  const keepStop = options.finalStop === "keep";

  const bubbles: Bubble[] = [];
  // A marker on a line of its own (say, just before a <group>) goes with the next bubble.
  let carried: string | null = null;
  const push = (lines: Line[]) => {
    const joined = lines.map((l) => l.text).filter(Boolean).join("\n");
    const body = joined.includes("\n") || keepStop ? joined : dropFinalStop(joined);
    const re = lines.find((l) => l.re !== null)?.re ?? null;
    if (!body) {
      if (re !== null) carried = re;
      return;
    }
    bubbles.push({ text: body, re: re ?? carried });
    carried = null;
  };

  // Each <group> up to the first </group> after it. One that is never closed is no group, and
  // neither is anything after it: its lines are bubbles like any others.
  const open = new RegExp(GROUP_OPEN, "gi");
  const close = /<\/group\s*>/gi;
  let last = 0;
  for (let m = open.exec(text); m !== null; m = open.exec(text)) {
    close.lastIndex = open.lastIndex;
    const end = close.exec(text);
    if (!end) break;
    pushLines(text.slice(last, m.index), push, parse);
    push(text.slice(open.lastIndex, end.index).split("\n").map(parse));
    last = open.lastIndex = close.lastIndex;
  }
  pushLines(text.slice(last), push, parse);

  const said = bubbles.filter((b) => !NOTE.test(b.text) && !MARKER.test(b.text));
  const kept = said.every((b) => BARE_NOTE.test(b.text)) ? [] : said;
  // Past the ceiling the rest goes into the last bubble, line under line. Below six, bubbles are
  // folded with more care (capBubbles), since one of three bubbles is a third of the reply.
  const ceiling = Math.max(max, MAX_BUBBLES);
  let capped = kept;
  if (kept.length > ceiling) {
    const rest = kept.slice(ceiling - 1);
    capped = [...kept.slice(0, ceiling - 1), { text: rest.map((b) => b.text).join("\n"), re: rest[0].re }];
  }
  return max < MAX_BUBBLES ? capBubbles(capped, max) : capped;
}

// Folds bubbles until there are at most `max`. Two one-line bubbles become one sentence after
// another ("For tomorrow I'd swap the 800s for 40 easy. Sound good?"), never a multi-line
// bubble: a multi-line bubble reads as a plan, and a question hidden inside one would leave
// another question as the one a tapback answers (tapbacks.ts, answerableBubbles). A statement
// goes with what follows it, the last such pair first, keeping answers to different messages
// apart when it can. Plans and lists stay whole: when only they are left to fold, a line that
// isn't a question joins the plan next to it, and only then do the last bubbles go together.
export function capBubbles(bubbles: Bubble[], max: number): Bubble[] {
  const out = bubbles.map((b) => ({ ...b }));
  const cap = Number.isNaN(max) ? MAX_BUBBLES : Math.max(1, max);
  const single = (b: Bubble) => !b.text.includes("\n");
  const statement = (b: Bubble) => single(b) && !isQuestion(b.text);
  const sentence = (a: string, b: string) => (ENDS_A_SENTENCE.test(a) ? `${a} ${b}` : `${a}. ${b}`);
  const fold = (i: number, join: (a: string, b: string) => string) =>
    out.splice(i, 2, { text: join(out[i].text, out[i + 1].text), re: out[i].re ?? out[i + 1].re });
  while (out.length > cap) {
    const pairs = [...out.keys()].slice(0, -1);
    const last = (ok: (i: number) => boolean) => pairs.filter(ok).at(-1);
    const lines = (i: number) => single(out[i]) && single(out[i + 1]);
    const i = last((i) => lines(i) && statement(out[i]) && out[i].re === out[i + 1].re) ??
      last((i) => lines(i) && statement(out[i])) ??
      last(lines);
    if (i !== undefined) {
      fold(i, sentence);
      continue;
    }
    const lead = last((i) => statement(out[i]) || statement(out[i + 1]));
    if (lead !== undefined) {
      fold(lead, (a, b) => `${a}\n${b}`);
      continue;
    }
    const rest = out.splice(cap - 1);
    out.push({ text: rest.map((b) => b.text).join("\n"), re: rest[0].re });
  }
  return out;
}

// A question, in whatever script it was asked: "?", the full-width "？" of Chinese and Japanese,
// and the Arabic "؟".
export const isQuestion = (text: string): boolean => /[?？؟]/.test(text);
const ENDS_A_SENTENCE = /[.!?:;,…。！？，、；：؟،؛]$/;

// Every kind of line break is one: a bare carriage return, a form feed, U+0085, U+2028 and
// U+2029 would otherwise sit inside a bubble. Any other control character but a tab is never
// part of a text, and comes out.
const LINE_BREAK = /\r\n?|[\v\f\u0085\u2028\u2029]/g;
const CONTROL = /[^\P{Cc}\t\n]/gu;

function bounded(text: string): string {
  if (text.length <= MAX_REPLY_CHARS) return text;
  const line = text.lastIndexOf("\n", MAX_REPLY_CHARS);
  if (line > 0) return text.slice(0, line);
  // One line longer than the bound: cut it there, and never through the middle of an emoji.
  const half = /[\uD800-\uDBFF]/.test(text[MAX_REPLY_CHARS - 1]);
  return text.slice(0, MAX_REPLY_CHARS - (half ? 1 : 0));
}

// Just the texts, markers removed.
export function toBubbles(raw: string, options: SplitOptions = {}): string[] {
  return splitBubbles(raw, options).map((b) => b.text);
}

// Taking links out (splitBubbles with links: "strip"). A model that was never given an address
// wrote the link from memory: it may not exist, and iMessage previews a link inside a text. A
// markdown link keeps its words; a web address, a www. host, a bare domain with a common ending
// (a shortener's too: youtu.be), an email address with any mailto:, and the <...> around a link
// all go, and the line is tidied where one went. Shorthand with dots, colons and slashes in it
// ("5k", "6:30", "e.g.", "km/h", "4:30/km", "w/ hills", "21.1", even a typo like "10k.net") ends
// in nothing like a domain, so it stays as written. A host that goes on past a known ending
// ("example.app.xyz") is left whole rather than cut in two. What it can't tell from a link is a
// name spelled like one: "socket.io", "ASP.NET" and "Crypto.com Arena" go too.
const TLDS = "com|org|net|gov|edu|io|co|ly|app|uk|us|ca|au|nz|ie|eu|de|fr|nl|info|be|link|gl|me|tv";
// An address's characters, with one level of balanced brackets ("wiki/Running_(sport)"), and
// its last one: never the punctuation of the sentence around it.
const PART = `(?:[^\\s<>"()]|\\([^\\s<>"()]*\\))`;
const END = `(?:[^\\s<>"'.,;:!?()\\]]|\\([^\\s<>"()]*\\))`;
const MD_LINK = /\[([^\]\n]{1,500})\]\(\s*((?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"\n]*")?\s*\)/g;
const LINK_TARGET = new RegExp(`^<?(?:https?:\\/\\/|www\\.|mailto:)|\\.(?:${TLDS})(?:[\\/?#:>]|$)`, "i");
const WEB = new RegExp(`<?\\b(?:https?:\\/\\/|www\\.)${PART}*${END}>?`, "gi");
// A host's label is 63 characters at most and an address's name 64 (RFC 1035, RFC 5321). The
// limits also keep a long run of letters with no dot in it from being read over and over.
const LABEL = "[a-z0-9-]{1,63}";
const DOMAIN = new RegExp(
  `(?<![\\w@.+/-])(?:mailto:)?(?:[\\w.+-]{1,64}@)?(?!\\d+(?:k|km|mi|m)\\.)(?=[a-z0-9-]{0,62}[a-z])${LABEL}\\.(?:${LABEL}\\.)*(?:${TLDS})(?![\\w-]|\\.[a-z0-9])(?:[\\/?#](?:${PART}*${END})?)?`,
  "gi",
);
// A space left in front of punctuation where something came out ("the study , then") goes; one
// in front of an emoticon stays ("nice :)").
const BEFORE_PUNCTUATION = /[ \t]+(?![:;]-?[)(DPp])([,.;:!?)])/g;
// Where a link was while its line is tidied; never sent.
const GAP = "\u0000";
// The last clause of a line when it ends in a colon, or (LEAD_TO_GAP) when it points at a link
// that's gone ("here's the study: <link>."). A plan line ("- tue: ...") is never taken for one.
const LEAD_IN = /(^|[.!?]\s+)[^.!?\0]*:\s*$/;
const LEAD_TO_GAP = /(^|[.!?]\s+)[^.!?\0]*:\s*\0[\s\0]*[.!?]?\s*$/;
const leadIn = (line: string, pattern: RegExp) => (LIST.test(line.trimStart()) ? line : line.replace(pattern, "$1"));

export function stripLinks(text: string): { text: string; removed: number } {
  let removed = 0;
  const drop = () => {
    removed++;
    return GAP;
  };
  const before = text.split("\n");
  const lines = before.map((line) => {
    const out = line
      .replace(MD_LINK, (all, words: string, target: string) => {
        if (!LINK_TARGET.test(target)) return all;
        removed++;
        return words;
      })
      .replace(WEB, drop)
      .replace(DOMAIN, drop);
    return out === line ? line : tidy(out);
  });
  // A line that only led in to a link the strip emptied ("good one on treadmill runs:") goes
  // too: its last clause, or the whole line.
  let lead = -1; // the last line so far with anything left on it
  lines.forEach((line, i) => {
    if (line === "" && before[i].trim() !== "" && lead >= 0 && /:\s*$/.test(lines[lead])) {
      lines[lead] = tidy(leadIn(lines[lead], LEAD_IN));
      while (lead >= 0 && lines[lead].trim() === "") lead--;
    }
    if (line.trim() !== "") lead = i;
  });
  return { text: lines.join("\n"), removed };
}

// What's left of a line a link came out of: no clause that only pointed at it ("here's the
// study: <link>."), no empty brackets or quotes, doubled spaces, space before punctuation or a
// colon or dash left hanging at the end, and nothing at all if no word is left beside a label
// like [re:m1] (which would otherwise carry to the next bubble).
function tidy(line: string): string {
  const out = leadIn(line.replace(/\s{2,}/g, " "), LEAD_TO_GAP)
    .replace(/\0/g, "")
    .replace(/\(\s*\)|\[\s*\]|<\s*>|"\s*"|“\s*”/g, "")
    .replace(/\s{2,}/g, " ")
    .replace(BEFORE_PUNCTUATION, "$1")
    .replace(/:(?=[,.;!?])/g, "")
    .replace(/\(\s/g, "(");
  let end = out.length;
  while (end > 0 && /[\s:,;(–—-]/.test(out[end - 1])) end--;
  const left = out.slice(0, end).trim();
  return /[\p{L}\p{N}]/u.test(left.replace(/\[[^\]\n]{0,200}\]/g, "")) ? left : "";
}

// A tag the model copied or made up ("<b>", '<source id="x"/>') is never texted; <group> and
// <silent/> are the reply's own markup and stay for splitBubbles. But people write "<" and ">"
// for under and over ("keep it <z2 for the first half, >z3 only on the hills", "if it's <mild>
// carry on"), and taking "<z2 ... >" for a tag would text the opposite instruction. So only what
// reads as markup goes: a closing tag, a self-closing one, one with name=value attributes, a
// tag whose closing tag is somewhere in the reply, and the formatting tags that are often
// written without one (BARE_TAGS). A one-letter one of those right after a letter or a digit
// stays: "a<b>c" is a comparison, where "<b>40 min" and "goes <b>above" are a tag that lost its
// end. "<" and a word with anything else before the next ">" is left as written, and so are
// "<3" and "< 5k pace".
const ATTRS = `(?:\\s+[a-z_:][\\w:.-]*\\s*=\\s*(?:"[^"\\n]*"|'[^'\\n]*'|[^\\s"'<>=]+))`;
const TAG = new RegExp(`<(\\/?)((?!(?:group|silent)\\b)[a-z][a-z0-9-]*)(${ATTRS}*)\\s*(\\/?)>`, "gi");
const CLOSING = /<\/([a-z][a-z0-9-]*)\s*>/gi;
// The ones that start a new line in HTML. Where one comes out a line break goes in, so
// "today<br>thursday" is two bubbles and never "todaythursday".
const BLOCK_TAGS = new Set(["br", "p", "li", "ul", "ol", "div", "h1", "h2", "h3", "h4", "h5", "h6"]);
const BARE_TAGS = new Set([...BLOCK_TAGS, "b", "i", "u", "em", "span"]);
// The reply's own <group>, which may carry attributes the model made up (<group id="1">).
const GROUP_OPEN = `<group${ATTRS}*\\s*>`;
const GROUP_TAG = new RegExp(`${GROUP_OPEN}|<\\/group\\s*>|<group\\s*\\/>`, "gi");

export function stripTags(text: string): { text: string; removed: number } {
  let removed = 0;
  const closed = new Set([...text.matchAll(CLOSING)].map((m) => m[1].toLowerCase()));
  const lines = text.split("\n").map((line) => {
    const out = line.replace(
      TAG,
      (all, closing: string, name: string, attrs: string, selfClosing: string, at: number) => {
        const tag = name.toLowerCase();
        if (!closing && !selfClosing && !attrs && !closed.has(tag)) {
          if (!BARE_TAGS.has(tag)) return all;
          if (tag.length === 1 && at > 0 && /[\p{L}\p{N}]/u.test(line[at - 1])) return all;
        }
        removed++;
        return BLOCK_TAGS.has(tag) ? "\n" : "";
      },
    );
    if (out === line) return line;
    // Tidied a line at a time: a break that came from a tag is a break, and blank lines go.
    return out.split("\n")
      .map((part) => part.replace(/[ \t]{2,}/g, " ").replace(BEFORE_PUNCTUATION, "$1").trim())
      .filter((part, _i, all) => part || all.length === 1)
      .join("\n");
  });
  return { text: lines.join("\n"), removed };
}

// "Done. Easy it is", never "Done. Easy it is.": a one-line bubble ends without a full stop,
// the way people text. One between sentences stays, and so do an ellipsis and the dot of an
// abbreviation it can recognise: one written with dots inside it ("7 a.m.", "e.g.", "Ph.D.")
// or on the short list below ("etc.", "vs."). Others lose it ("5 ft." becomes "5 ft").
const KEEPS_STOP = /^(?:.*[^\p{L}.])?(?:\p{L}{1,3}\.){2,}$|\b(?:etc|vs|approx|incl|st|dr|mr|mrs|ms|jr|sr|mt)\.$/iu;
export function dropFinalStop(text: string): string {
  if (text.length < 2 || !text.endsWith(".") || text.endsWith("..")) return text;
  // Only the last word decides, and an abbreviation is short.
  const word = text.slice(text.lastIndexOf(" ") + 1).slice(-24);
  return KEEPS_STOP.test(word) ? text : text.slice(0, -1).trimEnd();
}

function pushLines(chunk: string, push: (lines: Line[]) => void, parse: (line: string) => Line) {
  const lines = chunk.split("\n").map(parse);
  // "- " right after a reply marker is a list line's bullet only next to another list line of
  // the same answer; on its own it's a separator ("[re:m1] - friday works").
  const listed = (l: Line | undefined, re: string | null) =>
    l !== undefined && LIST.test(l.text) && (l.re === null || l.re === re);
  lines.forEach((line, i) => {
    if (!line.dashed) return;
    const before = lines.slice(0, i).findLast((l) => l.text);
    const after = lines.slice(i + 1).find((l) => l.text);
    if (!listed(before, line.re) && !listed(after, line.re)) line.text = line.text.replace(DASH, "");
  });

  let list: Line[] = [];
  const flush = () => {
    if (list.length) push(list);
    list = [];
  };
  for (const line of lines) {
    if (!line.text) {
      if (line.re !== null) {
        flush();
        push([line]);
      }
      continue;
    }
    if (LIST.test(line.text)) {
      // A list line marked as the answer to another message starts a bubble of its own:
      // "[re:m1] 1. yes" and "[re:m2] 2. no" are two answers, not one list.
      if (list.length && line.re !== null && line.re !== list[0].re) flush();
      list.push(line);
    } else {
      flush();
      push([line]);
    }
  }
  flush();
}

interface Line {
  text: string;
  re: string | null;
  // It started with a reply marker and then "- ": a separator or a list bullet (pushLines).
  dashed?: boolean;
}

// Takes the leading labels (and the reply marker among them, with any separator after it) off
// a line, then cleans it.
function parseLine(line: string, known: Labels): Line {
  let rest = line.replace(GROUP_TAG, "");
  let re: string | null = null;
  const lead = leadOf(rest, known);
  if (lead) {
    re = REPLY.exec(lead)?.[1].toLowerCase() ?? null;
    rest = rest.slice(lead.length);
    if (re !== null) rest = rest.replace(SEPARATOR, "");
  }
  return { text: clean(rest), re, dashed: re !== null && DASH.test(rest) };
}

// The labels and markers a line starts with, as written, or "".
function leadOf(line: string, known: Labels): string {
  let lead = "";
  for (;;) {
    const m = known.mark.exec(line.slice(lead.length)) ?? known.name.exec(line.slice(lead.length));
    // The app writes its tags in lower case. "[M25] is closed tonight" is a road.
    if (!m || /^\s*\[M\d/.test(m[0])) return lead;
    lead += m[0];
  }
}

// One line as it would be sent: labels, markers and markdown off.
export function cleanLine(line: string, names: readonly string[] = []): string {
  return parseLine(line, labels([...DEFAULT_NAMES, ...names])).text;
}

// Emphasis comes off where markdown would show it as emphasis: the opening mark at the start of
// the line or after a space, a bracket or a quote, the closing one before the same or before
// punctuation that ends there. So "**easy** today" and "(*really*)" lose their marks, and
// "2**10 is 1024", "x**2 + y**2", "snake__case__name" and "__init__.py" keep theirs: inside a
// word or a number the marks are part of what was written. Code marks come off unless they
// follow a letter or a digit ("5`2" is a height someone typed).
const OPENS = `(^|[\\s(\\[{"'“‘–—])`;
const CLOSES = `(?=$|[\\s)\\]}"'”’]|[.,!?:;…–—](?![\\p{L}\\p{N}_]))`;
const INSIDE = "(\\S(?:.{0,300}?\\S)?)";
const emphasis = (mark: string) => new RegExp(`${OPENS}${mark}${INSIDE}${mark}${CLOSES}`, "gu");
const BOLD = emphasis("\\*\\*");
const UNDERLINED = emphasis("__");
const ITALIC = emphasis("\\*");
const CODE = /(?<![\p{L}\p{N}`])(`+)([^`\n]+)\1/gu;
const unmark = (line: string) =>
  line.replace(BOLD, "$1$2").replace(UNDERLINED, "$1$2").replace(ITALIC, "$1$2").replace(CODE, "$2");
// The line that opens or closes a fenced block: "```" or "```js".
const FENCE = /^\s*`{3,}[\w+#.-]{0,20}\s*$/;
// A heading's marks. One "#" before a lower-case word stays: "# of people coming?" is a count.
const HEADING = /^(?:#{2,6}\s+|#\s+(?!\p{Ll}))/u;
// Something a person would see: not white space, a zero-width or other format character, a
// variation selector or a blank filler on its own.
const VISIBLE = /[^\s\p{Cf}\p{Cc}\uFE00-\uFE0F\u115F\u1160\u2800\u3164\uFFA0]/u;

function clean(line: string): string {
  if (FENCE.test(line)) return "";
  const out = unmark(
    line
      .replace(REPLY_ANYWHERE, "") // a marker anywhere but the start is never sent
      .replace(HEADING, ""),
  )
    .replace(/^\s*[*•]\s+/, "- ")
    .trim();
  return VISIBLE.test(out) ? out : "";
}

// Rough human typing time for the pause before each bubble after the first.
export function typingDelayMs(bubble: string): number {
  return Math.min(2600, Math.max(700, 350 + bubble.length * 28));
}

// The pause actually taken: the typing time, shortened when the turn's deadline is near so the
// rest of the answer still goes out in time (a serverless function has a wall clock). Each
// bubble left, this one included, keeps SEND_MS for being sent.
const SEND_MS = 1_500;
export function typingPauseMs(bubble: string, msLeft: number, bubblesLeft: number): number {
  return Math.max(0, Math.min(typingDelayMs(bubble), msLeft - bubblesLeft * SEND_MS));
}
