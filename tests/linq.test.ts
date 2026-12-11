// The Linq adapter: webhooks verified and read, sends retried and threaded safely. Nothing here
// reaches Linq: signatures are made with the same library Linq's SDK verifies with, and the
// one test that makes real HTTP requests makes them to a server it starts on 127.0.0.1.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { APIConnectionError, APIError } from "@linqapp/sdk";
import { Webhook } from "standardwebhooks";
import {
  isOptedOut,
  Linq,
  parseEvent,
  type SendFn,
  sendText,
  verifyWebhook,
  WEBHOOK_VERSION,
} from "../adapters/linq.ts";

// A secret in the documented shape: "whsec_" and base64 of random bytes. Made up for this file.
const SECRET = "whsec_" + Buffer.from("kesto-tests-not-a-real-secret-00").toString("base64");

function standardHeaders(body: string, at = new Date(), secret = SECRET, id = "evt_1"): Headers {
  return new Headers({
    "webhook-id": id,
    "webhook-timestamp": String(Math.floor(at.getTime() / 1000)),
    "webhook-signature": new Webhook(secret).sign(id, at, body),
  });
}

const received = (more: Record<string, unknown> = {}, data: Record<string, unknown> = {}) => ({
  api_version: "v3",
  webhook_version: WEBHOOK_VERSION,
  event_type: "message.received",
  event_id: "evt_1",
  created_at: "2026-11-01T12:02:03Z",
  data: {
    id: "msg_1",
    direction: "inbound",
    sent_at: "2026-11-01T12:02:00Z",
    chat: { id: "chat_1", is_group: false },
    sender_handle: { handle: "+15555550100" },
    parts: [{ type: "text", value: "can we do saturday?" }],
    ...data,
  },
  ...more,
});

// ---------- verifying a webhook ----------

test("a delivery signed the Standard Webhooks way is accepted, and comes back parsed", () => {
  const body = JSON.stringify(received());
  assert.deepEqual(verifyWebhook(body, standardHeaders(body), SECRET), { event: received() });
});

test("a changed body, another secret, another id or a missing header is refused", () => {
  const body = JSON.stringify(received());
  const refused = (b: string, headers: Headers, secret = SECRET) => {
    const result = verifyWebhook(b, headers, secret);
    assert.ok("error" in result, "accepted");
    return result.error;
  };
  refused(body.replace("saturday", "sunday"), standardHeaders(body));
  refused(body, standardHeaders(body), "whsec_" + Buffer.from("another secret entirely 00000000").toString("base64"));
  // the id is signed too: a signature can't be moved to a delivery with another id
  const otherId = standardHeaders(body);
  otherId.set("webhook-id", "evt_2");
  refused(body, otherId);
  for (const missing of ["webhook-id", "webhook-timestamp", "webhook-signature"]) {
    const headers = standardHeaders(body);
    headers.delete(missing);
    refused(body, headers);
  }
  refused(body, new Headers());
});

test("a delivery more than five minutes old is refused, and one from inside five minutes is not", () => {
  const body = JSON.stringify(received());
  const old = new Date(Date.now() - 6 * 60_000);
  assert.ok("error" in verifyWebhook(body, standardHeaders(body, old), SECRET));
  const ahead = new Date(Date.now() + 6 * 60_000);
  assert.ok("error" in verifyWebhook(body, standardHeaders(body, ahead), SECRET));
  const fresh = new Date(Date.now() - 2 * 60_000);
  assert.ok("event" in verifyWebhook(body, standardHeaders(body, fresh), SECRET));
  // The time is signed: an old delivery can't be given a new one.
  const redated = standardHeaders(body, old);
  redated.set("webhook-timestamp", String(Math.floor(Date.now() / 1000)));
  assert.ok("error" in verifyWebhook(body, redated, SECRET));
});

