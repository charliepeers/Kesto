// The README is held to the repository: its code is a file that compiles, its demo output is
// the demo's, its numbers are counted, and every file, task and test it names exists.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile, stat } from "node:fs/promises";
import {
  Bursts,
  MAX_BUBBLES,
  MAX_REPLY_CHARS,
  MemoryBurstStore,
  mentions,
  OWN_TAPBACKS,
  renderThread,
  splitBubbles,
  takeTurns,
} from "../mod.ts";
import { FakeClock } from "../testing.ts";

const root = new URL("../", import.meta.url);
const read = (path: string) => readFile(new URL(path, root), "utf8");
const readme = await read("README.md");
const security = await read("SECURITY.md");
const testFiles = (await readdir(new URL("tests/", root))).filter((f) => f.endsWith(".test.ts")).sort();
const tests = (await Promise.all(testFiles.map((f) => read(`tests/${f}`)))).join("\n");
// One line of prose: markdown wraps a sentence wherever the line is full.
const flat = (text: string) => text.replace(/\s+/g, " ");
// Is `name` a test in this source? (The formatter puts a long name on a line of its own.)
const hasTest = (source: string, name: string) =>
  source.includes(`test("${name}"`) || source.includes(`test(\n  "${name}"`);
// "In `tests/x.test.ts`: _a_, _b_, and _c_": each name with the file it is said to be in.
function citedIn(doc: string): [string, string][] {
  const out: [string, string][] = [];
  for (const m of flat(doc).matchAll(/\bin `(tests\/[\w.]+)`: ((?:(?:,? and |, )?_[^_]+_)+)/gi)) {
    for (const t of m[2].matchAll(/_([^_]+)_/g)) out.push([m[1], t[1]]);
  }
  return out;
}

test("the code the README shows is examples/minimal.ts, which the type-check compiles", async () => {
  const file = (await read("examples/minimal.ts")).trimEnd();
  assert.ok(readme.includes("```ts\n" + file + "\n```"));
});

test("the demo output the README shows is what the demo prints", async () => {
  const output = (await read("examples/demo.txt")).trimEnd();
  assert.ok(readme.includes("```text\n" + output + "\n```"));
});

test("the number of tests the README gives is the number there are", () => {
  const count = (tests.match(/^test\(/gm) ?? []).length;
  const claimed = /# (\d+) tests/.exec(readme)?.[1];
  assert.equal(Number(claimed), count);
});

test("the core is seven files with no dependencies, as the README says", async () => {
  const src = (await readdir(new URL("src/", root))).filter((f) => f.endsWith(".ts"));
  assert.equal(src.length, 7);
  assert.ok(readme.includes("`src/`, seven files"));
  for (const file of [...src.map((f) => `src/${f}`), "mod.ts", "testing.ts"]) {
    const imports = [...(await read(file)).matchAll(/^(?:import|export)\b[^;]*?\bfrom\s+"([^"]+)"/gms)].map((m) =>
      m[1]
    );
    for (const from of imports) assert.ok(from.startsWith("./") || from.startsWith("../"), `${file} imports ${from}`);
  }
  const pkg = JSON.parse(await read("package.json"));
  assert.equal(pkg.dependencies, undefined);
  // and the one adapter brings one package
  const adapter = [...(await read("adapters/linq.ts")).matchAll(/\bfrom\s+"([^".][^"]*)"/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(adapter)], ["@linqapp/sdk"]);
});

