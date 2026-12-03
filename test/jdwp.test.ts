// The JDWP agent (-agentlib:jdwp): HotSpot's jdb attaches to test/jdwp/Target.java and
// Wait.java on java-web and on HotSpot, runs the same commands, and the sessions must match.

import { execFileSync, spawn, spawnSync } from "node:child_process";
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
execFileSync(hotspot("javac"), ["-g", "-d", classes, source, join(root, "test", "jdwp", "Wait.java")]);

const lines = readFileSync(source, "utf8").split("\n");
// the line of the first occurrence of text
const line = (text: string) => lines.findIndex((l) => l.includes(text)) + 1;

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

type Vm = "hotspot" | "java-web";

const alive = new Set<ChildProcess>();
const stopAll = () => {
  for (const p of alive) p.kill("SIGKILL");
  alive.clear();
};
process.once("exit", stopAll);

// The program under the agent. port() resolves to the address of each Listening line in turn.
function launch(vm: Vm, main: string, suspend: boolean) {
  const agent = `-agentlib:jdwp=transport=dt_socket,server=y,suspend=${suspend ? "y" : "n"},address=127.0.0.1:0`;
  const args = [agent, "-cp", classes, main];
  const process = vm === "hotspot"
    ? spawn(hotspot("java"), ["-XX:ActiveProcessorCount=2", ...args])
    : spawn(globalThis.process.execPath, ["--max-old-space-size=1536", join(root, "src", "node.ts"), ...args]);
  alive.add(process);
  let seen = "", taken = 0;
  const waiting: ((port: number) => void)[] = [];
  const ports: number[] = [];
  process.stdout!.on("data", (d: Buffer) => {
    seen += d;
    for (const m of [...seen.matchAll(/address: (\d+)/g)].slice(ports.length)) ports.push(Number(m[1]));
    while (waiting.length && taken < ports.length) waiting.shift()!(ports[taken++]);
  });
  return {
    process,
    port: () => new Promise<number>((resolve) => {
      waiting.push(resolve);
      if (taken < ports.length) waiting.shift()!(ports[taken++]);
    }),
  };
}

const PROMPT = /(?:^|\n)(?:(?:> )+|(?:[\w-]+\[\d+\] )+)$|The application exited\n*$/;

// A jdb attached to a port.
class Jdb {
  readonly process: ChildProcess;
  private text = "";
  private mark = 0;
  private done = false;
  constructor(port: number) {
    this.process = spawn(hotspot("jdb"), ["-attach", `127.0.0.1:${port}`]);
    alive.add(this.process);
    this.process.stdout!.on("data", (d) => (this.text += d));
    this.process.once("exit", () => (this.done = true));
  }
  // what jdb printed since the last call, once it has printed its prompt and then stayed quiet
  settle(): Promise<string[]> {
    return new Promise((resolve) => {
      let last = Date.now(), len = -1;
      const started = Date.now();
      const finish = (suffix = "") => {
        clearInterval(timer);
        const out = this.text.slice(this.mark) + suffix;
        this.mark = this.text.length;
        resolve(normalize(out));
      };
      const timer = setInterval(() => {
        if (this.text.length !== len) {
          len = this.text.length;
          last = Date.now();
          return;
        }
        const quiet = Date.now() - last > QUIET;
        if (quiet && (PROMPT.test(this.text.slice(this.mark)) || this.done)) finish();
        else if (Date.now() - started > 60_000) finish("\n<no prompt>");
      }, 50);
    });
  }
  async say(command: string): Promise<string[]> {
    this.process.stdin!.write(command + "\n");
    return this.settle();
  }
  end() {
    this.process.stdin!.end();
    this.process.kill("SIGKILL");
  }
}

// Runs the commands one at a time and returns the output of each, with the attach first.
async function converse(jdb: Jdb, commands: string[]): Promise<string[][]> {
  const out: string[][] = [await jdb.settle()];
  for (const c of commands) {
    out.push(await jdb.say(c));
    const last = out[out.length - 1].join("\n");
    if (last.includes("<no prompt>") || last.includes("The application exited")) break;
  }
  return out;
}