test("the same delivery sent again inside five minutes still verifies: a signature doesn't stop a replay", () => {
  // What stops it is remembering event ids, which is the caller's (examples/server.ts does).
  const body = JSON.stringify(received());
  const headers = standardHeaders(body);
  assert.ok("event" in verifyWebhook(body, headers, SECRET));
  assert.ok("event" in verifyWebhook(body, headers, SECRET));
});

test("the deprecated X-Webhook-Signature alone is refused: the docs don't say what it signs, and this doesn't guess", () => {
  const body = JSON.stringify(received());
  const seconds = Math.floor(Date.now() / 1000);
  const key = Buffer.from(SECRET.slice("whsec_".length), "base64");
  for (const signed of [`${seconds}.${body}`, body]) {
    const headers = new Headers({
      "x-webhook-timestamp": String(seconds),
      "x-webhook-signature": createHmac("sha256", key).update(signed).digest("hex"),
    });
    const result = verifyWebhook(body, headers, SECRET);
    assert.ok("error" in result);
    assert.match(result.error, /signature headers present: x-webhook-signature$/);
  }
});

test("a refusal names the error's class and the signature headers that arrived, never what was in them", () => {
  const body = JSON.stringify(received());
  const headers = standardHeaders(
    body,
    new Date(),
    "whsec_" + Buffer.from("some other secret, also made up..").toString("base64"),
  );
  headers.set("webhook-id", "evt_secret_id");
  const result = verifyWebhook(body, headers, SECRET);
  assert.ok("error" in result);
  assert.match(
    result.error,
    /^not verified \(\w+\); signature headers present: webhook-id, webhook-timestamp, webhook-signature$/,
  );
  assert.ok(!result.error.includes("evt_secret_id"));
  assert.ok(!result.error.includes(headers.get("webhook-signature")!));
  assert.ok(!result.error.includes("saturday"));
  assert.deepEqual(verifyWebhook(body, new Headers(), SECRET), {
    error: "not verified (WebhookVerificationError); signature headers present: none",
  });
});

test("a signed body that isn't JSON is an error, not a crash, and says so", () => {
  assert.deepEqual(verifyWebhook("not json", standardHeaders("not json"), SECRET), {
    error:
      "signed, but the body is not JSON; signature headers present: webhook-id, webhook-timestamp, webhook-signature",
  });
});

// ---------- reading an event ----------

test("a message of theirs: its text, when it was sent, who sent it and where", () => {
  assert.deepEqual(parseEvent(received()), {
    kind: "message",
    eventId: "evt_1",
    chatId: "chat_1",
    handle: "+15555550100",
    group: false,
    late: false,
    message: { id: "msg_1", from: "them", at: "2026-11-01T12:02:00Z", text: "can we do saturday?" },
  });
});

test("text and link parts are the text, media parts are counted, and a threaded reply names its message", () => {
  const event = received({}, {
    parts: [
      { type: "text", value: "look at this" },
      { type: "media", id: "att_1", url: "https://cdn.example.com/a.jpg" },
      { type: "link", value: "https://example.com/menu" },
      { type: "media", id: "att_2" },
      { type: "sticker", value: "ignored" },
      "garbage",
    ],
    reply_to: { message_id: "msg_0", part_index: 0 },
    chat: { id: "chat_1", is_group: true },
  });
  const incoming = parseEvent(event);
  assert.ok(incoming?.kind === "message");
  assert.deepEqual(incoming.message, {
    id: "msg_1",
    from: "them",
    at: "2026-11-01T12:02:00Z",
    text: "look at this\nhttps://example.com/menu",
    attachments: 2,
    replyTo: "msg_0",
  });
  assert.equal(incoming.group, true);
  // a subject line is read as the text's first line, where one sent over RCS arrives anyway
  const titled = parseEvent(received({}, { subject: "dinner", parts: [{ type: "text", value: "saturday at 7?" }] }));
  assert.ok(titled?.kind === "message");
  assert.equal(titled.message.text, "dinner\nsaturday at 7?");
  const untitled = parseEvent(received({}, { subject: null }));
  assert.ok(untitled?.kind === "message");
  assert.equal(untitled.message.text, "can we do saturday?");
});

