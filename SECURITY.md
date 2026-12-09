# Security

## Reporting a problem

Please report a vulnerability privately, through GitHub: on this repository's **Security** tab, choose **Report a
vulnerability**. Don't open a public issue for it.

Say what you found and how to reproduce it. A failing test is the best report there is.

## What this library defends, and where

Each line names where it's handled and the tests that hold it. `deno task test` runs them all.

- **A forged webhook, or a captured one replayed more than five minutes later.** `verifyWebhook` in `adapters/linq.ts`.
  In `tests/linq.test.ts`: _a changed body, another secret, another id or a missing header is refused_, and _a delivery
  more than five minutes old is refused, and one from inside five minutes is not_.
- **A signed payload with an unexpected shape.** `parseEvent` in `adapters/linq.ts`. In `tests/linq.test.ts`: _a
  signature says who sent it, not that it has the shape you expect: odd payloads are null, never a throw_.
- **A message typed to look like a tagged message, a tapback or one of the app's notes.** `renderThread` in
  `src/transcript.ts`: it can't start a line or sit inside the app's bracket, so it never comes out the same as the real
  thing. In `tests/transcript.test.ts`: _only the app starts a line in a user turn: a message that forges a tag or a
  tapback reads as one message_, _what the app says about a message sits inside the time's bracket, where nothing they
  type can be_, and _a quote inside the app's bracket can't close it, whatever the quoted message holds_.
- **A model that names a message that doesn't exist, or a tapback you didn't allow.** `reactTarget` in
  `src/tapbacks.ts`. In `tests/tapbacks.test.ts`: _a tool input is text a model wrote: anything off is refused, with an
  error that says what is accepted_. In `tests/agent.test.ts`: _a tag the model made up, or a tapback it isn't allowed,
  is refused in code and never sent_.
- **A retry that sends the same text twice.** `sendBubbles` in `src/send.ts` gives each bubble one idempotency key, and
  `sendText` in `adapters/linq.ts` retries under that key only. This holds as far as the provider honours the key. In
  `tests/send.test.ts`: _each bubble has its own idempotency key, the same on a retry of the turn_. In
  `tests/linq.test.ts`: _a network error or a 5xx is retried once, under the same key, so the retry can't send twice_,
  and _a threaded reply that fails twice with a server error is not sent a third time: it may have gone out_.
- **Working around an opt-out.** Linq rejects a send to someone who opted out; `sendText` in `adapters/linq.ts` doesn't
  retry it, send it another way, or set the override, and `isOptedOut` tells you which error it was. In
  `tests/linq.test.ts`: _a send refused because they opted out stops there: never retried, never sent around, with or
  without a thread_.
- **A reply long enough to stall the process.** `splitBubbles` in `src/bubbles.ts` reads 20,000 characters of a reply
  and no more, and the patterns that took seconds on a longer one have limits of their own. That bounds the input; it
  isn't a proof about every pattern. `examples/server.ts` reads a webhook body up to a megabyte and answers 413 past it.
  In `tests/bubbles.test.ts`: _a reply is read up to 20,000 characters and cut at a whole line: what took seconds takes
  milliseconds_. In `tests/server.test.ts`: _over HTTP: POST only, the body as it arrived, 413 for one too big, 500 for
  a handler that throws_.
- **A person's words in a log line.** The lines this code logs carry ids, counts, statuses and an error's class, not its
  message. In `tests/bursts.test.ts`: _the default error line names the error's class and the count, never its message
  or theirs_. In `tests/linq.test.ts`: _a refusal names the error's class and the signature headers that arrived, never
  what was in them_. In `tests/server.test.ts`: _a turn that fails is logged by its error's name, and the next message
  still gets its turn_.

## What it doesn't defend

- **Prompt injection.** A message can't pass for another message or for the app's own notes. It can still ask the model
  for something, and a model can be talked into things. Treat what a model writes as untrusted: check every tool input
  in code, and give no tool more reach than the person texting should have.
- **A replay inside five minutes.** `verifyWebhook` accepts the same signed delivery twice (in `tests/linq.test.ts`:
  _the same delivery sent again inside five minutes still verifies: a signature doesn't stop a replay_). Remember event
  ids and skip a repeat: `examples/server.ts` does, in memory.
- **Group chats.** A tapback or a typing event from Linq doesn't say whether its chat is a group. `examples/server.ts`
  acts on one only in a chat it already has a one-to-one conversation in; your own server has to make the same check.
- **Your storage.** The examples keep conversations in memory. What you store, for how long, and who can read it is
  yours to decide.
- **Consent and opt-outs as law.** The adapter stops when the provider says someone opted out. Whether you may text
  someone in the first place is a question for you and your counsel.
