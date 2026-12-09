// examples/agent.ts against a scripted model: the turn loop, with no API call.
import { test } from "node:test";
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import { type CreateMessage, MODEL, takeTurn } from "../examples/agent.ts";
import { TEXTING_GUIDE, type ThreadMessage } from "../mod.ts";

const at = "2026-11-01T12:02:00Z";
const them = (id: string, text: string): ThreadMessage => ({ id, from: "them", at, text });
const batch = [them("L1", "can we do saturday?"), them("L2", "thanks!!")];

type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: unknown };
// A response as the API returns one, as far as the loop reads it.
const response = (stop_reason: string, ...content: Block[]) =>
  ({ stop_reason, content }) as unknown as Anthropic.Message;
const text = (t: string): Block => ({ type: "text", text: t });
const tool = (id: string, input: unknown, name = "react"): Block => ({ type: "tool_use", id, name, input });

// Answers from a script and keeps a copy of each request as it was when it was made.
function scripted(...script: Anthropic.Message[]) {
  const requests: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const create: CreateMessage = (params) => {
    requests.push(structuredClone(params));
    const next = script[requests.length - 1];
    return next ? Promise.resolve(next) : Promise.reject(new Error("the script ran out"));
  };
  return { create, requests };
}
const system = "You are Sam.";
const opts = { system, timeZone: "America/New_York", now: new Date(at) };

test("the thread goes in tagged, the guide goes in the system prompt, and the reply comes out as bubbles", async () => {
  const { create, requests } = scripted(response("end_turn", text("[re:m1] yes, saturday works\nsee you at 7.")));
  const result = await takeTurn([], batch, { ...opts, create, react: () => Promise.resolve() });
  assert.deepEqual(result.bubbles, [{ text: "yes, saturday works", re: "m1" }, { text: "see you at 7", re: null }]);
  assert.deepEqual([...result.tags.keys()], ["m1", "m2"]);
  assert.equal(result.stop, "end_turn");
  const [request] = requests;
  assert.equal(request.model, MODEL);
  assert.equal(request.system, `${system}\n\n${TEXTING_GUIDE}`);
  assert.deepEqual(request.messages, [
    { role: "user", content: "[m1] [Sun 7:02am] can we do saturday?\n[m2] [Sun 7:02am] thanks!!" },
  ]);
  assert.deepEqual(request.tools?.map((t) => ("name" in t ? t.name : "")), ["react"]);
});

test("a tapback as the whole reply: the tool call is checked, sent, answered, and nothing is texted", async () => {
  const { create, requests } = scripted(
    response("tool_use", tool("call_1", { reaction: "love" })),
    response("end_turn", text("<silent/>")),
  );
  const sent: [string, string][] = [];
  const result = await takeTurn([], batch, {
    ...opts,
    create,
    react: (id, reaction) => {
      sent.push([id, reaction]);
      return Promise.resolve();
    },
  });
  assert.deepEqual(sent, [["L2", "love"]], "their latest message, by the provider's id");
  assert.deepEqual(result.reacted, [{ id: "L2", reaction: "love" }]);
  assert.deepEqual(result.bubbles, []);
  // the second request carries the model's call and its result, as the API wants them
  assert.deepEqual(requests[1].messages.slice(1), [
    { role: "assistant", content: [tool("call_1", { reaction: "love" })] },
    {
      role: "user",
      content: [{
        type: "tool_result",
        tool_use_id: "call_1",
        content:
          "Done: they see your love on that message. Words written beside a tool call are not sent: say anything you want to say in your reply now, or reply <silent/>.",
      }],
    },
  ]);
});

