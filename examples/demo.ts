// The whole library in under a minute, with no keys and no network:
//
//   deno task demo        (or: npm run demo)
//
// Two conversations. The first is the one in the README's GIF: a text the app starts, and one
// answer. The second has what the first doesn't: a burst, a reply in a thread and tapbacks both
// ways.
//
// What's real: every part of the library, and the turn loop of examples/agent.ts. What's
// scripted: the texts that arrive, and the model (canned responses stand in for the API). The
// clock is fake too, so the conversations run in a few milliseconds and print the same thing
// every time: tests/demo.test.ts compares the output with examples/demo.txt.
import type Anthropic from "@anthropic-ai/sdk";
import {
  answerableBubbles,
  Bursts,
  canAnswer,
  type Channel,
  mentions,
  quoteText,
  sendBubbles,
  type SentBubble,
  splitBubbles,
  type SplitOptions,
  tapbackAnswer,
  type ThreadMessage,
  threadPlan,
} from "../mod.ts";
import { FakeClock } from "../testing.ts";
import { type AppTool, type CreateMessage, takeTurn } from "./agent.ts";

export interface DemoEvent {
  // Which conversation it belongs to.
  chat: "morning" | "evening";
  // Seconds since that conversation started.
  at: number;
  who: "them" | "me" | "library";
  kind: "scene" | "text" | "typing" | "read" | "tapback" | "note" | "reads" | "calls" | "writes";
  text: string;
  // For a text of yours sent as a threaded reply: what it replies to.
  replyTo?: string;
  // For a note that starts a wait: how many seconds the wait is.
  waits?: number;
}

// Friday 6 November 2026 in New York: the first conversation starts at 9:41am, the second at 6:02pm.
const MORNING = Date.parse("2026-11-06T14:41:00Z");
const START = Date.parse("2026-11-06T23:02:00Z");
const TIME_ZONE = "America/New_York";
const CHAT = "chat";
const EMOJI: Record<string, string> = { love: "❤️", like: "👍", emphasize: "‼️" };

// ---------- the scripted model ----------

type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: unknown };
const says = (stop_reason: string, ...content: Block[]) => ({ stop_reason, content }) as unknown as Anthropic.Message;
// The first conversation's words, as a model would hand them over: one line per bubble. The
// spaces inside "7 hours" and "zone 2" are no-break ones, so a number stays with its unit when a
// bubble wraps.
const MORNING_TEXT =
  "Good morning, Charlie. You slept 7\u00a0hours and 3\u00a0minutes with good deep sleep. Your HRV is 62 and your resting heart rate is\u00a048, both right at your usual.\n" +
  "Today, the plan is a 45-\u2060minute run in zone\u00a02.";
// These texts end in full stops, so the splitter is told to leave them (it drops one by default).
const KEEP_STOPS: SplitOptions = { finalStop: "keep" };
// A model takes a moment to write. In the first conversation that moment is 1.2 s, with the
// typing dots showing; in the second it is nothing, so its times are the library's alone.
const THINKS_MS = 1200;

const SCRIPT = [
  // the morning's one turn: an answer to their question
  says("end_turn", {
    type: "text",
    text: "Wear your Superblast. It\u2019s a zone\u00a02 run, so save the race shoes for Thursday\u2019s 800s.",
  }),
  // turn 1: store what's being proposed, then answer both questions
  says("tool_use", { type: "tool_use", id: "call_1", name: "propose_move", input: { day: "saturday", time: "7pm" } }),
  says("end_turn", { type: "text", text: "[re:m2] saturday works. 7pm at the same place?\nit was menya, on 4th." }),
  // turn 2: "thanks!!" gets a heart and no words
  says("tool_use", { type: "tool_use", id: "call_2", name: "react", input: { reaction: "love" } }),
  says("end_turn", { type: "text", text: "<silent/>" }),
];

