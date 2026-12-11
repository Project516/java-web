// Checks the repo rules a machine can check. Run by `pnpm lint` and CI.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const root = join(import.meta.dirname, "..");
const problems: string[] = [];
const report = (file: string, line: number, msg: string) => problems.push(`${file}:${line}: ${msg}`);

const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
  .split("\0").filter((f) => f && existsSync(join(root, f)));
const text = new Map<string, string>();
for (const f of files) {
  const buf = readFileSync(join(root, f));
  if (!buf.includes(0)) text.set(f, buf.toString("utf8"));
}

// Prose only: Markdown, and comments in code. Strings and test data may need the characters.
const dash = /[\u2013\u2014]/;
const comment = /(?:\/\/|\/\*|^\s*\*|#)(.*)/;
const history = /\b(?:used\x20to\x20be|was\x20changed\x20to|before\x20this\x20change)\b/i;
const code = /\.(?:ts|js|java|sh|ya?ml)$/;
for (const [f, t] of text) {
  t.split("\n").forEach((l, i) => {
    const prose = f.endsWith(".md") ? l : code.test(f) ? comment.exec(l)?.[1] : undefined;
    if (prose === undefined) return;
    if (dash.test(prose)) report(f, i + 1, "em or en dash; use a period or a comma");
    if (code.test(f) && history.test(prose)) report(f, i + 1, "comment narrates history; describe the code as it is");
  });
}

// Relative Markdown links and their #anchors, with GitHub's heading slugs.
const slug = (h: string) => h.trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").replace(/ /g, "-");
const anchors = (md: string) => {
  const seen = new Map<string, number>();
  const out = new Set<string>();
  for (const m of md.replace(/^```[\s\S]*?^```/gm, "").matchAll(/^#{1,6} (.+)$/gm)) {
    const s = slug(m[1]);
    const n = seen.get(s) ?? 0;
    seen.set(s, n + 1);
    out.add(n ? `${s}-${n}` : s);
  }
  return out;
};
for (const [f, t] of text) {
  if (!f.endsWith(".md")) continue;
  t.replace(/^```[\s\S]*?^```/gm, (b) => b.replace(/[^\n]/g, "")).split("\n").forEach((l, i) => {
    for (const m of l.replace(/`[^`]*`/g, "").matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = m[1];
      if (/^[a-z][a-z+.-]*:/i.test(target)) continue;
      const [path, anchor] = target.split("#");
      let decoded = path;
      try { decoded = decodeURIComponent(path); } catch { /* keep the raw path */ }
      const resolved = !path ? f : path.startsWith("/") ? decoded.slice(1) : join(dirname(f), decoded);
      if (!existsSync(join(root, resolved))) {
        report(f, i + 1, `broken link ${target}`);
      } else if (anchor && resolved.endsWith(".md") && !anchors(text.get(resolved) ?? "").has(anchor)) {
        report(f, i + 1, `no heading for #${anchor} in ${resolved}`);
      }
    }
  });
}

// The runtime ships with no dependencies.
if ("dependencies" in JSON.parse(text.get("package.json") ?? "{}")) {
  report("package.json", 1, "the runtime has no dependencies; use devDependencies");
}

// Branch protection waits forever on a required check that stops reporting:
// `test` and `jtreg / result`.
const workflow = (f: string) => text.get(`.github/workflows/${f}`) ?? "";
const hasJob = (yml: string, job: string) => new RegExp(`^  ${job}:$`, "m").test(yml);
const jobBody = (yml: string, job: string) => yml.match(new RegExp(`^  ${job}:\\n((?:    .*\\n|\\s*\\n|\\s*#.*\\n)*)`, "m"))?.[1] ?? "";
if (!hasJob(workflow("test.yml"), "test") || /^    name:/m.test(jobBody(workflow("test.yml"), "test"))) {
  report(".github/workflows/test.yml", 1, "required check `test` needs a job `test` with no `name:`");
}
if (!jobBody(workflow("test.yml"), "jtreg").includes("uses: ./.github/workflows/jtreg.yml")
  || /^    name:/m.test(jobBody(workflow("test.yml"), "jtreg"))
  || !hasJob(workflow("jtreg.yml"), "result") || /^    name:/m.test(jobBody(workflow("jtreg.yml"), "result"))) {
  report(".github/workflows/jtreg.yml", 1, "required check `jtreg / result` needs test.yml's job `jtreg` to call jtreg.yml, with a job `result` and no `name:`");
}

if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
