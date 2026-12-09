// The whole pipeline in one function, for one chat: the README shows this file.
// `model` is any chat model: it gets a system prompt and the thread, and returns its reply.
import {
  Bursts,
  type Channel,
  renderThread,
  sendBubbles,
  splitBubbles,
  textingGuide,
  type ThreadMessage,
  threadPlan,
  type Turn,
} from "../mod.ts";

export function agent(channel: Channel, model: (system: string, thread: Turn[]) => Promise<string>) {
  const history: ThreadMessage[] = [];
  const bursts: Bursts<ThreadMessage> = new Bursts<ThreadMessage>({
    idOf: (m) => m.id,
    // Called once per burst, with everything they sent, and never twice at once for a chat.
    answer: async (chatId, batch) => {
      const { turns, tags } = renderThread(history, batch); // "[m1] [Sun 7:02am] hey" ...
      const reply = await model(textingGuide(), turns); // "[re:m1] yes\nsee you at 7."
      // If they text again while this goes out, the rest threads to what it answers.
      const newer = async () => (await bursts.store.unanswered(chatId)).some((m) => !batch.includes(m));
      const plan = threadPlan(splitBubbles(reply), tags, {}, newer);
      await sendBubbles(plan.texts, {
        channel, // one bubble at a time, with typing dots and a pause before each after the first
        turnId: batch[batch.length - 1].id, // each bubble's idempotency key starts with it
        replyTo: plan.replyTo,
        onSent: (sent, text) => void history.push({ id: sent.id, from: "me", at: new Date(), text }),
      });
    },
  });
  return {
    // Call these from your webhook. A message starts a wait, not a reply.
    message(chatId: string, message: ThreadMessage) {
      history.push(message);
      void bursts.message(chatId, message);
    },
    typing: (chatId: string, started: boolean) => bursts.typing(chatId, started),
  };
}
