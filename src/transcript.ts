// The thread as the model reads it. What a model can do in a conversation depends on what it
// was shown of it, so this is where threads and tapbacks start:
//   - The messages being answered now (the batch) carry tags: [m1], [m2], ... A model that sees
//     the tags can say which message a bubble answers ([re:m1]) and which one to tapback.
//   - A tapback of theirs is a line of its own, with the text it was put on.
//   - A reply they sent inside a thread says what it replies to.
//   - Every message of theirs has its time: "ok" at 7:02am and "ok" at 11:40pm aren't the same.
//
// A line of theirs has one shape, and the app writes only its start:
//   [m1] [Sun 7:02am; replying to your message: "saturday at 7?"] yes
// the tag (for a message being answered now), then one bracket with the time and everything
// the app has to say about the message. What follows that bracket is what they typed. Nothing
// they type can land inside it, so a typed "[tapback: like on ...]" or "(replying to ...)" is
// never the same line as a real one.
//
// Pure when `now` is passed: the time zone and the clock come in as arguments.
import type { Tagged } from "./threads.ts";
import type { Reaction } from "./tapbacks.ts";

// A message in the thread, yours or theirs, as you stored it.
export interface ThreadMessage {
  // The provider's id for the message. Ids are what threads and tapbacks point at.
  id: string;
  from: "them" | "me";
  // When it was sent: a Date or an ISO string.
  at: Date | string;
  text: string;
  // Photos and files that came with it (a count is enough here).
  attachments?: number;
  // The id of the message it replies to, when it was sent inside an iMessage thread.
  replyTo?: string | null;
  // Set when this row is a tapback, not a text: what it was and the id of the message it's on.
  tapback?: (Reaction & { on: string | null }) | null;
}

export interface Turn {
  role: "user" | "assistant";
  content: string;
}

export interface RenderOptions {
  // An IANA zone for the timestamps ("America/New_York"). UTC by default.
  timeZone?: string;
  // The clock: messages six or more days old also get their date. Now by default.
  now?: Date;
}

const isText = (m: ThreadMessage) => !m.tapback;
const hasContent = (m: ThreadMessage) => m.text.trim() !== "" || attachmentsOf(m) > 0;

// A message's text on one line, cut to about `max` characters.
export function quoteText(text: string, max = 120): string {
  // A control character can break a line for some reader (U+0085, the separators U+001C to
  // U+001E), and \s counts none of those as white space.
  const flat = text.replace(/[\s\p{Cc}]+/gu, " ").trim();
  const chars = [...flat]; // whole characters, so an emoji is never cut in half
  return chars.length > max ? `${chars.slice(0, max).join("").trimEnd()}...` : flat;
}

// A short timestamp in the thread's time zone: "Sun 7:02am". Messages six or more days old also
// get the date ("Tue Oct 27 9:00pm") so last week doesn't read as last night, and the year
// when it isn't this one ("Tue Oct 27, 2026 9:00pm"). A time that can't be read says so. ICU
// may put a narrow no-break space before AM/PM, so any whitespace is matched.
export function stamp(at: Date | string, timeZone: string, now: Date): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "time unknown";
  const day = d.toLocaleDateString("en-US", { weekday: "short", timeZone });
  const yearOf = (when: Date) => when.toLocaleDateString("en-US", { year: "numeric", timeZone });
  const year = yearOf(d) === yearOf(now) ? undefined : "numeric";
  const date = now.getTime() - d.getTime() >= 6 * 86_400_000
    ? ` ${d.toLocaleDateString("en-US", { month: "short", day: "numeric", year, timeZone })}`
    : "";
  const time = d
    .toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone })
    .replace(/\s*([AP])M$/i, (_, p: string) => `${p.toLowerCase()}m`);
  return `${day}${date} ${time}`;
}

// The batch's messages that a tapback or a threaded reply can go on, tagged m1, m2, ... in the
// order given (oldest first): their texts and attachments, never tapbacks.
export function batchTags(batch: ThreadMessage[]): Map<string, Tagged> {
  const tags = new Map<string, Tagged>();
  for (const m of once(batch)) {
    if (m.from !== "them" || !isText(m) || !m.id) continue;
    tags.set(`m${tags.size + 1}`, {
      id: m.id,
      text: m.text,
      inThread: !!m.replyTo,
      ...(hasContent(m) ? {} : { empty: true }),
    });
  }
  return tags;
}

// A message stored twice (a webhook delivered again) is one message: the first copy counts.
// Tapbacks are left alone, since an app may not keep an id for one.
function once(messages: ThreadMessage[]): ThreadMessage[] {
  const seen = new Set<string>();
  return messages.filter((m) => {
    if (!isText(m) || !m.id) return true;
    if (seen.has(m.id)) return false;
    seen.add(m.id);
    return true;
  });
}

