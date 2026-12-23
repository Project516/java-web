import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { nodeVm } from "../src/node.ts";
import { LM_CLASS } from "../src/jvm.ts";
import { hotspot } from "../scripts/hotspot.ts";

test("a later run compiles what an earlier run compiled, sooner", async () => {
  const dir = mkdtempSync(join(tmpdir(), "java-web-profile-"));
  const src = join(dir, "Main.java");
  const build = (body: string) => {
    writeFileSync(src, `public class Main {
      static int step(int x) { ${body} }
      public static void main(String[] args) {
        int s = 0;
        for (int i = 0; i < Integer.parseInt(args[0]); i++) s = step(s);
        System.out.println(s);
        System.exit(3);
      }
    }`);
    execFileSync(hotspot("javac"), ["-d", dir, src]);
  };
  const run = async (calls: number) => {
    let out = "";
    const vm = nodeVm({ classpath: [dir], snapshotDir: dir, stdout: (b) => (out += new TextDecoder().decode(b)) });
    const exit = vm.run(LM_CLASS, "Main", [String(calls)]);
    let compiled = false;
    const note = vm.profile!.note.bind(vm.profile);
    vm.profile!.note = (m) => {
      if (`${m.cls.name}.${m.key}` === "Main.step(I)I") compiled = true;
      note(m);
    };
    assert.equal(await exit, 3);
    return { out, compiled };
  };
  const profile = () => join(dir, readdirSync(dir).find((f) => f.endsWith(".hot"))!);
  try {
    build("return x + 1;");
    // too few calls to get hot without a profile
    assert.deepEqual(await run(400), { out: "400\n", compiled: false });
    assert.deepEqual(await run(1000), { out: "1000\n", compiled: true });
    assert.ok(JSON.parse(readFileSync(profile(), "utf8")).methods.includes("Main.step(I)I"), "saved at System.exit");
    assert.deepEqual(await run(400), { out: "400\n", compiled: true });
    // a changed class runs its new code under the old profile
    build("return x + 2;");
    assert.deepEqual(await run(400), { out: "800\n", compiled: true });
    for (const damaged of ["{", '{"key":1}', ""]) {
      writeFileSync(profile(), damaged);
      assert.deepEqual(await run(400), { out: "800\n", compiled: false });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