test("a tag the model made up, or a tapback it isn't allowed, is refused in code and never sent", async () => {
  const { create, requests } = scripted(
    response("tool_use", tool("a", { reaction: "like", message: "m9" }), tool("b", { reaction: "dislike" })),
    response("end_turn", text("ok")),
  );
  let sent = 0;
  const result = await takeTurn([], batch, { ...opts, create, react: () => Promise.resolve(void sent++) });
  assert.equal(sent, 0);
  assert.deepEqual(result.reacted, []);
  assert.deepEqual(result.bubbles, [{ text: "ok", re: null }]);
  const results = requests[1].messages.at(-1)!.content as Anthropic.ToolResultBlockParam[];
  assert.deepEqual(results.map((r) => [r.tool_use_id, r.is_error]), [["a", true], ["b", true]]);
  assert.match(String(results[0].content), /no message is tagged m9\. The tags are m1, m2/);
  assert.match(String(results[1].content), /must be one of love, like, emphasize/);
});

test("a tapback the provider refuses is an error result for the model, without the provider's words", async () => {
  const { create, requests } = scripted(
    response("tool_use", tool("a", { reaction: "like" })),
    response("end_turn", text("got it")),
  );
  const result = await takeTurn([], batch, {
    ...opts,
    create,
    react: () => Promise.reject(new Error("403 internal detail from the provider")),
  });
  assert.deepEqual(result.reacted, []);
  assert.deepEqual(result.bubbles, [{ text: "got it", re: null }]);
  const [toolResult] = requests[1].messages.at(-1)!.content as Anthropic.ToolResultBlockParam[];
  assert.equal(toolResult.is_error, true);
  assert.ok(!String(toolResult.content).includes("internal detail"));
});

test("without a way to send tapbacks the model isn't offered the tool, told about it, or obeyed if it calls it", async () => {
  const { create, requests } = scripted(
    response("tool_use", tool("a", { reaction: "like" })),
    response("end_turn", text("hi")),
  );
  const result = await takeTurn([], batch, { ...opts, create });
  assert.equal(requests[0].tools, undefined);
  assert.ok(!String(requests[0].system).includes("react tool"));
  const [toolResult] = requests[1].messages.at(-1)!.content as Anthropic.ToolResultBlockParam[];
  assert.equal(toolResult.is_error, true);
  assert.deepEqual(result.bubbles, [{ text: "hi", re: null }]);
});

test("a refusal, or a reply cut off at the token limit or the context window, sends nothing and runs none of its tools", async () => {
  for (const stop of ["refusal", "max_tokens", "model_context_window_exceeded"]) {
    const { create, requests } = scripted(response(stop, text("half a sen"), tool("a", { reaction: "like" })));
    let sent = 0;
    const result = await takeTurn([], batch, { ...opts, create, react: () => Promise.resolve(void sent++) });
    assert.deepEqual(result.bubbles, [], stop);
    assert.equal(result.stop, stop);
    assert.equal(sent, 0, stop);
    assert.equal(requests.length, 1);
  }
});

test("a paused turn is handed back as it is and carries on", async () => {
  const { create, requests } = scripted(response("pause_turn", text("thinking")), response("end_turn", text("done")));
  const result = await takeTurn([], batch, { ...opts, create });
  assert.deepEqual(result.bubbles, [{ text: "done", re: null }]);
  assert.deepEqual(requests[1].messages.at(-1), { role: "assistant", content: [text("thinking")] });
});

test("a model that never stops calling tools is stopped after four requests, with nothing sent", async () => {
  const again = response("tool_use", tool("a", { reaction: "like" }));
  const { create, requests } = scripted(again, again, again, again, again, again);
  let sent = 0;
  const result = await takeTurn([], batch, { ...opts, create, react: () => Promise.resolve(void sent++) });
  assert.equal(requests.length, 4);
  assert.equal(result.stop, "too_many_requests");
  assert.deepEqual(result.bubbles, []);
  // the fourth request asked for words only, so the tool call that came back anyway isn't run
  assert.deepEqual(requests.map((r) => r.tool_choice), [undefined, undefined, undefined, { type: "none" }]);
  assert.equal(sent, 3);
});

test("the last request asks for words only, so a turn that used every request still ends in a reply", async () => {
  const again = response("tool_use", tool("a", { reaction: "like" }));
  const { create, requests } = scripted(again, again, again, response("end_turn", text("see you saturday")));
  const result = await takeTurn([], batch, { ...opts, create, react: () => Promise.resolve() });
  assert.deepEqual(requests[3].tool_choice, { type: "none" });
  assert.deepEqual(result.bubbles, [{ text: "see you saturday", re: null }]);
  assert.equal(result.stop, "end_turn");
});

