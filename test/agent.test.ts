// Java agents (-javaagent): test/agent/Agent.java's premain and class file transformer, run on
// java-web and on HotSpot with the same program and the same output.

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { hotspot } from "../scripts/hotspot.ts";

const root = join(import.meta.dirname, "..");
const out = join(root, "build", "test-agent");
const classes = join(out, "classes"), extra = join(out, "extra"), agentClasses = join(out, "agent");
for (const d of [classes, extra, agentClasses]) mkdirSync(d, { recursive: true });
execFileSync(hotspot("javac"), ["-d", classes, join(root, "test", "agent", "app", "Main.java")]);
execFileSync(hotspot("javac"), ["-d", extra, join(root, "test", "agent", "extra", "Extra.java")]);
execFileSync(hotspot("javac"), ["-d", agentClasses, join(root, "test", "agent", "Agent.java")]);
writeFileSync(join(out, "agent.mf"), "Premain-Class: Agent\n");
writeFileSync(join(out, "plain.mf"), "Main-Class: Agent\n");
execFileSync(hotspot("jar"), ["cfM", join(out, "nomanifest.jar"), "-C", agentClasses, "."]);
execFileSync(hotspot("jar"), ["cfm", join(out, "agent.jar"), join(out, "agent.mf"), "-C", agentClasses, "."]);
execFileSync(hotspot("jar"), ["cfm", join(out, "plain.jar"), join(out, "plain.mf"), "-C", agentClasses, "."]);

const TIMEOUT = 10 * 60_000;

// the jar as given on the command line, relative to the run's directory
function run(vm: "hotspot" | "java-web", agent: string) {
  const args = [`-javaagent:${agent}`, "-cp", "classes", "app.Main", extra];
  const r = vm === "hotspot"
    ? spawnSync(hotspot("java"), ["-XX:ActiveProcessorCount=2", ...args], { cwd: out, encoding: "utf8", timeout: 240_000, killSignal: "SIGKILL" })
    : spawnSync(process.execPath, ["--max-old-space-size=1536", join(root, "src", "node.ts"), ...args], { cwd: out, encoding: "utf8", timeout: 240_000, killSignal: "SIGKILL" });
  return { agent, stdout: r.stdout, stderr: r.stderr, status: r.status };
}

test("a Java agent's premain runs before main and its transformer rewrites classes, as on HotSpot", { timeout: TIMEOUT }, () => {
  const got = run("java-web", "agent.jar=opts");
  assert.deepEqual(got, run("hotspot", "agent.jar=opts"));
  assert.match(got.stdout, /main says AFTER!.*lambda says AFTER!.*extra says AFTER!/s);
});

test("agents that cannot start fail as on HotSpot", { timeout: TIMEOUT }, () => {
  for (const agent of ["missing.jar", "nomanifest.jar", "plain.jar"]) assert.deepEqual(run("java-web", agent), run("hotspot", agent));
});
