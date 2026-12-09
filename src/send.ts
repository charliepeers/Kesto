// Sending a reply's bubbles the way a person's texts arrive: one at a time, with the typing dots
// and a pause before each one after the first, and each one stored as it goes.
//
// What's easy to get wrong:
//   - Each bubble gets its own idempotency key, made from the turn's id and its position. With
//     a provider that honours the key, a retry of the same bubble then can't send it twice, and
//     a retry of the turn (after a crash halfway) can't either, as long as the turn keeps its id.
//   - The pause shrinks when the turn's deadline is near. On a serverless function the wall
//     clock is real, and half an answer is worse than a fast one.
//   - A retry has to send the same words. A turn that asks the model again gets different
//     ones, and under the same keys the provider keeps what it already sent: `onSent` would then
//     record texts nobody received. Retry with the bubbles you had, or under a new turn id.
//   - Things change while you're sending. They may text again (the rest of the answer should
//     then thread to what it answers: threads.ts, threadPlan), or opt out (nothing more should
//     go: `shouldStop`).
import { typingPauseMs } from "./bubbles.ts";
import type { ReplyTo } from "./threads.ts";

export interface Sent {
  // The provider's id for the message that went out.
  id: string;
  // The thread it went into: null when sent normally, or when the provider refused the thread.
  replyTo: ReplyTo | null;
}

// The part of a messaging provider this needs. linq.ts has one for Linq; anything that can send
// a text fits.
export interface Channel {
  // `key` is the idempotency key: send it with the request if the provider takes one.
  sendText(text: string, key: string, replyTo: ReplyTo | null): Promise<Sent>;
  // The typing dots. Best effort: a failure here must never stop a reply.
  startTyping?(): Promise<void>;
}

export interface SendOptions {
  channel: Channel;
  // This turn's id: any string that stays the same if the turn is tried again.
  turnId: string;
  // Which message bubble `i` replies to, asked right before it's sent (threadPlan's replyTo).
  replyTo?: (i: number) => Promise<ReplyTo | null> | ReplyTo | null;
  // When the turn must be done (ms since the epoch). Pauses shrink to fit.
  deadline?: number;
  // After each bubble has gone out: store it here, so what's stored is always what was sent.
  // On a retry of the turn it is called again for a bubble that went the first time, so store
  // by `sent.id`. If it throws, sending stops there: that bubble has gone, the rest haven't.
  onSent?: (sent: Sent, text: string, i: number) => Promise<void> | void;
  // Asked before each bubble. True means send nothing more (they opted out while you wrote).
  shouldStop?: () => Promise<boolean> | boolean;
  // For tests.
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

// Returns what went out. Throws what a send threw; the bubbles before it have gone (and
// `onSent` was called for each), so a retry with the same turnId resends none of them if the
// provider honours idempotency keys.
export async function sendBubbles(texts: string[], o: SendOptions): Promise<Sent[]> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = o.now ?? Date.now;
  const out: Sent[] = [];
  for (let i = 0; i < texts.length; i++) {
    if (o.shouldStop && (await o.shouldStop())) break;
    if (i > 0) {
      try {
        await o.channel.startTyping?.();
      } catch {
        // best effort: the dots must never stop a reply
      }
      const left = o.deadline === undefined ? Number.POSITIVE_INFINITY : o.deadline - now();
      await sleep(typingPauseMs(texts[i], left, texts.length - i));
    }
    const sent = await o.channel.sendText(texts[i], `${o.turnId}:${i}`, (await o.replyTo?.(i)) ?? null);
    out.push(sent);
    await o.onSent?.(sent, texts[i], i);
  }
  return out;
}