// the thread list also names VM threads, and pads its columns to the longest name
const ours = (out: string[]) => out.filter((l) => /\b(main|worker)\b/.test(l)).map((l) => l.replace(/\)#\d+/, ")#").replace(/\s+/g, " "));

type Script = [string, ((out: string[]) => string[])?][];

const sorted = (out: string[]) => [...out].sort();

const debugTarget: Script = [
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
  ["class Target"],
  ["methods Target", sorted],
  ["fields Target"],
  ["step"],
  ["where"],
  ["locals"],
  ["stepi"],
  ["next"],
  ["next"],
  ["next"],
  ["step up"],
  ["print counter"],
  ["next"],
  ["stop in Target.twice"],
  ["cont"],
  ["where"],
  ["up"],
  ["down"],
  ["print v"],
  ["print this.x"],
  ["next"],
  ["next"],
  ["clear Target.twice"],
  ["eval this.twice(5)"],
  ["eval Target.sum(3)"],
  ["eval new Target().name"],
  ["catch IllegalStateException"],
  ["stop in Target.lambda$main$0"],
  ["cont"],
  ["where"],
  ["up"],
  ["locals"],
  ["cont"],
  ["where"],
  ["threads", ours],
  ["cont"],
  ["where"],
  ["cont"],
];

// attached while the program runs: stops at a breakpoint, leaves, and attaches again
const attachToRunning: [Script, Script] = [
  [
    ["stop in Wait.tick"],
    ["where"],
    ["print Wait.counter > 0"],
    ["next"],
    ["clear Wait.tick"],
    ["cont"],
    ["quit"],
  ],
  [
    ["stop in Wait.tick"],
    ["where"],
    ["locals"],
    ["clear Wait.tick"],
    ["cont"],
    ["quit"],
  ],
];

test("jdb sees the same on java-web as on HotSpot", { timeout: TIMEOUT }, async () => {
  const names = ["(attach)", ...debugTarget.map(([c]) => c)];
  const filters = [undefined, ...debugTarget.map(([, f]) => f)];
  const view = (out: string[][]) => names.map((command, i) => ({ command, out: out[i] ? (filters[i] ?? ((o: string[]) => o))(out[i]) : ["<none>"] }));
  const results: Record<Vm, string[][]> = { hotspot: [], "java-web": [] };
  for (const vm of ["hotspot", "java-web"] as const) {
    const target = launch(vm, "Target", true);
    const jdb = new Jdb(await target.port());
    try {
      results[vm] = await converse(jdb, debugTarget.map(([c]) => c));
    } finally {
      jdb.end();
      target.process.kill("SIGKILL");
    }
  }
  // JDWP_TRANSCRIPTS=dir keeps both transcripts, to diff them
  const keep = process.env.JDWP_TRANSCRIPTS;
  if (keep) {
    mkdirSync(keep, { recursive: true });
    for (const vm of ["hotspot", "java-web"] as const) {
      writeFileSync(join(keep, `${vm}.txt`), results[vm].map((o, i) => `=== ${names[i]}\n${o.join("\n")}\n`).join(""));
    }
  }
  assert.deepEqual(view(results["java-web"]), view(results.hotspot));
});

test("jdb attaches to a running program, leaves, and attaches again", { timeout: TIMEOUT }, async () => {
  const results: Record<Vm, string[][]> = { hotspot: [], "java-web": [] };
  for (const vm of ["hotspot", "java-web"] as const) {
    const target = launch(vm, "Wait", false);
    try {
      const first = new Jdb(await target.port());
      const a = await converse(first, attachToRunning[0].map(([c]) => c));
      first.end();
      // the VM runs on, and listens again
      const second = new Jdb(await target.port());
      const b = await converse(second, attachToRunning[1].map(([c]) => c));
      second.end();
      results[vm] = [...a, ["(second attach)"], ...b];
    } finally {
      target.process.kill("SIGKILL");
    }
  }
  assert.deepEqual(results["java-web"], results.hotspot);
});

test("agent options that fail, fail as on HotSpot", { timeout: TIMEOUT }, () => {
  const specs = [
    "foo",
    "transport=dt_socket,server=y,suspend=maybe",
    "address=5005",
    "transport=dt_socket",
    "transport=dt_socket,server=n",
    "transport=dt_socket,server=y,address=x",
    "transport=dt_socket,server=n,address=127.0.0.1:1",
    "transport=dt_shmem,server=y,address=a",
  ];
  const run = (vm: Vm, spec: string) => {
    const args = [`-agentlib:jdwp=${spec}`, "-cp", classes, "Target"];
    const r = vm === "hotspot"
      ? spawnSync(hotspot("java"), ["-XX:ActiveProcessorCount=2", ...args], { encoding: "utf8", timeout: 120_000 })
      : spawnSync(process.execPath, ["--max-old-space-size=1536", join(root, "src", "node.ts"), ...args], { encoding: "utf8", timeout: 120_000 });
    // HotSpot aborts on a missing transport library and prints its native stack to stdout
    const stdout = vm === "hotspot" && spec.startsWith("transport=dt_shmem") ? "" : r.stdout;
    return { spec, stdout, stderr: r.stderr, status: spec.startsWith("transport=dt_shmem") ? 2 : r.status };
  };
  for (const spec of specs) assert.deepEqual(run("java-web", spec), run("hotspot", spec));
});