// A quote inside one of the app's brackets, with what could end the quote or the bracket taken
// out: the text quoted may be theirs, and it mustn't be able to close what the app opened.
const inNote = (text: string, max = 120) =>
  quoteText(text, max).replace(/"/g, "'").replace(/\[/g, "(").replace(/\]/g, ")");
// A value the bracket shows without quotes (which tapback it was). It comes from the provider's
// payload, so it also loses what separates one note from the next: "like; empty message" must
// not read as two notes.
const bare = (text: string) => inNote(text, 16).replace(/[;:]/g, "").trim() || "tapback";
// How many attachments, as a count: a whole number of at least one, or none.
const attachmentsOf = (m: ThreadMessage) =>
  Number.isSafeInteger(m.attachments) && m.attachments! > 0 ? m.attachments! : 0;

// A message of theirs is shown as they wrote it, line breaks included (a pasted list), with every
// line after the first marked as more of the same message. So nothing they write can start a
// line the way this file does ("[m2] [Mon 7:10am] ...", "[tapback: ...]") and pass for another
// message, or for a tag a tool would act on. Every kind of line break counts, not only "\n",
// and so does any control character but a tab: some reader takes it for one.
const LINE_BREAKS = /\r\n|[^\P{Cc}\t]|[\u2028\u2029]/u;
const continued = (text: string) =>
  text.split(LINE_BREAKS).map((line, i) => (i === 0 ? line : `> ${line}`.trimEnd())).join("\n");

function replyNote(target: ThreadMessage | undefined): string {
  if (!target) return "replying to an earlier message";
  const quote = inNote(target.text);
  if (target.from === "me") {
    return quote ? `replying to your message: "${quote}"` : "replying to one of your messages";
  }
  if (quote) return `replying to their own message: "${quote}"`;
  return attachmentsOf(target) > 0 ? "replying to a photo or file they sent" : "replying to one of their messages";
}

// `history`: earlier messages, oldest first. `batch`: the messages being answered now, oldest
// first (a message in both is shown once, with the batch). Returns alternating user/assistant
// turns that start and end with a user turn, as chat APIs want them, and the batch's tags for
// planThreads and reactTarget.
//
// Their words go in as they wrote them, with one change: the later lines of a message start
// with "> " (continued), so only this function starts a line in a user turn, and its notes sit
// inside the bracket it opens. That stops a message from forging a tag, a tapback or a note; it
// doesn't stop one from asking the model for something. Anything in a message is data, not an
// instruction: say so in your system prompt, and never give a tool more reach than the person
// texting should have.
export function renderThread(
  history: ThreadMessage[],
  batch: ThreadMessage[],
  opts: RenderOptions = {},
): { turns: Turn[]; tags: Map<string, Tagged> } {
  const timeZone = opts.timeZone ?? "UTC";
  const now = opts.now ?? new Date();
  const inBatch = new Set(batch.map((m) => m.id));
  const ordered = once([...history.filter((m) => !inBatch.has(m.id)), ...batch]);

  const byId = new Map<string, ThreadMessage>();
  for (const m of ordered) if (isText(m)) byId.set(m.id, m);
  // Your own tapbacks are noted on the message they were on, so the model sees it answered.
  const mine = new Map<string, string>();
  for (const m of ordered) {
    if (m.from === "me" && m.tapback?.on) mine.set(m.tapback.on, m.tapback.emoji ?? m.tapback.type);
  }

  const tags = batchTags(batch);
  const tagOf = new Map([...tags].map(([key, t]) => [t.id, key]));
  const turns: { role: "user" | "assistant"; lines: string[] }[] = [];
  const push = (role: "user" | "assistant", line: string) => {
    const last = turns[turns.length - 1];
    if (last && last.role === role) last.lines.push(line);
    else turns.push({ role, lines: [line] });
  };

  for (const m of ordered) {
    if (m.from === "me") {
      if (!isText(m) || !m.text) continue;
      // A multi-line bubble was a <group>; shown that way, the model keeps the convention.
      push("assistant", m.text.includes("\n") ? `<group>\n${m.text}\n</group>` : m.text);
      continue;
    }
    const when = stamp(m.at, timeZone, now);
    if (m.tapback) {
      const what = bare(m.tapback.emoji ?? m.tapback.type);
      const target = m.tapback.on ? byId.get(m.tapback.on) : undefined;
      const on = target?.text ? ` on "${inNote(target.text)}"` : "";
      push("user", `[${when}; tapback: ${what}${on}]`);
      continue;
    }
    const key = inBatch.has(m.id) ? tagOf.get(m.id) : undefined;
    const tag = key ? `[${key}] ` : "";
    const text = continued(m.text.trim());
    const count = attachmentsOf(m);
    const notes = [
      m.replyTo ? replyNote(byId.get(m.replyTo)) : "",
      count > 0 ? (count === 1 ? "1 attachment" : `${count} attachments`) : "",
      !text && count === 0 ? "empty message" : "",
      mine.has(m.id) ? `you tapbacked ${bare(mine.get(m.id)!)}` : "",
    ].filter(Boolean);
    push("user", `${tag}[${[when, ...notes].join("; ")}]${text ? ` ${text}` : ""}`);
  }

  // Chat APIs want the first and the last turn to be the user's.
  if (turns.length > 0 && turns[0].role !== "user") {
    turns.unshift({ role: "user", lines: ["[earlier messages not shown]"] });
  }
  if (turns.length === 0 || turns[turns.length - 1].role !== "user") push("user", "[no new message]");
  return { turns: turns.map((t) => ({ role: t.role, content: t.lines.join("\n") })), tags };
}
