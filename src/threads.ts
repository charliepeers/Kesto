// iMessage threaded replies: which of your bubbles go out as a reply to one of their messages,
// decided in code. Pure, so it's easy to test.
//
// "selective" (the default):
//   - They wrote inside a thread: every bubble of the answer goes into that thread.
//   - A bubble answers an older message of the batch, not the newest (two separate asks in a
//     burst): the model starts it with [re:m1], and that bubble replies to m1.
//   - They texted again while you were writing (newerArrived): the rest of the answer lands
//     below that text and would read as the answer to it, so it replies to what it answers.
//   - Everything else (answers to the newest message, casual chat) is sent normally. A thread
//     on every text reads like a support desk.
// "always": every reply bubble replies to the newest message, or to its [re:mN] message.
// "never": nothing is threaded.
// In every mode a text you start (nobody asked) and a bubble whose marker names no message of
// the batch are never threaded. Tapbacks are never reply targets: only the batch's messages
// carry tags (transcript.ts, batchTags).
import type { Bubble } from "./bubbles.ts";

// The message a bubble replies to in an iMessage thread, and which of its parts (0 = first).
export interface ReplyTo {
  messageId: string;
  partIndex: number;
}

// One of their messages in the batch being answered, as its tag (m1, m2, ...) names it.
export interface Tagged {
  // The provider's id for the message.
  id: string;
  text: string;
  // They sent it as a reply inside an iMessage thread.
  inThread: boolean;
  // It has neither text nor an attachment (a part you can't read), so an answer isn't threaded
  // to it by default.
  empty?: boolean;
}

export type ThreadMode = "selective" | "always" | "never";

export interface ThreadOptions {
  mode?: ThreadMode;
  // A text you start (a reminder, a morning check-in): never threaded.
  proactive?: boolean;
  // A text of theirs (not a tapback) came in after the batch, while you were writing.
  newerArrived?: boolean;
}

export interface Outgoing {
  text: string;
  replyTo: ReplyTo | null;
}

// `tags` is the batch's tag map from batchTags or renderThread, oldest first. Their newest
// message is the newest one with something in it: an empty one is skipped.
export function planThreads(bubbles: Bubble[], tags: Map<string, Tagged>, opts: ThreadOptions = {}): Outgoing[] {
  const mode = opts.mode ?? "selective";
  if (mode === "never" || opts.proactive) return bubbles.map(({ text }) => ({ text, replyTo: null }));
  const keys = [...tags].filter(([, t]) => !t.empty).map(([key]) => key);
  const newestKey = keys[keys.length - 1];
  const newest = newestKey === undefined ? undefined : tags.get(newestKey);
  const to = (t: Tagged): ReplyTo => ({ messageId: t.id, partIndex: 0 });
  // Where an answer to the newest message goes.
  const answer = newest && (mode === "always" || newest.inThread || opts.newerArrived) ? to(newest) : null;
  return bubbles.map(({ text, re }): Outgoing => {
    if (re === null || re === newestKey) return { text, replyTo: answer };
    const older = tags.get(re);
    return { text, replyTo: older ? to(older) : null };
  });
}

// The plan as it's sent, one bubble at a time. Once they've texted again while you were
// writing, that text sits above the rest of the answer, which would read as the answer to it,
// so the rest is threaded to what it answers. `newerArrived` is asked before each bubble it
// would move, until it says yes; after that the answer is the same and it isn't asked again.
// If asking fails, the bubble goes as planned and the next one asks again: where a bubble is
// threaded is never worth the rest of the answer.
export function threadPlan(
  bubbles: Bubble[],
  tags: Map<string, Tagged>,
  opts: ThreadOptions,
  newerArrived: () => Promise<boolean> | boolean,
): { texts: string[]; replyTo: (i: number) => Promise<ReplyTo | null> } {
  const planned = planThreads(bubbles, tags, opts);
  const overtaken = planThreads(bubbles, tags, { ...opts, newerArrived: true });
  let overtakenNow = false;
  return {
    texts: planned.map((b) => b.text),
    async replyTo(i: number): Promise<ReplyTo | null> {
      if (!planned[i]) return null;
      if (!overtakenNow && planned[i].replyTo?.messageId !== overtaken[i].replyTo?.messageId) {
        try {
          overtakenNow = await newerArrived();
        } catch {
          // as planned
        }
      }
      return (overtakenNow ? overtaken : planned)[i].replyTo;
    },
  };
}
