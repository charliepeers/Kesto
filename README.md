# Kesto

**The texting layer for an iMessage agent: bubbles, bursts, tapbacks and threads.**

![A phone showing an iMessage conversation, and beside it what the library did behind each message: the model's two lines go out as two bubbles with typing dots between them; then a text from the other person starts a 2.5-second wait, and one turn answers it](docs/demo.gif)

A chat model answers a message. A person texts: a few short messages in a row, a thumbs-up that means yes, a reply
pinned to the question it answers, and nothing at all while the other person is still typing. Kesto is the code between
a model and an iMessage API that makes an agent do the second.

- **Bubbles.** One line of the model's reply is one message bubble; list lines and a `<group>` stay together, and a
  reply is six bubbles at most. Markdown, stray tags and copied labels come out; "keep it <z2 for the first half, >z3
  only on the hills" stays whole.
- **Bursts.** A message starts a wait, not a reply: 2.5 s of quiet, then for as long as they're typing (15 s more at
  most), then one turn for everything they sent. One turn at a time per chat.
- **Tapbacks.** A thumbs-up on the question you asked can be read as a yes in code, with no model call (`tapbackAnswer`;
  `examples/demo.ts` has the wiring). The model can answer with a tapback of its own, through a tool whose input is
  checked before anything is sent.
- **Threads.** A bubble that answers an older message goes out as a reply to that message. The rest are sent normally,
  unless they wrote inside a thread or texted again while the answer was going out.