test("every file the README and SECURITY.md name exists", async () => {
  const named = new Set<string>();
  for (const doc of [readme, security]) {
    for (const m of doc.matchAll(/`((?:src|tests|examples|adapters|docs)\/[\w./-]*|[\w.-]+\.(?:ts|md|json))`/g)) {
      named.add(m[1]);
    }
    for (const m of doc.matchAll(/\]\((?!https?:)([^)#]+)\)/g)) named.add(m[1]);
  }
  assert.ok(named.size >= 15, `only ${named.size} paths found: the pattern has stopped matching`);
  for (const path of named) {
    assert.ok(await stat(new URL(path, root)).then(() => true, () => false), `${path} is named but missing`);
  }
});

test("every command the README gives is one the repository defines", async () => {
  const deno = JSON.parse(await read("deno.json")).tasks;
  const npm = JSON.parse(await read("package.json")).scripts;
  const denoTasks = [...readme.matchAll(/deno task ([\w:-]+)/g)].map((m) => m[1]);
  assert.ok(denoTasks.length >= 4);
  for (const task of denoTasks) assert.ok(task in deno, `deno task ${task}`);
  assert.ok(readme.includes("npm install && npm test") && "test" in npm);
  for (const m of readme.matchAll(/node (examples\/[\w.]+)/g)) assert.ok(await read(m[1]));
});

test("every test the README cites by name is a test", () => {
  const decisions = flat(readme.split("## Decisions, and the tests that hold each")[1].split("\n## ")[0]);
  const bullets = decisions.split(" - **").slice(1);
  assert.equal(bullets.length, 8);
  let cited = 0;
  for (const bullet of bullets) {
    const names = [...bullet.matchAll(/_([^_]+)_/g)].map((m) => m[1]);
    assert.ok(/Tests?: _/.test(bullet) && names.length >= 1, `no test named in: ${bullet.slice(0, 60)}`);
    for (const name of names) assert.ok(hasTest(tests, name), name);
    cited += names.length;
  }
  assert.equal(cited, 16);
});

test("SECURITY.md: every function is exported where it says, and every test it names is in the file it names", async () => {
  const defends = flat(security.split("## What this library defends, and where")[1]);
  const exported = [...defends.matchAll(/`(\w+)` in `((?:src|adapters)\/[\w.]+)`/g)];
  assert.equal(exported.length, 8);
  for (const [, name, file] of exported) {
    assert.ok(
      new RegExp(`export (?:async )?(?:function|const) ${name}\\b`).test(await read(file)),
      `${name} in ${file}`,
    );
  }
  assert.ok(/export function isOptedOut\b/.test(await read("adapters/linq.ts")) && defends.includes("`isOptedOut`"));
  const cited = citedIn(security);
  assert.equal(cited.length, 18);
  for (const [file, name] of cited) assert.ok(hasTest(await read(file), name), `${file}: ${name}`);
  // and every italic in the file is one of those: no test is named without its file
  assert.equal([...flat(security).matchAll(/_([^_]+)_/g)].length, cited.length);
});

test("the numbers the README states are what the code does", async () => {
  const said = flat(readme);
  const quiet = Number(/([\d.]+) s of quiet, then for as long as they're typing/.exec(said)![1]) * 1000;
  const patience = Number(/\((\d+) s more at most\)/.exec(said)![1]) * 1000;
  const lease = Number(/runs out on its own \((\d+) s\)/.exec(said)![1]);
  assert.deepEqual([quiet, patience, lease], [2500, 15_000, 120]);

  // one message: answered after the quiet time. Typing that never stops: that much longer.
  const answeredAt = async (typing: boolean) => {
    const clock = new FakeClock();
    const at: number[] = [];
    const bursts = new Bursts<{ id: string }>({
      idOf: (m) => m.id,
      sleep: clock.sleep,
      now: clock.now,
      answer: () => Promise.resolve(void at.push(clock.now())),
    });
    clock.at(0, () => bursts.message("chat", { id: "a" }));
    if (typing) { for (let t = 500; t < 60_000; t += 5000) clock.at(t, () => bursts.typing("chat", true)); }
    await clock.run();
    return at;
  };
  assert.deepEqual(await answeredAt(false), [quiet]);
  assert.deepEqual(await answeredAt(true), [quiet + patience]);

  // the lock, left alone, is free again after the lease and not before
  const clock = new FakeClock();
  const store = new MemoryBurstStore<{ id: string }>((m) => m.id, clock.now);
  assert.equal(await store.claim("chat", "one", lease), true);
  await clock.advance(lease * 1000 - 1);
  assert.equal(await store.claim("chat", "two", lease), false);
  await clock.advance(1);
  assert.equal(await store.claim("chat", "two", lease), true);

  // a turn that never ends: its lock is taken for that lease, renewed for the minutes the README
  // gives and no longer, and free one lease after the last renewal
  const minutes = Number(/is renewed for (\d+) minutes and no longer/.exec(said)![1]);
  assert.equal(minutes, 15);
  const hung = new FakeClock();
  const claimed: [number, number][] = [];
  class Watched extends MemoryBurstStore<{ id: string }> {
    override claim(chatId: string, token: string, seconds: number): Promise<boolean> {
      if (token !== "next") claimed.push([hung.now(), seconds]);
      return super.claim(chatId, token, seconds);
    }
  }
  const held = new Watched((m) => m.id, hung.now);
  held.add("chat", { id: "a" });
  void takeTurns(held, "chat", { answer: () => new Promise(() => {}), sleep: hung.sleep, now: hung.now });
  await hung.run();
  assert.ok(claimed.every(([, seconds]) => seconds === lease));
  const lastRenewal = claimed.at(-1)![0];
  assert.ok(lastRenewal < minutes * 60_000 && lastRenewal + (lease * 1000) / 3 >= minutes * 60_000);
  await hung.run(lastRenewal + lease * 1000 - 1);
  assert.equal(await held.claim("chat", "next", lease), false);
  await hung.advance(1);
  assert.equal(await held.claim("chat", "next", lease), true);

  assert.ok(said.includes("a reply is six bubbles at most"));
  assert.equal(MAX_BUBBLES, 6);
  assert.equal(splitBubbles("1\n2\n3\n4\n5\n6\n7\n8").length, 6);
  assert.ok(said.includes("the model can send love, like and emphasize"));
  assert.deepEqual([...OWN_TAPBACKS], ["love", "like", "emphasize"]);

  // the limits that are numbers or examples
  assert.ok(said.includes("A reply is read up to 20,000 characters.") && MAX_REPLY_CHARS === 20_000);
  assert.ok(said.includes(`"socket.io" and "ASP.NET" go too`));
  assert.deepEqual(splitBubbles("socket.io and ASP.NET", { links: "strip" }), [{ text: "and", re: null }]);
  assert.ok(said.includes("`mentions` counts words, which a script written without spaces doesn't have"));
  assert.equal(mentions("土曜日の7時でいい？", ["土曜日"]), 0);
  assert.equal(mentions("saturday at 7?", ["saturday"]), 1);
});

test("the lines the README's table says the model reads are the lines it reads", () => {
  const at = "2026-11-01T12:02:00Z";
  const { turns } = renderThread(
    [{ id: "B1", from: "me", at, text: "saturday at 7?" }],
    [
      { id: "L1", from: "them", at, text: "hey\nyou there?" },
      { id: "T1", from: "them", at, text: "", tapback: { type: "like", on: "B1" } },
      { id: "L2", from: "them", at, text: "yes", replyTo: "B1" },
    ],
    { timeZone: "America/New_York", now: new Date(at) },
  );
  const lines = turns.at(-1)!.content.split("\n");
  assert.deepEqual(lines, [
    "[m1] [Sun 7:02am] hey",
    "> you there?",
    '[Sun 7:02am; tapback: like on "saturday at 7?"]',
    '[m2] [Sun 7:02am; replying to your message: "saturday at 7?"] yes',
  ]);
  for (const line of [lines[0], lines[2], lines[3]]) assert.ok(readme.includes("`" + line + "`"), line);
  assert.ok(lines[1].startsWith("> ") && readme.includes("`>` and a space before each further line of one message"));
});

test("the naive strippers the README warns about do what it says they do, and this one doesn't", () => {
  const text = "keep it <z2 for the first half, >z3 only on the hills";
  assert.ok(flat(readme).includes(`"${text}" into "keep it z3 only on the hills"`));
  assert.equal(text.replace(/<[^>]+>/g, ""), "keep it z3 only on the hills");
  assert.deepEqual(splitBubbles(text).map((b) => b.text), [text]);
  const powers = "2**10 is 1024 and 2**8 is 256";
  assert.ok(flat(readme).includes(`"${powers}" into "210 is 1024 and 28 is 256"`));
  assert.equal(powers.replace(/\*\*(.+?)\*\*/g, "$1"), "210 is 1024 and 28 is 256");
  assert.deepEqual(splitBubbles(powers).map((b) => b.text), [powers]);
});