test("a message recovered after a delivery gap is marked late: history, not something to answer", () => {
  const incoming = parseEvent(received({}, { reconciled_at: "2026-11-01T18:00:00Z" }));
  assert.ok(incoming?.kind === "message");
  assert.equal(incoming.late, true);
});

test("a tapback of theirs: what it was, any emoji, and the message it's on", () => {
  const reaction = (data: Record<string, unknown>) => ({
    event_type: "reaction.added",
    event_id: "evt_2",
    created_at: "2026-11-01T12:05:00Z",
    data: {
      chat_id: "chat_1",
      message_id: "msg_9",
      is_from_me: false,
      from_handle: { handle: "+15555550100" },
      ...data,
    },
  });
  assert.deepEqual(
    parseEvent(reaction({ reaction_type: "like", reaction_id: "rx_1", reacted_at: "2026-11-01T12:04:59Z" })),
    {
      kind: "tapback",
      eventId: "evt_2",
      chatId: "chat_1",
      handle: "+15555550100",
      message: {
        id: "evt_2",
        from: "them",
        at: "2026-11-01T12:04:59Z",
        text: "",
        tapback: { type: "like", emoji: null, on: "msg_9" },
      },
    },
  );
  // any emoji (iOS 18 on), and no time of its own: the event's stands in
  const custom = parseEvent(reaction({ reaction_type: "custom", custom_emoji: "🔥" }));
  assert.ok(custom?.kind === "tapback");
  assert.deepEqual(custom.message.tapback, { type: "custom", emoji: "🔥", on: "msg_9" });
  assert.equal(custom.message.at, "2026-11-01T12:05:00Z");
  // its id is the event's, never the reaction's: a tapback they change keeps its reaction id
  // (the SDK's docs), and a like changed to a dislike is a new tapback, not the first one again
  const changed = parseEvent({ ...reaction({ reaction_type: "dislike", reaction_id: "rx_1" }), event_id: "evt_3" });
  assert.ok(changed?.kind === "tapback");
  assert.equal(changed.message.id, "evt_3");
});

test("an event with no time of its own gets the clock's, and the clock is an argument", () => {
  const bare = {
    event_type: "reaction.added",
    event_id: "evt_9",
    data: { chat_id: "c", message_id: "m", reaction_type: "like" },
  };
  const incoming = parseEvent(bare, () => Date.parse("2026-11-01T12:00:00Z"));
  assert.ok(incoming?.kind === "tapback");
  assert.equal(incoming.message.at, "2026-11-01T12:00:00.000Z");
});

test("typing started and stopped", () => {
  const typing = (type: string, is_me = false) => ({
    event_type: `chat.typing_indicator.${type}`,
    event_id: "evt_3",
    data: { chat_id: "chat_1", actor_handle: { handle: "+15555550100", is_me } },
  });
  assert.deepEqual(parseEvent(typing("started")), {
    kind: "typing",
    eventId: "evt_3",
    chatId: "chat_1",
    started: true,
  });
  assert.deepEqual(parseEvent(typing("stopped")), {
    kind: "typing",
    eventId: "evt_3",
    chatId: "chat_1",
    started: false,
  });
  assert.equal(parseEvent(typing("started", true)), null, "your own typing dots");
});

test("what isn't theirs to you is null: your own messages and tapbacks, receipts, unknown events", () => {
  assert.equal(parseEvent(received({}, { direction: "outbound" })), null);
  assert.equal(parseEvent(received({ event_type: "message.sent" })), null);
  assert.equal(parseEvent(received({ event_type: "message.delivered" })), null);
  assert.equal(parseEvent({ event_type: "reaction.added", data: { chat_id: "c", is_from_me: true } }), null);
  assert.equal(parseEvent({ event_type: "reaction.removed", data: { chat_id: "c", is_from_me: false } }), null);
  assert.equal(parseEvent({ event_type: "something.new", data: {} }), null);
});

