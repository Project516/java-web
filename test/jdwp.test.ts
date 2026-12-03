// The JDWP agent (-agentlib:jdwp): HotSpot's jdb attaches to test/jdwp/Target.java
// on java-web and on HotSpot, runs the same commands, and the transcripts must match.

import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { hotspot } from "../scripts/hotspot.ts";

const root = join(import.meta.dirname, "..");
const classes = join(root, "build", "test-jdwp");
const source = join(root, "test", "jdwp", "Target.java");
mkdirSync(classes, { recursive: true });
execFileSync(hotspot("javac"), ["-g", "-d", classes, source]);

const lines = readFileSync(source, "utf8").split("\n");
// the line of the first occurrence of text
const line = (text: string) => lines.findIndex((l) => l.includes(text)) + 1;

const AGENT = "-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:0";
const TIMEOUT = 10 * 60_000;
// a command's output is complete once jdb prints its prompt and then stays quiet
const QUIET = 600;

// what the target's agent and jdb print, with what differs between runs and VMs removed
function normalize(text: string): string[] {
  const ids = new Map<string, string>();
  const id = (s: string) => {
    if (!ids.has(s)) ids.set(s, `#${ids.size + 1}`);
    return ids.get(s)!;
  };
  return text
    .replace(/\r/g, "")
    .replace(/(?:^|(?<=: ))(?:> |[\w-]+\[\d+\] )+/gm, "")
    .replace(/\(id=(\d+)\)/g, (_, n) => `(id=${id(n)})`)
    .replace(/\)(\d+) /g, (_, n) => `)${id(n)} `)
    .replace(/0x[0-9a-f]+|@[0-9a-f]{4,}/g, "@N")
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l !== "");
}

interface Session {
  target: ChildProcess;
  jdb: ChildProcess;
  output: () => string;
}

function start(vm: "hotspot" | "java-web"): Promise<Session> {
  const args = ["-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:0", "-cp", classes, "Target"];
  const target = vm === "hotspot"
    ? spawn(hotspot("java"), ["-XX:ActiveProcessorCount=2", ...args])
    : spawn(process.execPath, ["--max-old-space-size=1536", join(root, "src", "node.ts"), ...args]);
  let seen = "";
  return new Promise((resolve, reject) => {
    const on = (d: Buffer) => {
      seen += d;
      const m = /address: (\d+)/.exec(seen);
      if (!m) return;
      target.stdout!.off("data", on);
      const jdb = spawn(hotspot("jdb"), ["-attach", `127.0.0.1:${m[1]}`]);
      let buf = "";
      jdb.stdout!.on("data", (d) => (buf += d));
      resolve({ target, jdb, output: () => buf });
    };
    target.stdout!.on("data", on);
    target.once("error", reject);
    target.once("exit", () => reject(new Error(`target exited early: ${seen}`)));
  });
}

const PROMPT = /(?:^|\n)(?:(?:> )+|(?:[\w-]+\[\d+\] )+)$|The application exited\n*$/;

// Runs the commands one at a time and returns the output of each.
async function converse(vm: "hotspot" | "java-web", commands: string[]): Promise<string[][]> {
  const s = await start(vm);
  // a hung session must not outlive the test
  const hard = setTimeout(() => {
    s.jdb.kill("SIGKILL");
    s.target.kill("SIGKILL");
  }, 4 * 60_000);
  hard.unref();
  const out: string[][] = [];
  let mark = 0;
  const settle = () => new Promise<string>((resolve) => {
    let last = Date.now(), len = -1;
    const started = Date.now();
    const timer = setInterval(() => {
      const all = s.output();
      if (all.length !== len) {
        len = all.length;
        last = Date.now();
      } else if (PROMPT.test(all.slice(mark)) && Date.now() - last > QUIET) {
        clearInterval(timer);
        const text = all.slice(mark);
        mark = all.length;
        resolve(text);
      }
      if (Date.now() - started > 60_000) {
        clearInterval(timer);
        const text = all.slice(mark);
        mark = all.length;
        resolve(`${text}\n<no prompt>`);
      }
    }, 50);
  });
  try {
    out.push(normalize(await settle()));
    for (const c of commands) {
      s.jdb.stdin!.write(c + "\n");
      out.push(normalize(await settle()));
      if (out[out.length - 1].includes("<no prompt>") || out[out.length - 1].includes("The application exited")) break;
    }
  } finally {
    clearTimeout(hard);
    s.jdb.stdin!.end();
    s.jdb.kill("SIGKILL");
    s.target.kill("SIGKILL");
  }
  return out;
}

// the thread list also names VM threads, and pads its columns to the longest name
const ours = (out: string[]) => out.filter((l) => /\b(main|worker)\b/.test(l)).map((l) => l.replace(/\)#\d+/, ")#").replace(/\s+/g, " "));

const script: [string, ((out: string[]) => string[])?][] = [
  [`stop at Target:${line("counter = sum(4)")}`],
  ["cont"],
  ["locals"],
  ["print str"],
  ["print str.length()"],
  ["print arr"],
  ["dump arr"],
  ["print arr[1]"],
  ["print b + s + i"],
  ["print l * 2"],
  ["print f"],
  ["print d"],
  ["print z"],
  ["print c"],
  ["print obj"],
  ["dump obj"],
  ["print obj.x"],
  ["print obj.name"],
  ["print obj.data[1]"],
  ["set i = 9"],
  ["print i"],
  ["set obj.x = 70"],
  ["print obj.x"],
  ["step"],
  ["where"],
  ["locals"],
  ["next"],
  ["next"],
  ["next"],
  ["next"],
  ["step up"],
  ["print counter"],
  ["next"],
  ["print counter"],
  ["stop in Target.twice"],
  ["cont"],
  ["where"],
  ["print v"],
  ["print this.x"],
  ["next"],
  ["next"],
  ["clear Target.twice"],
  ["eval this.twice(5)"],
  ["eval Target.sum(3)"],
  ["eval new Target().name"],
  ["step up"],
  ["catch IllegalStateException"],
  ["cont"],
  ["where"],
  ["cont"],
  ["ignore IllegalStateException"],
  ["stop in Target.lambda$main$0"],
  ["cont"],
  ["where"],
  ["threads", ours],
  ["cont"],
  ["where"],
  ["cont"],
];

test("jdb sees the same on java-web as on HotSpot", { timeout: TIMEOUT }, async () => {
  const commands = script.map(([c]) => c);
  const expected = await converse("hotspot", commands);
  const got = await converse("java-web", commands);
  // JDWP_TRANSCRIPTS=dir keeps both transcripts, to diff them
  const keep = process.env.JDWP_TRANSCRIPTS;
  if (keep) {
    mkdirSync(keep, { recursive: true });
    for (const [name, out] of [["hotspot", expected], ["java-web", got]] as const) {
      writeFileSync(join(keep, `${name}.txt`), out.map((o, i) => `=== ${i === 0 ? "(attach)" : commands[i - 1]}\n${o.join("\n")}\n`).join(""));
    }
  }
  const names = ["(attach)", ...script.map(([c]) => c)];
  const filters = [undefined, ...script.map(([, f]) => f)];
  const view = (out: string[][]) => names.map((command, i) => ({ command, out: out[i] ? (filters[i] ?? ((o: string[]) => o))(out[i]) : ["<none>"] }));
  assert.deepEqual(view(got), view(expected));
});
