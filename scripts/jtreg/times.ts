// Refreshes test/jtreg/times.tsv from CI runs: each test's median over the
// runs replaces its time, and tests the runs left out keep theirs.
// Usage: node scripts/jtreg/times.ts DIR...  (each DIR holds one run's times-* artifacts)

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const file = join(import.meta.dirname, "../../test/jtreg/times.tsv");
const parse = (text: string) => text.split("\n").filter(Boolean).map((l) => l.split("\t")).map(([ms, id]) => [id, Number(ms)] as const);

const runs = new Map<string, number[]>();
for (const dir of process.argv.slice(2)) {
  for (const shard of readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory())) {
    for (const [id, ms] of parse(readFileSync(join(dir, shard.name, "times.tsv"), "utf8"))) {
      if (!runs.has(id)) runs.set(id, []);
      runs.get(id)!.push(ms);
    }
  }
}
const times = new Map(parse(readFileSync(file, "utf8")));
for (const [id, ms] of runs) {
  const s = ms.sort((a, b) => a - b), k = s.length >> 1;
  times.set(id, Math.round(s.length % 2 ? s[k] : (s[k - 1] + s[k]) / 2));
}
const lines = [...times].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([id, ms]) => `${ms}\t${id}\n`);
writeFileSync(file, lines.join(""));
console.log(`${runs.size} tests from ${process.argv.length - 2} runs`);
