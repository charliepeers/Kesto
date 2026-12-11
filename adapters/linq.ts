// Linq (linqapp.com) as the provider: an API that sends and receives iMessage. This is the one
// file with a dependency, Linq's own SDK; everything in src/ works with any provider that can
// send a text.
//
// What it takes care of:
//   - Every webhook is verified (its Standard Webhooks signature, by the SDK), and one more
//     than five minutes old is refused.
//   - A send is retried once, under the same idempotency key, and never under another one
//     unless Linq refused the request outright: a retry can't send twice.
//   - A threaded reply Linq refuses is still worth sending, unthreaded.
//   - A send Linq rejects because they opted out stops there: never retried, never overridden.
//   - A message recovered after a delivery gap is history, not something to answer.
// Where a comment says what Linq does, it's from the docs inside the pinned SDK
// (node_modules/@linqapp/sdk/resources/*.d.ts). Where it's a reading of them, it says so.
import LinqAPIV3, { APIError } from "@linqapp/sdk";
import { errorName } from "../src/bursts.ts";
import type { Channel, Sent } from "../src/send.ts";
import { TAPBACKS } from "../src/tapbacks.ts";
import type { Tapback } from "../src/tapbacks.ts";
import type { ReplyTo } from "../src/threads.ts";
import type { ThreadMessage } from "../src/transcript.ts";

// The webhook payload version this file reads. Register your webhook URL with
// "?version=2026-02-03": older payloads have other field names.
export const WEBHOOK_VERSION = "2026-02-03";

// ---------- errors ----------

// Error code 2024: the recipient sent STOP (or another opt-out keyword), and Linq rejects every
// send to them with it until a later message of theirs opts them back in (the SDK's docs,
// resources/chats/chats.d.ts). Linq keeps that state, not this file. What's here is the other
// half: such a send is never retried, and `override_optout` is never set.
export function isOptedOut(e: unknown): boolean {
  // The SDK types the code as a number; one that arrived as "2024" is the same opt-out.
  return e instanceof APIError && Number(e.code) === 2024;
}

// ---------- webhooks ----------

// Linq signs each delivery the Standard Webhooks way (webhook-id, webhook-timestamp,
// webhook-signature; the SDK's docs, resources/webhook-events.d.ts), and the SDK verifies it:
// the signature covers the id, the time and the body, and a delivery whose time is more than
// five minutes from this machine's clock is refused. Pass the body exactly as it arrived (the
// raw text, before any JSON parsing).
//
// The same docs list an older header, X-Webhook-Signature ("hex-encoded HMAC-SHA256",
// deprecated), without saying what it signs. This doesn't guess: a delivery with only that
// header is refused.
//
// On failure the reason is the error's class and the names of the signature headers that
// arrived. Never a header's value or the error's message, so it's safe to log.
export function verifyWebhook(
  body: string,
  headers: Headers,
  secret: string,
): { event: unknown } | { error: string } {
  try {
    const plain: Record<string, string> = {};
    headers.forEach((value, key) => {
      plain[key] = value;
    });
    // The key is only there because the client's constructor wants one; unwrap never sends it.
    const verifier = new LinqAPIV3({ apiKey: "unused", webhookSecret: secret });
    return { event: verifier.webhooks.unwrap(body, { headers: plain, key: secret }) };
  } catch (e) {
    // A body that verified and then didn't parse is the one failure that isn't about the
    // signature, and worth telling apart: it means the sender has the secret.
    const why = e instanceof SyntaxError ? "signed, but the body is not JSON" : `not verified (${errorName(e)})`;
    const present = ["webhook-id", "webhook-timestamp", "webhook-signature", "x-webhook-signature"]
      .filter((h) => headers.has(h));
    return { error: `${why}; signature headers present: ${present.join(", ") || "none"}` };
  }
}

// One delivery, as the rest of this library takes it. `eventId` is the same on every retry of
// a delivery (5xx, 429 and network errors are retried for up to an hour, by the SDK's docs):
// keep the ones you've handled and skip a repeat.
export type Incoming =
  | {
    kind: "message";
    eventId: string;
    chatId: string;
    // Who sent it: a phone number in E.164, or an email address. Personal data: don't log it.
    handle: string;
    // A group chat. This library is written for one-to-one chats.
    group: boolean;
    // `reconciled_at` was set: recovered after a delivery gap and arriving late. The SDK's docs
    // say to treat it as history, not as a live inbound: don't answer it as if it just arrived.
    late: boolean;
    message: ThreadMessage;
  }
  // A tapback or a typing event names its chat by id and nothing more: whether that chat is a
  // group isn't in the payload (the SDK's types, resources/webhooks.d.ts). If you only serve
  // one-to-one chats, act on these only in a chat a message has already told you is one.
  | { kind: "tapback"; eventId: string; chatId: string; handle: string; message: ThreadMessage }
  | { kind: "typing"; eventId: string; chatId: string; started: boolean };

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v !== null && typeof v === "object" ? (v as Json) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");

