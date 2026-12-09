// Kesto: the texting layer for an iMessage agent. No dependencies; runs on Deno, Node and Bun.
//
//   transcript.ts  the thread as the model reads it: tagged messages, tapbacks, replies, times
//   guide.ts       the part of your system prompt that teaches the model the format
//   bubbles.ts     the model's reply -> message bubbles
//   threads.ts     which bubbles go out as threaded replies
//   tapbacks.ts    a tapback read as an answer, and a tool that lets the model send one
//   bursts.ts      waiting until they've stopped typing; one turn at a time per chat
//   send.ts        sending the bubbles one at a time, with typing dots and idempotency keys
//
// A provider adapter lives beside this file (adapters/linq.ts) and brings its own dependency.
export * from "./src/bubbles.ts";
export * from "./src/bursts.ts";
export * from "./src/guide.ts";
export * from "./src/send.ts";
export * from "./src/tapbacks.ts";
export * from "./src/threads.ts";
export * from "./src/transcript.ts";
