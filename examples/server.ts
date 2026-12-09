// A whole iMessage agent in one file: Linq webhooks in, Claude in the middle, bubbles out.
//
//   LINQ_API_KEY=...  LINQ_WEBHOOK_SECRET=whsec_...  ANTHROPIC_API_KEY=...  deno task serve
//   (or: node examples/server.ts)
//
// Then point a Linq webhook subscription at  https://<your host>/?version=2026-02-03  for the
// events message.received, reaction.added and chat.typing_indicator.started / .stopped.
//
// Everything it remembers is in memory, which is right for a demo and wrong for anything else:
// a restart forgets every conversation. `threads`, `seen` and the burst store below are what a
// database replaces.
// `createApp` takes the outside world as arguments, so tests/server.test.ts runs it with a fake
// provider, a scripted model and a fake clock.
import type { IncomingMessage, ServerResponse } from "node:http";
import { type Incoming, isOptedOut } from "../adapters/linq.ts";
import { Bursts, type Channel, errorName, sendBubbles, type Tapback, type ThreadMessage, threadPlan } from "../mod.ts";
import { type CreateMessage, takeTurn } from "./agent.ts";

export interface AppDeps {
  // Verify a delivery and read it (Linq.receive).
  receive: (body: string, headers: Headers) => { incoming: Incoming | null } | { error: string };
  // A chat to send into (Linq.channel).
  channel: (chatId: string) => Channel & { markRead?: () => Promise<void>; stopTyping?: () => Promise<void> };
  // Put a tapback on a message (Linq.react).
  react: (messageId: string, reaction: Tapback) => Promise<void>;
  create: CreateMessage;
  system: string;
  timeZone?: string;
  // Lines for your log: event kinds, ids and error names. Never a message's text or a number.
  log?: (line: string) => void;
  // For tests.
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const HISTORY = 200; // messages kept per chat
const SEEN = 10_000; // delivery ids remembered

export function createApp(deps: AppDeps) {
  const log = deps.log ?? ((line: string) => console.log(line));
  const now = deps.now ?? Date.now;
  const threads = new Map<string, ThreadMessage[]>();
  const seen = new Set<string>();

  const historyOf = (chatId: string) => {
    let history = threads.get(chatId);
    if (!history) threads.set(chatId, history = []);
    return history;
  };
  const keep = (chatId: string, message: ThreadMessage) => {
    const history = historyOf(chatId);
    history.push(message);
    if (history.length > HISTORY) history.splice(0, history.length - HISTORY);
  };

  const bursts: Bursts<ThreadMessage> = new Bursts<ThreadMessage>({
    idOf: (m) => m.id,
    sleep: deps.sleep,
    now: deps.now,
    onError: (chatId, batch, e) => log(`turn failed for chat ${chatId} (${batch.length} message(s)): ${errorName(e)}`),
    answer: async (chatId, batch) => {
      const channel = deps.channel(chatId);
      // The typing dots are best effort: a failure there never stops a turn. A message takes
      // them down; when none follows (nothing to say, or the turn failed) this does, or they'd
      // stay up for a minute and a half (Linq's docs, resources/chats/typing.d.ts).
      const dots = async (on: boolean) => {
        try {
          await (on ? channel.startTyping?.() : channel.stopTyping?.());
        } catch {
          // best effort
        }
      };
      await dots(true);
      try {
        const result = await takeTurn(historyOf(chatId), batch, {
          create: deps.create,
          system: deps.system,
          timeZone: deps.timeZone,
          now: new Date(now()),
          react: async (id, reaction) => {
            await deps.react(id, reaction);
            keep(chatId, {
              id: `tapback:${id}`,
              from: "me",
              at: new Date(now()),
              text: "",
              tapback: { type: reaction, on: id },
            });
          },
        });
        if (result.bubbles.length === 0) {
          await dots(false);
          return void log(`turn for chat ${chatId}: nothing to send (${result.stop})`);
        }
        // If they text again while this goes out, the rest threads to what it answers.
        const newer = async () => (await bursts.store.unanswered(chatId)).some((m) => !m.tapback && !batch.includes(m));
        const plan = threadPlan(result.bubbles, result.tags, {}, newer);
        await sendBubbles(plan.texts, {
          channel,
          // The same if this batch is ever answered again (your own retry, or a markAnswered
          // that failed), so a bubble that already went isn't sent twice.
          turnId: `turn:${batch[batch.length - 1].id}`,
          replyTo: plan.replyTo,
          sleep: deps.sleep,
          now: deps.now,
          onSent: (sent, text) => keep(chatId, { id: sent.id, from: "me", at: new Date(now()), text }),
        });
      } catch (e) {
        await dots(false);
        // They texted STOP, and Linq refuses the send. The turn ends here: the rest of it isn't
        // sent and nothing is retried. (By Linq's rules a later text of theirs opts them back in.)
        if (isOptedOut(e)) return void log(`chat ${chatId} has opted out; nothing more is sent`);
        throw e;
      }
    },
  });

  // One webhook delivery. Returns the HTTP status to answer with, at once: the turn itself runs
  // after the response, since a provider wants its 2xx quickly and retries when it doesn't come.
  function handle(body: string, headers: Headers): number {
    const got = deps.receive(body, headers);
    if ("error" in got) {
      log(`webhook refused: ${got.error}`);
      return 401;
    }
    const incoming = got.incoming;
    if (!incoming) return 200;
    // A retried delivery has the same event id: once is enough.
    if (incoming.eventId) {
      if (seen.has(incoming.eventId)) return 200;
      seen.add(incoming.eventId);
      if (seen.size > SEEN) seen.delete(seen.values().next().value!);
    }
    // One-to-one chats only. A message says whether its chat is a group; a tapback or a typing
    // event carries only the chat's id, so those count only in a chat this already holds a
    // conversation in. Without that, a tapback in a group would start a turn there.
    if (incoming.kind === "message" ? incoming.group : !threads.has(incoming.chatId)) return 200;
    if (incoming.kind === "typing") {
      bursts.typing(incoming.chatId, incoming.started);
      return 200;
    }
    // The same message under another event id (a redelivery) is still one message.
    if (threads.get(incoming.chatId)?.some((m) => m.id === incoming.message.id)) return 200;
    keep(incoming.chatId, incoming.message);
    // Recovered after a delivery gap: part of the thread, but too late to answer as new.
    if (incoming.kind === "message" && incoming.late) return 200;
    if (incoming.kind === "message") void deps.channel(incoming.chatId).markRead?.();
    // A message starts a wait, not a turn. A tapback of theirs joins the thread the same way:
    // the model reads it there. (To settle one in code instead, see examples/demo.ts.)
    void bursts.message(incoming.chatId, incoming.message);
    return 200;
  }

  return { handle, bursts, threads };
}

// ---------- over HTTP ----------

// The body is read as it arrived and kept under a megabyte: a webhook is a few kilobytes, and
// this port is open to anyone.
export const MAX_BODY = 1_000_000;

// A request listener for node:http's createServer around `handle` (the app's, above). POST
// only; a body over MAX_BODY is answered 413 and never read to its end; a handler that throws
// is a 500.
export function listener(handle: (body: string, headers: Headers) => number) {
  return (req: IncomingMessage, res: ServerResponse): void => {
    const end = (status: number) => void res.writeHead(status).end();
    if (req.method !== "POST") return end(405);
    const chunks: Uint8Array[] = [];
    let size = 0;
    let tooBig = false;
    req.on("data", (chunk: Uint8Array) => {
      if (tooBig) return;
      size += chunk.length;
      if (size > MAX_BODY) {
        // Answered before the connection is closed: a sender that sees only a dropped
        // connection sends the same body again.
        tooBig = true;
        chunks.length = 0;
        return void res.writeHead(413, { connection: "close" }).end(() => req.destroy());
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooBig) return;
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
      }
      // The body exactly as it arrived: a signature is over the bytes, not over parsed JSON
      // (so a byte-order mark stays where the sender put it).
      const body = new TextDecoder("utf-8", { ignoreBOM: true }).decode(concat(chunks, size));
      try {
        end(handle(body, headers));
      } catch {
        end(500);
      }
    });
  };
}