// Reads a verified event. Null for everything that isn't theirs to you: your own messages and
// tapbacks echoed back, delivery receipts, a tapback taken off again, event types this doesn't
// know. A payload is checked field by field: a signature says who sent it, not that it has the
// shape you expect. `now` is only for an event that carries no time of its own.
export function parseEvent(event: unknown, now: () => number = Date.now): Incoming | null {
  const e = obj(event);
  const data = obj(e.data);
  const eventId = str(e.event_id);
  const type = str(e.event_type);

  if (type === "message.received") {
    const chat = obj(data.chat);
    const chatId = str(chat.id);
    const id = str(data.id);
    if (data.direction !== "inbound" || !chatId || !id) return null;
    const parts = Array.isArray(data.parts) ? data.parts.map(obj) : [];
    // A subject line (iMessage and MMS) is the text's first line, which is where the SDK's docs
    // say one sent over RCS arrives.
    const text = [str(data.subject), ...parts.map((p) => (p.type === "text" || p.type === "link" ? str(p.value) : ""))]
      .filter(Boolean)
      .join("\n")
      .trim();
    const attachments = parts.filter((p) => p.type === "media").length;
    const replyTo = str(obj(data.reply_to).message_id).trim() || null;
    return {
      kind: "message",
      eventId,
      chatId,
      handle: str(obj(data.sender_handle).handle),
      group: chat.is_group === true,
      late: !!data.reconciled_at,
      message: {
        id,
        from: "them",
        at: str(data.sent_at) || str(e.created_at) || new Date(now()).toISOString(),
        text,
        ...(attachments ? { attachments } : {}),
        ...(replyTo ? { replyTo } : {}),
      },
    };
  }

  if (type === "reaction.added") {
    const chatId = str(data.chat_id);
    if (data.is_from_me === true || !chatId) return null;
    return {
      kind: "tapback",
      eventId,
      chatId,
      handle: str(obj(data.from_handle).handle),
      message: {
        // A tapback has no message id of its own, and the event's id stands in. The reaction's
        // id won't do: by the SDK's docs a tapback they change keeps it, and a like changed to a
        // dislike is a new answer, not a second copy of the first.
        id: eventId || str(data.reaction_id),
        from: "them",
        at: str(data.reacted_at) || str(e.created_at) || new Date(now()).toISOString(),
        text: "",
        tapback: {
          type: str(data.reaction_type),
          emoji: str(data.custom_emoji) || null,
          on: str(data.message_id) || null,
        },
      },
    };
  }

  if (type === "chat.typing_indicator.started" || type === "chat.typing_indicator.stopped") {
    const chatId = str(data.chat_id);
    if (obj(data.actor_handle).is_me === true || !chatId) return null;
    return { kind: "typing", eventId, chatId, started: type.endsWith("started") };
  }
  return null;
}

// ---------- sending ----------

interface SendBody {
  message: {
    parts: { type: "text"; value: string }[];
    idempotency_key: string;
    reply_to?: { message_id: string; part_index: number };
  };
}
export type SendFn = (chatId: string, body: SendBody) => PromiseLike<{ message: { id: string } }>;

// The answers read here as "the request was refused, and the thread may be why": 400, 404 and
// 422 (a reply_to the API won't take: a message it doesn't know, a part that isn't there), and
// 409 with error 2017. The SDK's docs give 2017, ChatServiceNotSupported, for a location
// request in an SMS or RCS chat (resources/chats/location.d.ts); that a threaded reply there
// gets the same answer is this file's reading, not something the docs say. Each of these is
// Linq turning the request down, so nothing went out and the text can be sent again without
// the thread. (One 404 is something else, by the same docs: a key reused after its message was
// deleted, or expired on the ephemeral tier. A turn retried that late is sent again.)
//
// Nothing else is: after a server error or a dropped connection the message may have been
// sent, and after any other 409 it probably was (a conflict on the key). A second send under
// a new key could then arrive twice, so those are thrown to the caller.
const THREAD_REFUSED = [400, 404, 422];
const NOT_ON_THIS_SERVICE = 2017;

function threadRefused(e: unknown): boolean {
  if (!(e instanceof APIError) || e.status === undefined) return false;
  return THREAD_REFUSED.includes(e.status) || (e.status === 409 && Number(e.code) === NOT_ON_THIS_SERVICE);
}