export async function runDemo(): Promise<DemoEvent[]> {
  const clock = new FakeClock(MORNING);
  const events: DemoEvent[] = [];
  // Each conversation counts its seconds from its own start.
  let chat: DemoEvent["chat"] = "morning";
  let origin = MORNING;
  const log = (who: DemoEvent["who"], kind: DemoEvent["kind"], text: string, more: Partial<DemoEvent> = {}) =>
    void events.push({ chat, at: (clock.now() - origin) / 1000, who, kind, text, ...more });

  // ----- the app's state: a real one keeps these in a database -----
  const history: ThreadMessage[] = [];
  const textOf = (id: string | null | undefined) => history.find((m) => m.id === id)?.text ?? "";
  let lastTurn: SentBubble[] = [];
  let pending: { day: string; time: string } | null = null;
  let booking = "friday 7pm";
  let sentCount = 0;

  // ----- the provider: a real one is adapters/linq.ts -----
  const channel: Channel = {
    sendText(text, _key, replyTo) {
      const id = `out-${++sentCount}`;
      log("me", "text", text, replyTo ? { replyTo: textOf(replyTo.messageId) } : {});
      return Promise.resolve({ id, replyTo });
    },
    startTyping: () => Promise.resolve(log("me", "typing", "typing")),
  };
  const send = async (texts: string[], turnId: string, replyTo?: Parameters<typeof sendBubbles>[1]["replyTo"]) => {
    const sent: SentBubble[] = [];
    await sendBubbles(texts, {
      channel,
      turnId,
      replyTo,
      sleep: clock.sleep,
      now: clock.now,
      // Stored as it goes out: what's stored is what was sent.
      onSent: (s, text) => {
        history.push({ id: s.id, from: "me", at: new Date(clock.now()), text });
        sent.push({ id: s.id, text });
      },
    });
    return sent;
  };

  // ----- the model -----
  let request = 0;
  const create: CreateMessage = async (params) => {
    const last = params.messages.at(-1)!;
    // The first request of a turn ends with the thread; later ones end with tool results.
    if (typeof last.content === "string") log("library", "reads", last.content.split("\n").slice(-3).join("\n"));
    if (chat === "morning") await clock.sleep(THINKS_MS);
    const response = SCRIPT[request++];
    for (const block of response.content) {
      if (block.type === "tool_use") log("library", "calls", `${block.name}(${JSON.stringify(block.input)})`);
      if (block.type === "text") log("library", "writes", block.text);
    }
    return response;
  };
  // A tool of the app's own. Its input is text a model wrote, so it's checked before it's kept.
  const proposeMove: AppTool = {
    definition: {
      name: "propose_move",
      description: "Record a new day and time for the booking that you are about to ask them to confirm.",
      input_schema: {
        type: "object",
        additionalProperties: false,
        required: ["day", "time"],
        properties: { day: { type: "string" }, time: { type: "string" } },
      },
    },
    run(input) {
      const { day, time } = (input ?? {}) as { day?: unknown; time?: unknown };
      if (
        typeof day !== "string" || typeof time !== "string" || !/^\w{3,9}$/.test(day) || !/^\d{1,2}(am|pm)$/.test(time)
      ) {
        return "Error: day must be a weekday and time like 7pm.";
      }
      pending = { day: day.toLowerCase(), time };
      return "Recorded. Ask them to confirm it: a like on your question counts as a yes.";
    },
  };

  // ----- bursts: one turn per burst, one at a time -----
  let turns = 0;
  const bursts = new Bursts<ThreadMessage>({
    idOf: (m) => m.id,
    sleep: clock.sleep,
    now: clock.now,
    answer: async (_chat, batch) => {
      const turnId = `turn-${++turns}`;
      log("library", "note", `one turn for ${batch.length === 1 ? "1 message" : `all ${batch.length} messages`}`);
      const result = await takeTurn(history, batch, {
        create,
        system: "You are Sam, a friend who booked dinner for Friday at 7pm.",
        timeZone: TIME_ZONE,
        now: new Date(clock.now()),
        tools: [proposeMove],
        react: (id, reaction) => {
          history.push({
            id: `mine-${id}`,
            from: "me",
            at: new Date(clock.now()),
            text: "",
            tapback: { type: reaction, on: id },
          });
          log("me", "tapback", `${EMOJI[reaction] ?? reaction} on "${quoteText(textOf(id), 60)}"`);
          return Promise.resolve();
        },
      });
      if (result.bubbles.length === 0) return void log("library", "note", "nothing is texted");
      // If they text again while this goes out, the rest threads to what it answers.
      const newer = async () => (await bursts.store.unanswered(CHAT)).some((m) => !m.tapback && !batch.includes(m));
      const plan = threadPlan(result.bubbles, result.tags, {}, newer);
      lastTurn = await send(plan.texts, turnId, plan.replyTo);
    },
  });
  // Say so when a look finds them typing, once per burst.
  let saidWaiting = false;
  const typingUntil = bursts.store.typingUntil.bind(bursts.store);
  bursts.store.typingUntil = async (chat) => {
    const until = await typingUntil(chat);
    if (until !== null && until > clock.now() && !saidWaiting) {
      saidWaiting = true;
      log("library", "note", "2.5 s of quiet, but they're typing: wait");
    }
    return until;
  };

  // ----- what arrives: a real app gets these from a webhook (examples/server.ts) -----
  let received = 0;
  const text = (words: string) => {
    const message: ThreadMessage = { id: `in-${++received}`, from: "them", at: new Date(clock.now()), text: words };
    history.push(message);
    saidWaiting = false;
    log("them", "text", words);
    void bursts.message(CHAT, message);
  };
  const typing = (started: boolean) => {
    log("them", "typing", started ? "typing" : "stopped");
    bursts.typing(CHAT, started);
  };
  const tapback = async (type: string, onText: string) => {
    const on = history.find((m) => m.text === onText)!;
    const message: ThreadMessage = {
      id: `in-${++received}`,
      from: "them",
      at: new Date(clock.now()),
      text: "",
      tapback: { type, on: on.id },
    };
    history.push(message);
    log("them", "tapback", `${EMOJI[type] ?? type} on "${quoteText(on.text, 60)}"`);
    // A tapback is an answer only on a bubble of yours that carries the question itself.
    const asked = pending;
    const answer = asked && canAnswer(on) &&
        answerableBubbles(lastTurn, (t) => mentions(t, [asked.day, asked.time])).includes(on.id)
      ? tapbackAnswer({ type })
      : null;
    if (asked && answer === "yes") {
      booking = `${asked.day} ${asked.time}`;
      pending = null;
      log(
        "library",
        "note",
        `read in code as yes to "${asked.day} ${asked.time}": the booking is moved, with no model call`,
      );
      // A text the app must stand behind is written by code, not by the model.
      await send([`done, ${booking} it is`], `confirm-${message.id}`);
      return;
    }
    // Anything else is the model's to read, with the rest of the thread.
    void bursts.message(CHAT, message);
  };

  // ----- the first conversation: the app starts it, they answer, one turn answers them -----
  const morning: ThreadMessage[] = [];
  let morningSent = 0;
  const sendMorning = (texts: string[], turnId: string) =>
    sendBubbles(texts, {
      channel: {
        sendText(text) {
          log("me", "text", text);
          return Promise.resolve({ id: `am-out-${++morningSent}`, replyTo: null });
        },
        startTyping: () => Promise.resolve(log("me", "typing", "typing")),
      },
      turnId,
      sleep: clock.sleep,
      now: clock.now,
      onSent: (s, text) => void morning.push({ id: s.id, from: "me", at: new Date(clock.now()), text }),
    });
  const morningBursts = new Bursts<ThreadMessage>({
    idOf: (m) => m.id,
    sleep: clock.sleep,
    now: clock.now,
    answer: async (_chat, batch) => {
      log(
        "library",
        "note",
        `quiet: one turn for ${batch.length === 1 ? "1 message" : `all ${batch.length} messages`}`,
      );
      // The dots show while the model writes, as in examples/server.ts.
      log("me", "typing", "typing");
      const result = await takeTurn(morning, batch, {
        create,
        system: "You are Kesto. You text a runner about their training.",
        timeZone: TIME_ZONE,
        now: new Date(clock.now()),
        split: KEEP_STOPS,
      });
      await sendMorning(result.bubbles.map((b) => b.text), "morning-turn-1");
    },
  });
  const early = (seconds: number, fn: () => unknown) => clock.at(MORNING + seconds * 1000, fn);

  early(0, async () => {
    log("library", "scene", "a text the app starts: two lines, two bubbles");
    log("me", "typing", "typing");
    await clock.sleep(THINKS_MS);
    log("library", "writes", MORNING_TEXT);
    const bubbles = splitBubbles(MORNING_TEXT, KEEP_STOPS);
    log("library", "note", `one line, one bubble: ${bubbles.length} lines, ${bubbles.length} bubbles`);
    await sendMorning(bubbles.map((b) => b.text), "morning-text");
  });
  early(7, () => {
    log("library", "scene", "a text starts a wait, then one turn");
    const message: ThreadMessage = {
      id: "am-in-1",
      from: "them",
      at: new Date(clock.now()),
      text: "Sounds good. What shoes should I wear today?",
    };
    morning.push(message);
    log("them", "text", message.text);
    // The read receipt goes out as the text comes in, as in examples/server.ts.
    log("me", "read", "read");
    log("library", "note", "2.5 s of quiet before any reply, in case they send another", { waits: 2.5 });
    void morningBursts.message("morning", message);
  });

  // ----- the second conversation -----
  // Things set for the same moment happen in the order they're listed here.
  const at = (seconds: number, fn: () => unknown) => clock.at(START + seconds * 1000, fn);
  const scene = (seconds: number, title: string) => at(seconds, () => log("library", "scene", title));

  at(0, () => {
    chat = "evening";
    origin = START;
  });
  scene(0, "three texts in a row, then a draft they delete");
  at(0, () => text("hey"));
  at(1.2, () => text("can we move friday's dinner to saturday?"));
  at(3.1, () => text("also what was that ramen place called"));
  at(4.0, () => typing(true));
  at(7.3, () => typing(false));

  scene(15, "a thumbs-up is an answer");
  at(15, () => tapback("like", "saturday works. 7pm at the same place?"));

  scene(24, "sometimes the reply is a tapback");
  at(24, () => text("thanks!!"));

  await clock.run();
  if (booking !== "saturday 7pm") throw new Error(`the demo ended with the booking at ${booking}`);
  return events;
}

