// examples/server.ts end to end, with nothing real outside it: webhooks signed the way Linq
// signs them and verified by the real adapter, a provider that records what it's asked to
// send, a scripted model, and a clock the test owns.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type Anthropic from "@anthropic-ai/sdk";
import { APIError } from "@linqapp/sdk";
import { Webhook } from "standardwebhooks";
import { Linq, WEBHOOK_VERSION } from "../adapters/linq.ts";
import type { CreateMessage } from "../examples/agent.ts";
import { createApp, listener, MAX_BODY } from "../examples/server.ts";
import type { ReplyTo } from "../mod.ts";
import { FakeClock } from "../testing.ts";

const SECRET = "whsec_" + Buffer.from("kesto-tests-not-a-real-secret-00").toString("base64");
const START = Date.parse("2026-11-01T12:02:00Z");

type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: unknown };
const says = (stop_reason: string, ...content: Block[]) => ({ stop_reason, content }) as unknown as Anthropic.Message;
const text = (t: string): Block => ({ type: "text", text: t });

function setup(script: Anthropic.Message[], more: { sendFails?: unknown; typingFails?: boolean } = {}) {
  const clock = new FakeClock(START);
  const linq = new Linq({ apiKey: "unused", webhookSecret: SECRET });
  const sends: { chatId: string; text: string; key: string; replyTo: ReplyTo | null }[] = [];
  const signals: string[] = [];
  const reactions: [string, string][] = [];
  const logs: string[] = [];
  const requests: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const create: CreateMessage = (params) => {
    requests.push(structuredClone(params));
    const next = script[requests.length - 1];
    return next ? Promise.resolve(next) : Promise.reject(new Error("the script ran out"));
  };
  const app = createApp({
    receive: (body, headers) => linq.receive(body, headers),
    channel: (chatId) => ({
      sendText(t, key, replyTo) {
        if (more.sendFails) return Promise.reject(more.sendFails);
        sends.push({ chatId, text: t, key, replyTo });
        return Promise.resolve({ id: `out_${sends.length}`, replyTo });
      },
      startTyping: () =>
        more.typingFails
          ? Promise.reject(new Error("the dots are down"))
          : Promise.resolve(void signals.push(`typing ${chatId}`)),
      stopTyping: () => Promise.resolve(void signals.push(`stopped ${chatId}`)),
      markRead: () => Promise.resolve(void signals.push(`read ${chatId}`)),
    }),
    react: (id, reaction) => Promise.resolve(void reactions.push([id, reaction])),
    create,
    system: "You are Sam.",
    timeZone: "America/New_York",
    log: (line) => logs.push(line),
    sleep: clock.sleep,
    now: clock.now,
  });

  let n = 0;
  // A delivery, signed now (the adapter checks the timestamp against the real clock).
  const deliver = (event: Record<string, unknown>, sign = true) => {
    const full = { webhook_version: WEBHOOK_VERSION, event_id: `evt_${++n}`, ...event };
    const body = JSON.stringify(full);
    const sentAt = new Date();
    const headers = new Headers(
      sign
        ? {
          "webhook-id": String(full.event_id),
          "webhook-timestamp": String(Math.floor(sentAt.getTime() / 1000)),
          "webhook-signature": new Webhook(SECRET).sign(String(full.event_id), sentAt, body),
        }
        : {},
    );
    return app.handle(body, headers);
  };
  const message = (
    id: string,
    words: string,
    data: Record<string, unknown> = {},
    event: Record<string, unknown> = {},
  ) =>
    deliver({
      event_type: "message.received",
      data: {
        id,
        direction: "inbound",
        sent_at: new Date(clock.now()).toISOString(),
        chat: { id: "chat_1", is_group: false },
        sender_handle: { handle: "+15555550100" },
        parts: [{ type: "text", value: words }],
        ...data,
      },
      ...event,
    });
  return { clock, app, sends, signals, reactions, logs, requests, deliver, message };
}