test("a signature says who sent it, not that it has the shape you expect: odd payloads are null, never a throw", () => {
  const odd: unknown[] = [null, undefined, "", "text", 7, [], {}, { event_type: "message.received" }];
  odd.push({ event_type: "message.received", data: null });
  odd.push({ event_type: "message.received", data: "x" });
  odd.push(received({}, { id: "" }));
  odd.push(received({}, { chat: null }));
  odd.push(received({}, { chat: { id: 7 } }));
  odd.push({ event_type: "reaction.added", data: { is_from_me: false } });
  odd.push({ event_type: "chat.typing_indicator.started", data: {} });
  for (const event of odd) assert.equal(parseEvent(event), null, JSON.stringify(event));
  // fields of the wrong type are read as absent, not passed on
  const incoming = parseEvent(received({}, { parts: "nope", sender_handle: 7, sent_at: 12, reply_to: "msg" }));
  assert.ok(incoming?.kind === "message");
  assert.deepEqual(incoming.message, { id: "msg_1", from: "them", at: "2026-11-01T12:02:03Z", text: "" });
  assert.equal(incoming.handle, "");
});

// ---------- sending ----------

const apiError = (status: number, code?: number) =>
  APIError.generate(status, { error: { code, message: "refused" } }, undefined, new Headers());
const networkError = () => new APIConnectionError({ message: "connection reset" });

// A send function that answers from a script (an error to throw, or "ok") and records each call.
function scripted(...script: (Error | "ok")[]) {
  const calls: { chatId: string; key: string; text: string; replyTo: unknown }[] = [];
  const send: SendFn = (chatId, body) => {
    calls.push({
      chatId,
      key: body.message.idempotency_key,
      text: body.message.parts[0].value,
      replyTo: body.message.reply_to ?? null,
    });
    const next = script[calls.length - 1] ?? "ok";
    return next === "ok" ? Promise.resolve({ message: { id: `P${calls.length}` } }) : Promise.reject(next);
  };
  return { send, calls };
}
const quick = { sleep: () => Promise.resolve() };
const thread = { messageId: "msg_1", partIndex: 0 };

test("a send goes out once, with its idempotency key, and says what it became", async () => {
  const { send, calls } = scripted();
  assert.deepEqual(await sendText(send, "chat_1", "hello", "turn:0", null, quick), { id: "P1", replyTo: null });
  assert.deepEqual(calls, [{ chatId: "chat_1", key: "turn:0", text: "hello", replyTo: null }]);
});

test("an accepted send that comes back without an id is sent: never tried again, and it says so once", async () => {
  let calls = 0;
  const send: SendFn = () => {
    calls++;
    return Promise.resolve({ chat_id: "c" } as unknown as { message: { id: string } });
  };
  const lines: string[] = [];
  const sent = await sendText(send, "chat_1", "hello", "turn:0", thread, {
    ...quick,
    onFallback: (l) => lines.push(l),
  });
  assert.deepEqual(sent, { id: "", replyTo: thread });
  assert.equal(calls, 1);
  assert.deepEqual(lines, ["a send was accepted without a message id; nothing can thread to that bubble"]);
});

test("a network error or a 5xx is retried once, under the same key, so the retry can't send twice", async () => {
  for (const first of [networkError(), apiError(500), apiError(503)]) {
    const { send, calls } = scripted(first);
    const waits: number[] = [];
    const sent = await sendText(send, "chat_1", "hello", "turn:0", null, {
      sleep: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
    });
    assert.deepEqual(sent, { id: "P2", replyTo: null });
    assert.deepEqual(calls.map((c) => c.key), ["turn:0", "turn:0"]);
    assert.deepEqual(waits, [1000]);
  }
});

test("a second failure is the caller's: no third try", async () => {
  const { send, calls } = scripted(apiError(500), apiError(500), "ok");
  await assert.rejects(sendText(send, "chat_1", "hello", "turn:0", null, quick), /500/);
  assert.equal(calls.length, 2);
});

