// Text with it in your terminal: no phone number, no webhook, only a Claude API key.
//
//   ANTHROPIC_API_KEY=...  deno task chat      (or: npm run chat)
//
// Each line you enter is a text. Send a few quickly and they're answered as one burst; start
// typing the next and the answer waits. "/like", "/love" or "/dislike" puts that tapback on its
// last text. Ctrl-D ends it.
//
// The terminal is the provider here: `print` is where a text goes out. The rest makes the same
// calls as examples/server.ts (without its opt-out branch: a terminal can't opt out), and
// tests/chat.test.ts runs it with a scripted model.
import {
  Bursts,
  type Channel,
  errorName,
  quoteText,
  sendBubbles,
  TAPBACKS,
  type ThreadMessage,
  threadPlan,
} from "../mod.ts";
import { type CreateMessage, takeTurn } from "./agent.ts";

export interface ChatDeps {
  create: CreateMessage;
  print: (line: string) => void;
  system?: string;
  timeZone?: string;
  // For tests.
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const CHAT = "terminal";
const SYSTEM =
  "You are a friendly assistant that someone is texting with. You are an AI, and you say so when asked. You can't do anything outside this conversation.";

export function startChat(deps: ChatDeps) {
  const now = deps.now ?? Date.now;
  const history: ThreadMessage[] = [];
  const textOf = (id: string) => history.find((m) => m.id === id)?.text ?? "";
  let ids = 0;

  const channel: Channel = {
    sendText(text, _key, replyTo) {
      const id = `out-${++ids}`;
      history.push({ id, from: "me", at: new Date(now()), text });
      const re = replyTo ? `  (replying to "${quoteText(textOf(replyTo.messageId), 40)}")` : "";
      for (const [i, line] of text.split("\n").entries()) {
        deps.print(`${i === 0 ? "  < " : "    "}${line}${i === 0 ? re : ""}`);
      }
      return Promise.resolve({ id, replyTo });
    },
  };

  const bursts: Bursts<ThreadMessage> = new Bursts<ThreadMessage>({
    idOf: (m) => m.id,
    sleep: deps.sleep,
    now: deps.now,
    // In a terminal there's no "stopped typing": a key press counts for four seconds.
    typingHoldMs: 4000,
    onError: (_chat, _batch, e) => deps.print(`  ! that turn failed (${errorName(e)})`),
    answer: async (_chat, batch) => {
      const result = await takeTurn(history, batch, {
        create: deps.create,
        system: deps.system ?? SYSTEM,
        timeZone: deps.timeZone,
        now: new Date(now()),
        react: (id, reaction) => {
          history.push({
            id: `tapback-${++ids}`,
            from: "me",
            at: new Date(now()),
            text: "",
            tapback: { type: reaction, on: id },
          });
          deps.print(`  < [${reaction}] on "${quoteText(textOf(id), 40)}"`);
          return Promise.resolve();
        },
      });
      const newer = async () => (await bursts.store.unanswered(CHAT)).some((m) => !m.tapback && !batch.includes(m));
      const plan = threadPlan(result.bubbles, result.tags, {}, newer);
      await sendBubbles(plan.texts, {
        channel,
        turnId: `turn:${batch[batch.length - 1].id}`,
        replyTo: plan.replyTo,
        sleep: deps.sleep,
        now: deps.now,
      });
    },
  });

  return {
    history,
    // A key was pressed: they're typing.
    typing: () => bursts.typing(CHAT, true),
    // A line was entered. Resolves when it has been answered or handed to a newer line's wait.
    line(entered: string): Promise<void> {
      const words = entered.trim();
      if (!words) return Promise.resolve();
      const tapback = /^\/(\w+)$/.exec(words)?.[1].toLowerCase();
      if (tapback) {
        const last = history.findLast((m) => m.from === "me" && !m.tapback);
        if (!(TAPBACKS as readonly string[]).includes(tapback) || !last) {
          deps.print(`  ! a tapback is one of ${TAPBACKS.map((t) => `/${t}`).join(" ")}, and needs a text to go on`);
          return Promise.resolve();
        }
        const message: ThreadMessage = {
          id: `in-${++ids}`,
          from: "them",
          at: new Date(now()),
          text: "",
          tapback: { type: tapback, on: last.id },
        };
        history.push(message);
        return bursts.message(CHAT, message);
      }
      const message: ThreadMessage = { id: `in-${++ids}`, from: "them", at: new Date(now()), text: words };
      history.push(message);
      return bursts.message(CHAT, message);
    },
  };
}

if (import.meta.main) {
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const readline = await import("node:readline");
  const { stdin, stdout, env, exit } = (await import("node:process")).default;
  if (!env.ANTHROPIC_API_KEY) {
    console.error("Set ANTHROPIC_API_KEY to chat. (deno task demo needs no key.)");
    exit(1);
  }
  const anthropic = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });

  const rl = readline.createInterface({ input: stdin, output: stdout, prompt: "> " });
  const chat = startChat({
    create: (params) => anthropic.messages.create(params),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    // Print above the line being typed, then put the prompt back.
    print: (line) => {
      readline.clearLine(stdout, 0);
      readline.cursorTo(stdout, 0);
      stdout.write(`${line}\n`);
      rl.prompt(true);
    },
  });
  stdin.on("keypress", (_text: string, key: { name?: string } | undefined) => {
    if (key?.name !== "return" && key?.name !== "enter") chat.typing();
  });
  const waiting = new Set<Promise<void>>();
  rl.on("line", (entered) => {
    const done = chat.line(entered).finally(() => waiting.delete(done));
    waiting.add(done);
    rl.prompt();
  });
  // Ctrl-D: let the turns in flight finish, then leave.
  rl.on("close", () => void Promise.all(waiting).then(() => stdout.write("\n")));
  console.log('text it. "/like" puts a tapback on its last text; ctrl-d ends it.');
  rl.prompt();
}