test("what an app asks of the splitter reaches it: a final full stop stays when it says keep", async () => {
  const reply = response("end_turn", text("see you saturday.\nbring the map."));
  const usual = await takeTurn([], batch, { ...opts, create: scripted(reply).create });
  assert.deepEqual(usual.bubbles.map((b) => b.text), ["see you saturday", "bring the map"]);
  const kept = await takeTurn([], batch, { ...opts, create: scripted(reply).create, split: { finalStop: "keep" } });
  assert.deepEqual(kept.bubbles.map((b) => b.text), ["see you saturday.", "bring the map."]);
});

test("a tool of yours named like the tapback tool is an error with `react` set, and yours without it", async () => {
  const definition: Anthropic.Tool = { name: "react", description: "mine", input_schema: { type: "object" } };
  const ran: unknown[] = [];
  const mine = { definition, run: (input: unknown) => (ran.push(input), 42 as unknown as string) };
  const both = takeTurn([], batch, {
    ...opts,
    create: scripted().create,
    react: () => Promise.resolve(),
    tools: [mine],
  });
  await assert.rejects(both, /named "react"/);
  const { create, requests } = scripted(
    response("tool_use", tool("a", { how: "loudly" })),
    response("end_turn", text("done")),
  );
  await takeTurn([], batch, { ...opts, create, tools: [mine] });
  assert.deepEqual(requests[0].tools?.map((t) => ("name" in t ? t.name : "")), ["react"]);
  assert.deepEqual(ran, [{ how: "loudly" }]);
  // and what a tool returns reaches the API as text, whatever it was
  const results = requests[1].messages.at(-1)!.content as Anthropic.ToolResultBlockParam[];
  assert.deepEqual(results.map((r) => r.content), ["42"]);
});

test("what the model wrote before a tool call isn't the reply; its last response is", async () => {
  const { create } = scripted(
    response("tool_use", text("I'll like that first"), tool("a", { reaction: "like" })),
    response("end_turn", text("see you saturday")),
  );
  const result = await takeTurn([], batch, { ...opts, create, react: () => Promise.resolve() });
  assert.deepEqual(result.bubbles, [{ text: "see you saturday", re: null }]);
});

test("an error from the API is the caller's to handle: it isn't swallowed", async () => {
  const create: CreateMessage = () => Promise.reject(new Error("529 overloaded"));
  await assert.rejects(takeTurn([], batch, { ...opts, create }), /529 overloaded/);
});

test("a tool of your own is offered beside the tapback, run with the model's input, and answered", async () => {
  const { create, requests } = scripted(
    response("tool_use", tool("a", { day: "saturday" }, "propose"), tool("b", {}, "boom"), tool("c", {}, "nope")),
    response("end_turn", text("saturday then?")),
  );
  const seen: unknown[] = [];
  const definition = (name: string): Anthropic.Tool => ({ name, description: name, input_schema: { type: "object" } });
  const result = await takeTurn([], batch, {
    ...opts,
    create,
    react: () => Promise.resolve(),
    tools: [
      { definition: definition("propose"), run: (input) => (seen.push(input), "Proposed.") },
      {
        definition: definition("boom"),
        run: () => {
          throw new Error("database password is hunter2");
        },
      },
    ],
  });
  assert.deepEqual(requests[0].tools?.map((t) => ("name" in t ? t.name : "")), ["react", "propose", "boom"]);
  assert.deepEqual(seen, [{ day: "saturday" }]);
  const results = requests[1].messages.at(-1)!.content as Anthropic.ToolResultBlockParam[];
  assert.deepEqual(results.map((r) => [r.tool_use_id, r.content, r.is_error ?? false]), [
    ["a", "Proposed.", false],
    ["b", "Error: boom failed.", true], // what it threw stays out of the model's sight
    ["c", "Error: there is no tool called nope.", true],
  ]);
  assert.deepEqual(result.bubbles, [{ text: "saturday then?", re: null }]);
});