test("three webhooks in a burst become one turn, and its reply goes out threaded, keyed and stored", async () => {
  const t = setup([says("end_turn", text("[re:m2] saturday works\nit was menya, on 4th."))]);
  const statuses: number[] = [];
  t.clock.at(START, async () => statuses.push(await t.message("L1", "hey")));
  t.clock.at(START + 1200, async () => statuses.push(await t.message("L2", "can we do saturday?")));
  t.clock.at(START + 3100, async () => statuses.push(await t.message("L3", "what was that ramen place")));
  await t.clock.run();

  assert.deepEqual(statuses, [200, 200, 200]);
  assert.equal(t.requests.length, 1, "one model call for the burst");
  assert.deepEqual(t.requests[0].messages, [{
    role: "user",
    content:
      "[m1] [Sun 7:02am] hey\n[m2] [Sun 7:02am] can we do saturday?\n[m3] [Sun 7:02am] what was that ramen place",
  }]);
  assert.deepEqual(t.sends, [
    { chatId: "chat_1", text: "saturday works", key: "turn:L3:0", replyTo: { messageId: "L2", partIndex: 0 } },
    { chatId: "chat_1", text: "it was menya, on 4th", key: "turn:L3:1", replyTo: null },
  ]);
  // each message is marked read as it arrives; the dots show while the model writes and between bubbles
  assert.deepEqual(t.signals, ["read chat_1", "read chat_1", "read chat_1", "typing chat_1", "typing chat_1"]);
  // what went out is in the thread for the next turn
  assert.deepEqual(t.app.threads.get("chat_1")!.map((m) => [m.from, m.id]), [
    ["them", "L1"],
    ["them", "L2"],
    ["them", "L3"],
    ["me", "out_1"],
    ["me", "out_2"],
  ]);
});

test("a delivery that isn't signed is refused with 401 and leaves no trace but a log line without its words", async () => {
  const t = setup([]);
  assert.equal(await t.message("L1", "my secret words", {}, {}), 200);
  const refused = await t.deliver({ event_type: "message.received", data: { id: "L2" } }, false);
  assert.equal(refused, 401);
  assert.equal(t.app.threads.get("chat_1")!.length, 1);
  assert.equal(t.logs.length, 1);
  assert.equal(t.logs[0], "webhook refused: not verified (WebhookVerificationError); signature headers present: none");
});

test("a delivery that arrives twice is handled once", async () => {
  const t = setup([says("end_turn", text("hi"))]);
  t.clock.at(START, () => t.message("L1", "hey", {}, { event_id: "evt_same" }));
  t.clock.at(START + 400, () => t.message("L1", "hey", {}, { event_id: "evt_same" }));
  await t.clock.run();
  assert.equal(t.app.threads.get("chat_1")!.filter((m) => m.from === "them").length, 1);
  assert.equal(t.requests.length, 1);
  assert.deepEqual(t.sends.map((s) => s.text), ["hi"]);
});

test("a message recovered late is kept as history and not answered; the next turn shows it without a tag", async () => {
  const t = setup([says("end_turn", text("morning"))]);
  t.clock.at(START, () => t.message("L0", "are you there??", { reconciled_at: "2026-11-01T12:00:00Z" }));
  await t.clock.run();
  assert.equal(t.requests.length, 0);
  assert.deepEqual(t.sends, []);
  t.clock.at(START + 60_000, () => t.message("L1", "morning"));
  await t.clock.run();
  assert.equal(t.requests[0].messages[0].content, "[Sun 7:02am] are you there??\n[m1] [Sun 7:03am] morning");
});

test("typing webhooks hold the turn until they stop", async () => {
  const t = setup([says("end_turn", text("ok"))]);
  const typing = (kind: string) =>
    t.deliver({
      event_type: `chat.typing_indicator.${kind}`,
      data: { chat_id: "chat_1", actor_handle: { is_me: false } },
    });
  t.clock.at(START, () => t.message("L1", "hey"));
  t.clock.at(START + 1000, () => typing("started"));
  t.clock.at(START + 6200, () => typing("stopped"));
  await t.clock.run(START + 6400);
  assert.equal(t.requests.length, 0, "still waiting");
  await t.clock.run();
  assert.equal(t.requests.length, 1);
});