test("a 4xx is an answer, not a glitch: it isn't retried", async () => {
  for (const status of [400, 401, 403, 404, 409, 422, 429]) {
    const { send, calls } = scripted(apiError(status));
    await assert.rejects(sendText(send, "chat_1", "hello", "turn:0", null, quick));
    assert.equal(calls.length, 1, String(status));
  }
});

test("a send refused because they opted out stops there: never retried, never sent around, with or without a thread", async () => {
  const optedOut = apiError(403, 2024);
  assert.equal(isOptedOut(optedOut), true);
  assert.equal(isOptedOut(apiError(403, 1000)), false);
  assert.equal(isOptedOut(apiError(403)), false);
  assert.equal(isOptedOut(new Error("2024")), false);
  // the same code as a string, should the API ever send one
  const asText = APIError.generate(403, { error: { code: "2024", message: "refused" } }, undefined, new Headers());
  assert.equal(isOptedOut(asText), true);
  for (const replyTo of [null, thread]) {
    const { send, calls } = scripted(optedOut);
    await assert.rejects(sendText(send, "chat_1", "hello", "turn:0", replyTo, quick), (e) => isOptedOut(e));
    assert.equal(calls.length, 1);
  }
});

test("a threaded reply Linq refuses is still sent, unthreaded, under a key of its own", async () => {
  // a reply_to the API won't take, or 409 with code 2017 (read here as "no threads in this chat")
  for (const refusal of [apiError(400), apiError(404), apiError(422), apiError(409, 2017)]) {
    const { send, calls } = scripted(refusal);
    const lines: string[] = [];
    const sent = await sendText(send, "chat_1", "see you at 7", "turn:0", thread, {
      ...quick,
      onFallback: (l) => lines.push(l),
    });
    assert.deepEqual(sent, { id: "P2", replyTo: null }, "and it says it went unthreaded");
    assert.deepEqual(calls, [
      { chatId: "chat_1", key: "turn:0", text: "see you at 7", replyTo: { message_id: "msg_1", part_index: 0 } },
      { chatId: "chat_1", key: "turn:0:unthreaded", text: "see you at 7", replyTo: null },
    ]);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^threaded reply refused \(\d{3}, code (2017|none)\); sending it unthreaded$/);
    assert.ok(!lines[0].includes("see you"), "the line never carries the text");
  }
});

test("a threaded reply that fails twice with a server error is not sent a third time: it may have gone out", async () => {
  const { send, calls } = scripted(apiError(500), apiError(502), "ok");
  const lines: string[] = [];
  await assert.rejects(
    sendText(send, "chat_1", "hi", "turn:0", thread, { ...quick, onFallback: (l) => lines.push(l) }),
    /502/,
  );
  assert.deepEqual(calls.map((c) => c.key), ["turn:0", "turn:0"], "one key, so Linq can tell a repeat");
  assert.deepEqual(lines, []);
});

test("any other conflict is left alone: a 409 can mean the message already went out", async () => {
  for (const conflict of [apiError(409), apiError(409, 2016)]) {
    const { send, calls } = scripted(conflict);
    await assert.rejects(sendText(send, "chat_1", "hi", "turn:0", thread, quick), /409/);
    assert.equal(calls.length, 1);
  }
  // nor is a network error on a threaded send turned into an unthreaded one: it may have gone
  const { send, calls } = scripted(networkError(), networkError());
  await assert.rejects(sendText(send, "chat_1", "hi", "turn:0", thread, quick), /connection reset/);
  assert.deepEqual(calls.map((c) => c.key), ["turn:0", "turn:0"]);
});

test("a threaded reply that works stays threaded", async () => {
  const { send, calls } = scripted();
  assert.deepEqual(await sendText(send, "chat_1", "hi", "turn:0", thread, quick), { id: "P1", replyTo: thread });
  assert.equal(calls.length, 1);
});

// ---------- the client, end to end against a local server ----------