The core (`src/`, seven files) is TypeScript with no dependencies and no build step, and runs on Deno, Node and Bun. One
adapter, for [Linq](https://linqapp.com), brings the library's only dependency: Linq's SDK. The examples also use
Anthropic's SDK, and the tests a package that signs webhooks.

## Run it

```sh
git clone https://github.com/charliepeers/Kesto.git && cd Kesto
deno task demo    # the conversation in the GIF and a second one, as text. No keys, no accounts.
deno task test    # 225 tests
```

That needs [Deno](https://deno.com) 2 (checked on 2.9). With Node 22.18 or later on the 22 line, or 24.2 or later,
`node examples/demo.ts` runs with nothing installed, and `npm install && npm test` runs the same tests. With Bun:
`bun install && bun test tests/`.

To text with a real model in your terminal, set `ANTHROPIC_API_KEY` and run `deno task chat` (`examples/chat.ts`). For
the real thing, `deno task serve` takes Linq webhooks and answers over iMessage (`examples/server.ts`).

<details>
<summary>What <code>deno task demo</code> prints</summary>

```text
=== the conversation in the README's GIF, at 9:41am ===

-- a text the app starts: two lines, two bubbles --
 0.0s  me    (typing)
             the model writes:
               Good morning, Charlie. You slept 7 hours and 3 minutes with good deep sleep. Your HRV is 62 and your resting heart rate is 48, both right at your usual.
               Today, the plan is a 45-⁠minute run in zone 2.
 1.2s        > one line, one bubble: 2 lines, 2 bubbles
 1.2s  me    Good morning, Charlie. You slept 7 hours and 3 minutes with good deep sleep. Your HRV is 62 and your resting heart rate is 48, both right at your usual.
 1.2s  me    (typing)
 2.8s  me    Today, the plan is a 45-⁠minute run in zone 2.

-- a text starts a wait, then one turn --
 7.0s  them  Sounds good. What shoes should I wear today?
 7.0s  me    (read)
 7.0s        > 2.5 s of quiet before any reply, in case they send another
 9.5s        > quiet: one turn for 1 message
 9.5s  me    (typing)
             the model reads:
               [m1] [Fri 9:41am] Sounds good. What shoes should I wear today?
             the model writes:
               Wear your Superblast. It’s a zone 2 run, so save the race shoes for Thursday’s 800s.
10.7s  me    Wear your Superblast. It’s a zone 2 run, so save the race shoes for Thursday’s 800s.


=== another conversation, at 6:02pm: a burst, a thumbs-up and a tapback ===

-- three texts in a row, then a draft they delete --
 0.0s  them  hey
 1.2s  them  can we move friday's dinner to saturday?
 3.1s  them  also what was that ramen place called
 4.0s  them  (typing)
 5.6s        > 2.5 s of quiet, but they're typing: wait
 7.3s  them  (stopped)
 7.6s        > one turn for all 3 messages
             the model reads:
               [m1] [Fri 6:02pm] hey
               [m2] [Fri 6:02pm] can we move friday's dinner to saturday?
               [m3] [Fri 6:02pm] also what was that ramen place called
             the model calls propose_move({"day":"saturday","time":"7pm"})
             the model writes:
               [re:m2] saturday works. 7pm at the same place?
               it was menya, on 4th.
 7.6s  me    saturday works. 7pm at the same place?
               (sent as a reply to "can we move friday's dinner to saturday?")
 7.6s  me    (typing)
 8.5s  me    it was menya, on 4th

-- a thumbs-up is an answer --
15.0s  them  👍 on "saturday works. 7pm at the same place?"
15.0s        > read in code as yes to "saturday 7pm": the booking is moved, with no model call
15.0s  me    done, saturday 7pm it is

-- sometimes the reply is a tapback --
24.0s  them  thanks!!
26.5s        > one turn for 1 message
             the model reads:
               [m1] [Fri 6:02pm] thanks!!
             the model calls react({"reaction":"love"})
26.5s  me    ❤️ on "thanks!!"
             the model writes:
               <silent/>
26.5s        > nothing is texted
```

The model is canned: the first conversation's opening text is a constant and the five responses after it are scripted.
In the first conversation, what the model writes takes a scripted 1.2 s to arrive, both times. The incoming texts are
scripted, the provider is a stub and the clock is fake. Everything between them is the library and `examples/agent.ts`.
The read receipt, and the typing dots that show while the model writes, are the demo's own wiring, done the way
`examples/server.ts` does it. `tests/demo.test.ts` fails if this output changes.

The GIF is the first conversation's event log, drawn at the speed it happened by `docs/record/`. What is said, and when,
comes from the log. The player adds what a log doesn't hold: their text being typed into the message field before it
arrives, "Delivered" for a moment before "Read", the word "Today" over the conversation, and the way a bubble moves into
place. The phone is drawn in CSS. It isn't a recording of an iPhone, and nothing in it went over iMessage.

</details>

## Use it

This repository isn't published to npm or JSR. Clone it, or copy `src/` into your project, and import by path.
(Installed under `node_modules` it wouldn't load on Node, which doesn't strip types there.) Copied in, it brings its
[license](#license) with it.

The whole pipeline for one chat, with any model (`examples/minimal.ts`):

```ts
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
```

The model learns the tags, the bracketed notes and its own reply format from `textingGuide()`: a piece of system prompt
that ships with the code that reads it.

| The model reads                                                        | The model writes                                         |
| ---------------------------------------------------------------------- | -------------------------------------------------------- |
| `[m1] [Sun 7:02am] hey`: their new messages, tagged and timed          | one line per bubble                                      |
| `[Sun 7:02am; tapback: like on "saturday at 7?"]`: a tapback of theirs | `<group>` and `</group>` around lines that stay together |
| `[m2] [Sun 7:02am; replying to your message: "saturday at 7?"] yes`    | `[re:m1]` to start a bubble that answers `m1`            |
| `>` and a space before each further line of one message                | `<silent/>` to send nothing                              |

`examples/agent.ts` is the same turn on Claude, with a tool loop for tapbacks and for tools of your own.

## How it fits together

```text
 provider webhook
        |
        v
 adapters/linq.ts    verify the signature, read the event
        |   message, tapback or typing signal
        v
 src/bursts.ts       wait until they've stopped; one turn at a time per chat
        |   the batch
        v
 src/transcript.ts   the thread as the model reads it: tags, times, tapbacks, replies
        |
        +----------->  your model, told the format by src/guide.ts
        |                              |
        v                              |  its reply
 src/bubbles.ts      reply -> bubbles  <+
        v
 src/threads.ts      which bubble is a reply to which message
        v
 src/send.ts         one at a time: typing dots, a pause, an idempotency key each
        v
 adapters/linq.ts    one retry, same key; unthreaded if Linq refuses the thread; stop on an opt-out

 src/tapbacks.ts     theirs: yes, no, or not an answer, decided in code
                     the model's: a tool call, checked before it's sent
```

Everything that waits takes `sleep` and `now` as options, and `testing.ts` has a clock to pass them: the tests for a
15-second wait run in milliseconds and give the same result every time.

## Decisions, and the tests that hold each

- **Strip what reads as markup, and leave a comparison alone.** A stripper that takes any `<word ... >` for a tag turns
  "keep it <z2 for the first half, >z3 only on the hills" into "keep it z3 only on the hills": the opposite instruction.
  One that takes any pair of `**` for bold turns "2**10 is 1024 and 2**8 is 256" into "210 is 1024 and 28 is 256".
  Tests: _a comparison written with < and > is not taken for a tag, one-letter names included_, and _marks inside a word
  or a number are what was written: exponents, file names and links keep them_.
- **Only the app starts a line, and its notes sit inside its own bracket.** Every line after the first of a message of
  theirs is marked, and what the app says about a message (that it's a reply, that a photo came with it) is inside the
  bracket that holds the time. A pasted "[m2] ..." or a typed "replying to your message" can't come out the same as the
  real thing. Tests: _only the app starts a line in a user turn: a message that forges a tag or a tapback reads as one
  message_, and _what the app says about a message sits inside the time's bracket, where nothing they type can be_.
- **A tapback answers the bubble that carries the proposal, or nothing.** A like on "how did you sleep?" isn't a yes to
  the plan in the bubble above it, and a like on an address isn't one either. Tests: _a like on a question about
  something else, or on one that names nothing, decides nothing_, and _a multi-line bubble that isn't the proposal
  decides nothing: a like on an address is not a yes_.
- **A tool's input is text a model wrote.** A tag it made up, or a tapback you didn't allow, is refused in code. By
  default the model can send love, like and emphasize, and nothing that reads as a jab. Tests: _a tool input is text a
  model wrote: anything off is refused, with an error that says what is accepted_, and _a tag the model made up, or a
  tapback it isn't allowed, is refused in code and never sent_.
- **A retry is the same request.** Each bubble has its own idempotency key, which Linq's API takes "to prevent duplicate
  sends". A failed send is retried once under that key, and goes out under a second key only when Linq refused the first
  request outright. Tests: _a network error or a 5xx is retried once, under the same key, so the retry can't send
  twice_, and _a threaded reply that fails twice with a server error is not sent a third time: it may have gone out_.
- **One turn at a time, held by a lease.** The lock on a chat runs out on its own (120 s), so a crashed turn can't hold
  a chat forever, and a running turn renews it, so a slow one isn't overtaken. A turn that never ends is renewed for 15
  minutes and no longer. Tests: _a turn that outlives its lock is still the only one: the lock is renewed while it
  runs_, and _a turn that never ends can't hold its chat for good: after 15 minutes its lock is left to run out_.
- **Their words don't go in a log.** The lines this code logs carry ids, counts, statuses and an error's class, never
  its message: an error can quote the text it failed on. Tests: _the default error line names the error's class and the
  count, never its message or theirs_, and _a refusal names the error's class and the signature headers that arrived,
  never what was in them_.
- **The prompt and the parser ship together.** Tests: _the example the guide shows is split exactly as the guide says_,
  and _what the guide says the thread looks like is what the thread looks like_.

## Limits

- One-to-one chats. The adapter marks a group message (`group: true`) and the example server ignores it. A tapback or a
  typing event doesn't say whether its chat is a group (Linq's payload carries only the chat's id), so the example
  server acts on those only in a chat it already has a conversation in.
- A signature doesn't stop a replay inside five minutes. `verifyWebhook` refuses a delivery more than five minutes old;
  the same delivery sent again sooner is stopped by remembering event ids, which the example server does in memory and a
  deployment has to do in its database.
- One adapter. Another provider needs a `Channel` (`src/send.ts`): a method that sends a text, and optionally one for
  the typing dots.
- What the adapter says about Linq comes from the docs inside Linq's SDK, not from a run against Linq: its tests talk to
  a server they start on 127.0.0.1. Where it's a reading of those docs (which answers mean "this chat can't thread"),
  the code says so.
- `Bursts` keeps its state in memory, which suits one process. On serverless you write a `BurstStore` (`src/bursts.ts`)
  over your database; none ships here. With a store of your own, a turn whose lock renewals fail for longer than the
  lease can be overtaken by a second one.
- The examples keep conversations in memory, so a restart forgets them.
- Attachments are counted, not read.
- What they do to a message afterwards isn't followed. The adapter reads a message when it arrives and a tapback when
  it's put on (a changed tapback is a new one); an edit, or a tapback taken off again, is not read, so the agent has
  what was first sent.
- A reply is read up to 20,000 characters. What comes after the last whole line before that is dropped.
- `links: "strip"` can't tell a link from a name spelled like one: "socket.io" and "ASP.NET" go too.
- The tests script the model and the provider: nothing in this repository calls a live API when it's tested. How closely
  a given model follows the guide is yours to measure.
- It's written for texting in English. The transcript's timestamps are English ("Sun 7:02am"), two bubbles folded into
  one are joined with a Latin full stop, and `mentions` counts words, which a script written without spaces doesn't
  have. A question is recognised by "?", "？" or "؟".

## Security

How to report a problem, what the library defends and what it leaves to you: [SECURITY.md](SECURITY.md).

## License

Copyright (C) 2026 Charlie Peers.

Kesto is free software under the [GNU Affero General Public License, version 3](LICENSE): you may run it, change it and
share it on that license's terms. If you change it and let people use your version over a network, section 13 asks you
to offer them your version's source. It comes with no warranty.