// ---------- printing ----------

const CHATS: Record<DemoEvent["chat"], string> = {
  morning: "the conversation in the README's GIF, at 9:41am",
  evening: "another conversation, at 6:02pm: a burst, a thumbs-up and a tapback",
};

export function render(events: DemoEvent[]): string {
  const out: string[] = [];
  const stamp = (at: number) => `${at.toFixed(1).padStart(4)}s`;
  const indent = " ".repeat(13);
  let chat = "";
  for (const e of events) {
    if (e.chat !== chat) out.push("", "", `=== ${CHATS[chat = e.chat]} ===`);
    const head = `${stamp(e.at)}  ${e.who === "library" ? "    " : e.who.padEnd(4)}  `;
    if (e.kind === "scene") out.push("", `-- ${e.text} --`);
    else if (e.kind === "typing" || e.kind === "read") out.push(`${head}(${e.text})`);
    else if (e.kind === "reads") {
      out.push(
        `${indent}the model reads:`,
        ...e.text.split("\n").map((l) => `${indent}  ${l}`),
      );
    } else if (e.kind === "calls") out.push(`${indent}the model calls ${e.text}`);
    else if (e.kind === "writes") {
      out.push(
        `${indent}the model writes:`,
        ...e.text.split("\n").map((l) => `${indent}  ${l}`),
      );
    } else if (e.kind === "note") out.push(`${head}> ${e.text}`);
    else {out.push(
        `${head}${e.text}${e.replyTo ? `\n${indent}  (sent as a reply to "${quoteText(e.replyTo, 60)}")` : ""}`,
      );}
  }
  return out.join("\n").trim() + "\n";
}

if (import.meta.main) {
  const events = await runDemo();
  const json = (await import("node:process")).default.argv.includes("--json");
  console.log(json ? JSON.stringify(events, null, 2) : render(events).trimEnd());
}