function concat(chunks: Uint8Array[], size: number): Uint8Array {
  const all = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.length;
  }
  return all;
}

// ---------- running it ----------

if (import.meta.main) {
  const { createServer } = await import("node:http");
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const { Linq } = await import("../adapters/linq.ts");
  const { env, exit } = (await import("node:process")).default;
  const need = (name: string): string => {
    const value = env[name];
    if (value) return value;
    console.error(`Set ${name}. This example needs LINQ_API_KEY, LINQ_WEBHOOK_SECRET and ANTHROPIC_API_KEY.`);
    return exit(1);
  };

  const linq = new Linq({ apiKey: need("LINQ_API_KEY"), webhookSecret: need("LINQ_WEBHOOK_SECRET") });
  const anthropic = new Anthropic({ apiKey: need("ANTHROPIC_API_KEY") });
  const app = createApp({
    receive: (body, headers) => linq.receive(body, headers),
    channel: (chatId) => linq.channel(chatId),
    react: (id, reaction) => linq.react(id, reaction),
    create: (params) => anthropic.messages.create(params),
    system: env.SYSTEM_PROMPT ??
      "You are a friendly assistant that people text over iMessage. You are an AI, and you say so when asked.",
    timeZone: env.TIME_ZONE,
  });

  const port = Number(env.PORT ?? 8787);
  createServer(listener(app.handle)).listen(port, () => console.log(`listening on :${port}`));
}
