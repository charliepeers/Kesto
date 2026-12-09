// Tapbacks, both ways: reading theirs as an answer, and letting the model send one.
//
// A tapback is the cheapest reply on iMessage, so people use it for "yes". An agent that asks
// "Friday instead?" and ignores the thumbs-up it gets has ignored the answer. The other way
// round, an agent that answers "thanks!" with three sentences is a worse texter than one that
// leaves a heart on it.
import { isQuestion } from "./bubbles.ts";
import type { Tagged } from "./threads.ts";

export const TAPBACKS = ["love", "like", "dislike", "laugh", "emphasize", "question"] as const;
export type Tapback = (typeof TAPBACKS)[number];

// A tapback as it arrives: one of the six, or (iOS 18 on) any emoji.
export interface Reaction {
  type: string;
  emoji?: string | null;
}

// The same emoji whatever the skin tone, with or without a variation selector (U+FE0E for the
// text style, U+FE0F for the emoji style).
export const normalizeEmoji = (e: string) => e.replace(/[\u{1F3FB}-\u{1F3FF}\u{FE0E}\u{FE0F}]/gu, "").trim();

const emojiSet = (...emoji: string[]) => new Set(emoji.map(normalizeEmoji));
const YES_EMOJI = emojiSet("👍", "❤️", "✅", "👌", "🙌", "💯", "🔥", "✔️");
const NO_EMOJI = emojiSet("👎", "❌");
const STRICT_YES = emojiSet("👍", "✅", "✔️", "❤️");
const STRICT_NO = emojiSet("👎");

// A tapback read as an answer to a question you asked.
//   - Everyday questions ("Friday instead?"): like, love and emphasize, or a 👍 ❤️ ✅ ✔️ 👌 🙌
//     💯 🔥, mean yes; dislike, or 👎 ❌, means no; laugh and question aren't answers.
//   - `strict`, for anything you must be able to stand behind later (consent, a purchase): only
//     like, love, 👍, ✅, ✔️ and ❤️ mean yes, and only dislike and 👎 mean no. An emphasize is
//     "!!", not "I agree".
// One of the six is read by its type, whatever emoji came with it; anything else by its emoji.
// Null means it isn't an answer: let the model read it in context.
export function tapbackAnswer(reaction: Reaction, opts: { strict?: boolean } = {}): "yes" | "no" | null {
  const { type, emoji } = reaction;
  if (emoji && !(TAPBACKS as readonly string[]).includes(type)) {
    const e = normalizeEmoji(emoji);
    if (opts.strict) return STRICT_YES.has(e) ? "yes" : STRICT_NO.has(e) ? "no" : null;
    return YES_EMOJI.has(e) ? "yes" : NO_EMOJI.has(e) ? "no" : null;
  }
  if (type === "like" || type === "love") return "yes";
  if (type === "emphasize") return opts.strict ? null : "yes";
  if (type === "dislike") return "no";
  return null;
}

// A tapback on one of your texts can be an answer. One on their own text isn't: it's them
// marking their own message, and nothing you asked.
export const canAnswer = (target: { from: "me" | "them" } | null | undefined): boolean => target?.from === "me";

export interface SentBubble {
  id: string;
  text: string;
}

// You sent several bubbles and got one thumbs-up. Was it a yes to the thing you proposed? Only
// when it is on a bubble that carries the proposal itself. `score` says how much of the proposal
// a bubble names (count the words of it that appear: `mentions`, below). The ids of the bubbles
// that count, in the order they were sent:
//   - a multi-line bubble that names any of it (the plan or the list, written out), and
//   - the one question that names more of it than any other question: the highest score, if
//     exactly one is highest and above zero.
// Nothing else. A like on a question about something else ("how did you sleep?"), on one that
// names nothing ("sound ok?"), on a statement, or on a list that isn't the proposal (an address
// over two lines) may be a yes to the proposal or just to that bubble, and code can't tell: it
// should decide nothing, and leave the tapback for the model to read in context. Every bubble
// that counts carries the proposal itself, so it counts while the rest of the turn is still
// sending as well as after.
export function answerableBubbles(bubbles: SentBubble[], score: (text: string) => number): string[] {
  const named = bubbles.map((b) => ({ b, n: score(b.text) })).filter((s) => s.n > 0);
  const questions = named.filter((s) => !s.b.text.includes("\n") && isQuestion(s.b.text));
  const best = Math.max(0, ...questions.map((s) => s.n));
  const top = questions.filter((s) => s.n === best);
  const question = top.length === 1 ? top[0].b : null;
  return named.filter((s) => s.b.text.includes("\n") || s.b === question).map((s) => s.b.id);
}