test("Linq: a signed webhook in, a threaded reply out, a refused thread, an opt-out, and best-effort signals", async () => {
  const requests: { method: string; path: string; body: unknown; key: string | undefined }[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      requests.push({ method: req.method ?? "", path: req.url ?? "", body, key: body?.message?.idempotency_key });
      const json = (status: number, payload: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (req.url?.endsWith("/typing")) return json(500, { error: { message: "typing is down" } });
      if (req.url?.includes("/chats/sms_chat/") && body?.message?.reply_to) {
        return json(409, { error: { code: 2017, message: "operation not supported on this chat's service type" } });
      }
      if (req.url?.includes("/chats/optout_chat/")) {
        return json(403, { error: { code: 2024, message: "recipient opted out" } });
      }
      if (req.url?.endsWith("/messages")) return json(200, { chat_id: "c", message: { id: `P${requests.length}` } });
      return json(200, {});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const warnings: string[] = [];
  try {
    const linq = new Linq({
      apiKey: "test-key",
      webhookSecret: SECRET,
      baseURL: `http://127.0.0.1:${port}`,
      onWarn: (line) => warnings.push(line),
    });

    // in: verified and read in one call; a bad signature is an error with a reason
    const body = JSON.stringify(received());
    assert.deepEqual(linq.receive(body, standardHeaders(body)), { incoming: parseEvent(received()) });
    assert.ok("error" in linq.receive(body, new Headers()));
    // signed, but nothing to act on
    const sentEvent = JSON.stringify(received({ event_type: "message.sent" }));
    assert.deepEqual(linq.receive(sentEvent, standardHeaders(sentEvent)), { incoming: null });
    // a payload version this file doesn't read is said out loud
    const older = JSON.stringify(received({ webhook_version: "2025-01-01" }));
    linq.receive(older, standardHeaders(older));
    assert.deepEqual(warnings.splice(0), [
      `unexpected webhook_version 2025-01-01; register the URL with ?version=${WEBHOOK_VERSION}`,
    ]);

    // out: a threaded reply, as the API takes it
    const sent = await linq.channel("chat_1").sendText("see you at 7", "turn:0", thread);
    assert.deepEqual(sent, { id: "P1", replyTo: thread });
    assert.equal(requests[0].method, "POST");
    assert.match(requests[0].path, /\/chats\/chat_1\/messages$/);
    assert.deepEqual(requests[0].body, {
      message: {
        parts: [{ type: "text", value: "see you at 7" }],
        idempotency_key: "turn:0",
        reply_to: { message_id: "msg_1", part_index: 0 },
      },
    });

    // the server's own 409/2017 comes back through the SDK as the error the fallback reads
    requests.length = 0;
    const sms = await linq.channel("sms_chat").sendText("see you at 7", "turn:1", thread);
    assert.equal(sms.replyTo, null);
    assert.deepEqual(requests.map((r) => r.key), ["turn:1", "turn:1:unthreaded"]);
    assert.deepEqual(warnings.splice(0), ["threaded reply refused (409, code 2017); sending it unthreaded"]);

    // an opt-out, as the API answers it: one request, nothing to override it, and no way round
    requests.length = 0;
    await assert.rejects(linq.channel("optout_chat").sendText("hi", "turn:2", thread), (e) => isOptedOut(e));
    assert.equal(requests.length, 1);
    assert.ok(!JSON.stringify(requests[0].body).includes("override_optout"));
    assert.equal(warnings.length, 0);

    // the typing dots failing is a warning, never an error
    await linq.channel("chat_1").startTyping();
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0], "typing start failed: InternalServerError (500)");
    assert.ok(!warnings[0].includes("typing is down"), "the provider's words stay out of the line");
    assert.ok(!warnings[0].includes("test-key"));

    // a tapback that isn't one never reaches the API
    requests.length = 0;
    await assert.rejects(linq.react("msg_1", "thumbsup" as never), /not a tapback/);
    assert.equal(requests.length, 0);
    await linq.react("msg_1", "love");
    assert.deepEqual(requests.map((r) => [r.method, r.body]), [["POST", { operation: "add", type: "love" }]]);
    assert.match(requests[0].path, /\/messages\/msg_1\/reactions$/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