test("a tapback of theirs joins the thread, and the model reads it there", async () => {
  const t = setup([says("end_turn", text("saturday at 7?")), says("end_turn", text("booked"))]);
  t.clock.at(START, () => t.message("L1", "can we do saturday?"));
  await t.clock.run();
  t.clock.at(START + 60_000, () =>
    t.deliver({
      event_type: "reaction.added",
      data: {
        chat_id: "chat_1",
        message_id: "out_1",
        reaction_type: "like",
        is_from_me: false,
        reaction_id: "rx_1",
        reacted_at: new Date(t.clock.now()).toISOString(),
      },
    }));
  await t.clock.run();
  assert.equal(t.requests.length, 2);
  assert.deepEqual(t.requests[1].messages.at(-1), {
    role: "user",
    content: '[Sun 7:03am; tapback: like on "saturday at 7?"]',
  });
  assert.deepEqual(t.sends.map((s) => s.text), ["saturday at 7?", "booked"]);
});

test("a tapback they change is a new tapback, though Linq keeps the reaction's id: the model reads the change", async () => {
  const t = setup([
    says("end_turn", text("saturday at 7?")),
    says("end_turn", text("booked")),
    says("end_turn", text("ok, not saturday")),
  ]);
  const tapback = (reaction_type: string) =>
    t.deliver({
      event_type: "reaction.added",
      data: {
        chat_id: "chat_1",
        message_id: "out_1",
        reaction_type,
        is_from_me: false,
        reaction_id: "rx_1",
        reacted_at: new Date(t.clock.now()).toISOString(),
      },
    });
  t.clock.at(START, () => t.message("L1", "can we do saturday?"));
  t.clock.at(START + 60_000, () => tapback("like"));
  // they change their mind: the same reaction, by its id, with another type
  t.clock.at(START + 120_000, () => tapback("dislike"));
  await t.clock.run();
  assert.equal(t.requests.length, 3);
  assert.deepEqual(t.requests[2].messages.at(-1), {
    role: "user",
    content: '[Sun 7:04am; tapback: dislike on "saturday at 7?"]',
  });
  assert.deepEqual(t.sends.map((s) => s.text), ["saturday at 7?", "booked", "ok, not saturday"]);
  // and each answer went out under a key of its own, so the provider can't take one for a repeat
  assert.equal(new Set(t.sends.map((s) => s.key)).size, 3);
});

test("the model's own tapback goes to the provider by the message's id, and nothing is texted", async () => {
  const t = setup([
    says("tool_use", { type: "tool_use", id: "call_1", name: "react", input: { reaction: "love" } }),
    says("end_turn", text("<silent/>")),
  ]);
  t.clock.at(START, () => t.message("L1", "thanks!!"));
  await t.clock.run();
  assert.deepEqual(t.reactions, [["L1", "love"]]);
  assert.deepEqual(t.sends, []);
  assert.deepEqual(t.signals, ["read chat_1", "typing chat_1", "stopped chat_1"]);
  assert.deepEqual(t.logs, ["turn for chat chat_1: nothing to send (end_turn)"]);
});

test("group chats, and your own messages echoed back, start nothing", async () => {
  const t = setup([]);
  t.clock.at(START, () => t.message("L1", "hi all", { chat: { id: "chat_g", is_group: true } }));
  t.clock.at(START + 10, () => t.message("L2", "hello", { direction: "outbound" }));
  await t.clock.run();
  assert.equal(t.requests.length, 0);
  assert.equal(t.app.threads.size, 0);
});

test("a tapback or typing in a chat with no conversation starts nothing: it could be a group, and the event can't say", async () => {
  // A tapback and a typing event carry a chat id and no is_group. The group's own messages were
  // dropped, so the chat isn't one this server knows, and neither event is acted on.
  const t = setup([says("end_turn", text("never sent"))]);
  t.clock.at(START, () => t.message("L1", "hi all", { chat: { id: "chat_g", is_group: true } }));
  t.clock.at(START + 1000, () =>
    t.deliver({
      event_type: "reaction.added",
      data: { chat_id: "chat_g", message_id: "L1", reaction_type: "like", is_from_me: false, reaction_id: "rx_g" },
    }));
  t.clock.at(START + 2000, () =>
    t.deliver({
      event_type: "chat.typing_indicator.started",
      data: { chat_id: "chat_g", actor_handle: { is_me: false } },
    }));
  await t.clock.run();
  assert.equal(t.requests.length, 0, "no turn");
  assert.deepEqual(t.sends, []);
  assert.equal(t.app.threads.size, 0, "and nothing kept");
  assert.equal(await t.app.bursts.store.typingUntil("chat_g"), null);
});