// How many of `words` a text names, as whole words, whatever the case: a `score` for
// answerableBubbles. mentions("saturday at 7?", ["saturday", "7"]) is 2. A word is a run of
// letters and digits, and one with anything else in it ("7:30", "next friday", "half-day") is
// its runs in a row: "7:30" is in "saturday at 7:30?" and not in "7 or 30?". In a script
// written without spaces a whole phrase is one run, so pass a `score` of your own there.
const runs = (text: string) => text.normalize("NFC").toUpperCase().toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
export function mentions(text: string, words: Iterable<string>): number {
  const said = runs(text);
  const within = (word: string[]) =>
    word.length > 0 && said.some((_, at) => word.every((run, i) => said[at + i] === run));
  const asked = new Map([...words].map((w) => [runs(w).join(" "), runs(w)]));
  return [...asked.values()].filter(within).length;
}

// The tapbacks an agent sends by default. A dislike or a question mark from an assistant reads
// as disapproval or a jab, and a laugh can read as laughing at them: those three are theirs to
// send, and the agent's only to read. Pass your own list to reactTool and reactTarget to change it.
export const OWN_TAPBACKS = ["love", "like", "emphasize"] as const satisfies readonly Tapback[];

// A tool that lets the model tapback one of their new messages. The shape is Anthropic's tool
// definition: a name, a description, and a JSON Schema under `input_schema`. For another
// provider, the schema is the part to carry over.
export function reactTool(allowed: readonly Tapback[] = OWN_TAPBACKS) {
  return {
    name: "react",
    description:
      "Add a tapback to one of their new messages (tagged [m1], [m2], ...). Defaults to their latest. Often the whole reply: a like on 'thanks!', a love on good news. Never use it on a tapback.",
    input_schema: {
      type: "object" as const,
      additionalProperties: false,
      required: ["reaction"],
      properties: {
        reaction: { type: "string", enum: [...allowed] },
        message: {
          type: ["string", "null"],
          description: "Tag such as m1. Null or absent means their latest message.",
        },
      },
    },
  };
}
export const REACT_TOOL = reactTool();

// What the model asked for, checked in code before anything is sent: a tool's input is text a
// model wrote, and neither a tag it made up nor a tapback you didn't allow may reach the
// provider. `tags` is the batch's tag map (renderThread). A tag is read with or without its
// brackets ("m1", "[m1]"); one that names no message of the batch is an error that lists the
// tags there are, never a guess at another message.
export function reactTarget(
  input: unknown,
  tags: Map<string, Tagged>,
  allowed: readonly Tapback[] = OWN_TAPBACKS,
): { ok: true; id: string; text: string; reaction: Tapback } | { ok: false; error: string } {
  const { reaction, message } = (input ?? {}) as { reaction?: unknown; message?: unknown };
  if (typeof reaction !== "string" || !(allowed as readonly string[]).includes(reaction)) {
    return { ok: false, error: `Error: reaction must be one of ${allowed.join(", ")}.` };
  }
  if (message !== undefined && message !== null && typeof message !== "string") {
    return { ok: false, error: "Error: message must be a tag such as m1, or null." };
  }
  const known = [...tags.keys()];
  if (known.length === 0) {
    return { ok: false, error: "Error: nothing to react to. Only their new messages can get a tapback." };
  }
  const key = typeof message === "string" ? message.trim().replace(/^\[|\]$/g, "").trim().toLowerCase() : known.at(-1)!;
  const target = tags.get(key);
  if (!target) {
    return { ok: false, error: `Error: no message is tagged ${key || "that"}. The tags are ${known.join(", ")}.` };
  }
  return { ok: true, id: target.id, text: target.text, reaction: reaction as Tapback };
}
