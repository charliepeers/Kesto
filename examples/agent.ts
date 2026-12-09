// One turn of an iMessage agent on Claude: the thread goes in, bubbles come out, and a tapback
// the model asks for is checked in code before it's sent.
//
// This is the whole "agent": the library does the texting, Claude does the talking. The API
// call comes in as a function (`create`), so tests/agent.test.ts runs this file against a
// scripted model, and you can put your own client, retries or logging behind it:
//
//   const client = new Anthropic();   // reads ANTHROPIC_API_KEY
//   const result = await takeTurn(history, batch, {
//     create: (params) => client.messages.create(params),
//     system: "You are Sam, a friend who is good at planning dinners.",
//   });
import type Anthropic from "@anthropic-ai/sdk";
import {
  type Bubble,
  REACT_TOOL,
  reactTarget,
  renderThread,
  splitBubbles,
  type SplitOptions,
  type Tagged,
  type Tapback,
  textingGuide,
  type ThreadMessage,
} from "../mod.ts";

export const MODEL = "claude-opus-5-5";
// A reply is a few short texts, so effort is set low to keep the wait short. The token limit
// is far above what a text needs; a reply that hits it anyway is dropped, not sent cut off.
const MAX_TOKENS = 16_000;
// A turn is one reply, with a tapback or two on the way: a model still calling tools after
// this many requests is going in circles. The last of them asks for words only (tool_choice
// "none"), so a turn that used every request still ends in a reply.
const MAX_REQUESTS = 4;

export type CreateMessage = (params: Anthropic.MessageCreateParamsNonStreaming) => Promise<Anthropic.Message>;

// A tool of your own. `run` gets the model's input as it wrote it: check it before you act on
// it. What it returns is what the model is told; if it throws, the model is told it failed.
// With `react` set, the name "react" is the tapback tool's, and a tool of yours can't have it.
export interface AppTool {
  definition: Anthropic.Tool;
  run: (input: unknown) => Promise<string> | string;
}

export interface TurnOptions {
  create: CreateMessage;
  // Who the agent is and what it may do. The texting format is added after it (textingGuide).
  system: string;
  timeZone?: string;
  now?: Date;
  // Put a tapback on one of their messages (Linq.react). Without it the model isn't offered the
  // tool, or told about it.
  react?: (messageId: string, reaction: Tapback) => Promise<void>;
  // Your own tools, beside the tapback.
  tools?: AppTool[];
  // What you want of the splitter: `finalStop: "keep"` for an agent whose texts end in full
  // stops, `links: "strip"` for one that must not send a link.
  split?: SplitOptions;
}

export interface TurnResult {
  // What to send: hand it to planThreads or threadPlan, then sendBubbles. Empty means send
  // nothing (the model chose silence, or the turn didn't finish cleanly: see `stop`).
  bubbles: Bubble[];
  // The batch's tags, for planThreads.
  tags: Map<string, Tagged>;
  // The tapbacks that went out during the turn.
  reacted: { id: string; reaction: Tapback }[];
  // How the turn ended: the API's stop reason, or "too_many_requests" for the limit above.
  stop: string;
}

export async function takeTurn(history: ThreadMessage[], batch: ThreadMessage[], o: TurnOptions): Promise<TurnResult> {
  const { turns, tags } = renderThread(history, batch, { timeZone: o.timeZone, now: o.now });
  const messages: Anthropic.MessageParam[] = turns.map((t) => ({ role: t.role, content: t.content }));
  const own = o.tools ?? [];
  if (o.react && own.some((t) => t.definition.name === REACT_TOOL.name)) {
    throw new Error(`a tool of yours is named "${REACT_TOOL.name}", which is the tapback tool: rename it`);
  }
  const tools: Anthropic.Tool[] = [...(o.react ? [REACT_TOOL] : []), ...own.map((t) => t.definition)];
  const system = `${o.system}\n\n${textingGuide({ tapbacks: !!o.react })}`;
  const reacted: TurnResult["reacted"] = [];
  const nothing = (stop: string): TurnResult => ({ bubbles: [], tags, reacted, stop });

  for (let request = 0; request < MAX_REQUESTS; request++) {
    const last = request === MAX_REQUESTS - 1;
    const response = await o.create({
      model: MODEL,
      max_tokens: MAX_TOKENS,
      thinking: { type: "adaptive" },
      output_config: { effort: "low" },
      system,
      ...(tools.length ? { tools } : {}),
      ...(tools.length && last ? { tool_choice: { type: "none" as const } } : {}),
      messages,
    });
    const stop = response.stop_reason ?? "unknown";

    // The server paused a long turn: hand it back as it is and it carries on.
    if (stop === "pause_turn") {
      messages.push({ role: "assistant", content: response.content });
      continue;
    }
    // A refusal can stop mid-sentence or mid-tool-call, and a reply cut off at the token limit
    // or at the end of the context window is half a reply: none is sent, and none of that
    // response's tools run.
    if (stop === "refusal" || stop === "max_tokens" || stop === "model_context_window_exceeded") {
      return nothing(stop);
    }

    const calls = response.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
    // Asked for words only and answered with a tool call anyway: nothing of it is run.
    if (calls.length > 0 && last) break;
    if (calls.length === 0) {
      // The reply is the text of the model's last response. What it wrote before a tool call
      // was said to itself on the way there, and each tapback's result tells it so.
      const text = response.content.filter((b): b is Anthropic.TextBlock => b.type === "text").map((b) => b.text);
      return { bubbles: splitBubbles(text.join("\n"), o.split), tags, reacted, stop };
    }

    messages.push({ role: "assistant", content: response.content });
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const call of calls) {
      const answer = (content: string, failed = false) =>
        results.push({ type: "tool_result", tool_use_id: call.id, content, ...(failed ? { is_error: true } : {}) });
      const mine = own.find((t) => t.definition.name === call.name);
      if (mine) {
        try {
          answer(String(await mine.run(call.input)));
        } catch {
          answer(`Error: ${call.name} failed.`, true);
        }
        continue;
      }
      if (call.name !== REACT_TOOL.name || !o.react) {
        answer(`Error: there is no tool called ${call.name}.`, true);
        continue;
      }
      // The input is text a model wrote: checked here, so a tag it made up or a tapback that
      // isn't allowed never reaches the provider.
      const target = reactTarget(call.input, tags);
      if (!target.ok) {
        answer(target.error, true);
        continue;
      }
      try {
        await o.react(target.id, target.reaction);
        reacted.push({ id: target.id, reaction: target.reaction });
        answer(
          `Done: they see your ${target.reaction} on that message. Words written beside a tool call are not sent: say anything you want to say in your reply now, or reply <silent/>.`,
        );
      } catch {
        // Not the error's text: a provider's message is not for the model to repeat to them.
        answer("Error: the tapback didn't go through. Reply in words instead.", true);
      }
    }
    messages.push({ role: "user", content: results });
  }
  return nothing("too_many_requests");
}