test("an opt-out during a send ends the turn quietly: no retry, no crash, one log line without their number", async () => {
  const optedOut = APIError.generate(
    403,
    { error: { code: 2024, message: "recipient opted out" } },
    undefined,
    new Headers(),
  );
  const t = setup([says("end_turn", text("one\ntwo"))], { sendFails: optedOut });
  t.clock.at(START, () => t.message("L1", "STOP"));
  await t.clock.run();
  assert.deepEqual(t.sends, []);
  assert.deepEqual(t.logs, ["chat chat_1 has opted out; nothing more is sent"]);
  assert.ok(!t.logs.join("\n").includes("5555550100"));
});

test("a turn that fails takes its typing dots down: they don't stay up over a reply that isn't coming", async () => {
  // the model call fails (the script is empty)
  const failed = setup([]);
  failed.clock.at(START, () => failed.message("L1", "hey"));
  await failed.clock.run();
  assert.deepEqual(failed.signals, ["read chat_1", "typing chat_1", "stopped chat_1"]);
  assert.deepEqual(failed.logs, ["turn failed for chat chat_1 (1 message(s)): Error"]);
  // a send fails on the second bubble: the dots sendBubbles started for it come down too
  const half = setup([says("end_turn", text("one\ntwo"))], { sendFails: new TypeError("fetch failed") });
  half.clock.at(START, () => half.message("L1", "hey"));
  await half.clock.run();
  assert.equal(half.signals.at(-1), "stopped chat_1");
});

test("typing dots that can't be shown never cost a reply", async () => {
  const t = setup([says("end_turn", text("hi"))], { typingFails: true });
  t.clock.at(START, () => t.message("L1", "hey"));
  await t.clock.run();
  assert.deepEqual(t.sends.map((s) => s.text), ["hi"]);
  assert.deepEqual(t.logs, []);
});

test("the same message under a new event id is still one message: answered once, kept once", async () => {
  const t = setup([says("end_turn", text("hi")), says("end_turn", text("hi again"))]);
  t.clock.at(START, () => t.message("L1", "hey"));
  await t.clock.run();
  // redelivered a minute later, as a new event
  t.clock.at(START + 60_000, () => t.message("L1", "hey"));
  await t.clock.run();
  assert.equal(t.requests.length, 1);
  assert.deepEqual(t.sends.map((s) => s.text), ["hi"]);
  assert.deepEqual(t.app.threads.get("chat_1")!.map((m) => m.id), ["L1", "out_1"]);
});

test("a turn that fails is logged by its error's name, and the next message still gets its turn", async () => {
  const t = setup([says("end_turn", text("one")), says("end_turn", text("two"))], {
    sendFails: new TypeError("fetch failed"),
  });
  t.clock.at(START, () => t.message("L1", "my secret words"));
  t.clock.at(START + 60_000, () => t.message("L2", "hello?"));
  await t.clock.run();
  assert.deepEqual(t.logs, [
    "turn failed for chat chat_1 (1 message(s)): TypeError",
    "turn failed for chat chat_1 (1 message(s)): TypeError",
  ]);
  assert.equal(t.requests.length, 2);
});

// ---------- over HTTP ----------

test("over HTTP: POST only, the body as it arrived, 413 for one too big, 500 for a handler that throws", async () => {
  const bodies: string[] = [];
  const server = createServer(listener((body, headers) => {
    if (headers.get("x-test") === "throw") throw new Error("handler bug");
    bodies.push(body);
    return 200;
  }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const post = (body: BodyInit, headers: Record<string, string> = {}) =>
    fetch(url, { method: "POST", body, headers }).then(async (res) => (await res.arrayBuffer(), res.status));
  try {
    assert.equal((await fetch(url)).status, 405);
    assert.equal(await post('{"a":1}'), 200);
    // a byte-order mark is part of what was signed: it reaches the verifier
    assert.equal(await post(new Uint8Array([0xEF, 0xBB, 0xBF, 0x7B, 0x7D])), 200);
    assert.deepEqual(bodies, ['{"a":1}', "\uFEFF{}"]);
    assert.equal(await post("x", { "x-test": "throw" }), 500);
    // one byte over the limit: answered, so the sender doesn't take it for a dropped connection
    assert.equal(await post("x".repeat(MAX_BODY + 1)), 413);
    assert.equal(await post("x".repeat(MAX_BODY)), 200);
    assert.equal(bodies.length, 3);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