export interface SendTextOptions {
  // Called when a threaded reply is sent unthreaded instead, or an accepted send came back
  // without a message id. The line has a status and an error code in it, never the text.
  onFallback?: (line: string) => void;
  // For tests.
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

// One retry on a network error or 5xx, with the same idempotency key so it can't double-send.
// With replyTo the bubble goes out as a threaded reply; if Linq refuses that request
// (threadRefused), it's sent once more without reply_to, under a new key: the first one
// belongs to the refused request. A threaded send that fails any other way throws, like an
// unthreaded one.
export async function sendText(
  send: SendFn,
  chatId: string,
  text: string,
  idempotencyKey: string,
  replyTo: ReplyTo | null = null,
  opts: SendTextOptions = {},
): Promise<Sent> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const warn = opts.onFallback ?? console.warn;
  const attempt = async (key: string, thread: ReplyTo | null): Promise<string> => {
    for (let n = 0;; n++) {
      try {
        const res = await send(chatId, {
          message: {
            parts: [{ type: "text", value: text }],
            idempotency_key: key,
            ...(thread ? { reply_to: { message_id: thread.messageId, part_index: thread.partIndex } } : {}),
          },
        });
        // Accepted, so it went out. A response without an id is no reason to send it again.
        const id: unknown = (res as { message?: { id?: unknown } } | null)?.message?.id;
        if (typeof id === "string" && id) return id;
        warn("a send was accepted without a message id; nothing can thread to that bubble");
        return "";
      } catch (e) {
        const status = e instanceof APIError ? e.status : undefined;
        const retryable = status === undefined || status >= 500;
        if (n >= 1 || !retryable || isOptedOut(e)) throw e;
        await sleep(opts.retryDelayMs ?? 1000);
      }
    }
  };
  if (!replyTo) return { id: await attempt(idempotencyKey, null), replyTo: null };
  try {
    return { id: await attempt(idempotencyKey, replyTo), replyTo };
  } catch (e) {
    if (!threadRefused(e)) throw e;
    const { status, code } = e as APIError;
    warn(`threaded reply refused (${status}, code ${code ?? "none"}); sending it unthreaded`);
    return { id: await attempt(`${idempotencyKey}:unthreaded`, null), replyTo: null };
  }
}

// ---------- the client ----------

export interface LinqOptions {
  apiKey: string;
  // The signing secret of the webhook subscription (it starts with "whsec_").
  webhookSecret: string;
  // How long one request may take. 8 s by default, and the SDK's own retries are off (sendText
  // does the one retry), so neither a stuck request nor a long Retry-After can hold a turn.
  timeoutMs?: number;
  // Another address for the API: a proxy, or a local server in a test. The SDK's default
  // otherwise.
  baseURL?: string;
  // Where a best-effort call's failure goes (typing dots, read receipts). Default: console.warn.
  // The line names the error's class and status, never its message or a message's text.
  onWarn?: (line: string) => void;
}

// A chat's side of the conversation: what sendBubbles needs, and the small signals around it.
export interface LinqChannel extends Channel {
  startTyping(): Promise<void>;
  stopTyping(): Promise<void>;
  // The read receipt. Sent when a message arrives, it reads like someone picking up the phone.
  markRead(): Promise<void>;
}

export class Linq {
  readonly client: LinqAPIV3;
  #secret: string;
  #warn: (line: string) => void;

  constructor(opts: LinqOptions) {
    this.client = new LinqAPIV3({
      apiKey: opts.apiKey,
      webhookSecret: opts.webhookSecret,
      timeout: opts.timeoutMs ?? 8_000,
      maxRetries: 0,
      ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
    });
    this.#secret = opts.webhookSecret;
    this.#warn = opts.onWarn ?? ((line) => console.warn(line));
  }

  // Verify a delivery and read it: the event, null if it's nothing to act on, or why it was
  // refused (answer 401 and log the reason: a 4xx other than 429 isn't retried, by the SDK's
  // docs, so that line is the only trace of the message).
  receive(body: string, headers: Headers): { incoming: Incoming | null } | { error: string } {
    const verified = verifyWebhook(body, headers, this.#secret);
    if ("error" in verified) return verified;
    const version = (verified.event as { webhook_version?: unknown } | null)?.webhook_version;
    if (typeof version === "string" && version !== WEBHOOK_VERSION) {
      this.#warn(`unexpected webhook_version ${version}; register the URL with ?version=${WEBHOOK_VERSION}`);
    }
    return { incoming: parseEvent(verified.event) };
  }

  channel(chatId: string, opts: SendTextOptions = {}): LinqChannel {
    const send: SendFn = (id, body) => this.client.chats.messages.send(id, body);
    const quietly = (what: string, call: () => PromiseLike<unknown>) =>
      Promise.resolve().then(call).then(() => {}, (e: unknown) => this.#warn(`${what} failed: ${describe(e)}`));
    return {
      sendText: (text, key, replyTo) => sendText(send, chatId, text, key, replyTo, { onFallback: this.#warn, ...opts }),
      startTyping: () => quietly("typing start", () => this.client.chats.typing.start(chatId)),
      stopTyping: () => quietly("typing stop", () => this.client.chats.typing.stop(chatId)),
      markRead: () => quietly("mark read", () => this.client.chats.markAsRead(chatId)),
    };
  }

  // Put a tapback on one of their messages. `type` is checked here too: it usually comes from
  // a model (reactTarget in src/tapbacks.ts checks it first).
  async react(messageId: string, type: Tapback): Promise<void> {
    if (!(TAPBACKS as readonly string[]).includes(type)) throw new Error("not a tapback");
    await this.client.messages.addReaction(messageId, { operation: "add", type });
  }
}

// An error by its class, and its status if it has one. Not its message: a provider's can quote
// the request.
const describe = (e: unknown) =>
  e instanceof APIError && e.status !== undefined ? `${errorName(e)} (${e.status})` : errorName(e);
