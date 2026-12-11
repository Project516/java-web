# Development

You need Node 23.6 or newer, pnpm, curl, bzip2, and Linux or macOS. `pnpm jdk`
downloads a pinned Temurin 25 release for your host and one for Linux x64 into
`~/.cache/java-web`, and checks each SHA-256. The image comes from the Linux
x64 JDK on every host, a Mac included, because the natives java-web implements
are the Linux class library's. The host JDK is the HotSpot reference the tests
run, linked at `build/hotspot`.

```sh
pnpm install
pnpm jdk                      # builds build/jdk from the pinned JDK 25
cat > /tmp/Hello.java <<'EOF'
void main() { IO.println("Hello from Java " + Runtime.version().feature()); }
EOF
build/hotspot/bin/javac -d /tmp /tmp/Hello.java
node src/node.ts -cp /tmp Hello
```

```sh
pnpm build        # bundles the runtime into dist/ with the JDK image
pnpm serve        # http://localhost:8080/ runs the demo page
```

## Tests

`pnpm test` compares programs in `test/java` with HotSpot (stdout, stderr and
exit code) and runs the other `test/*.test.ts` files. Text pixels cannot match
HotSpot's, so `test/text` checks properties of drawn text instead.

`pnpm build` also builds `dist/selftest/`, a browser check of library mode,
page natives and javac. `node scripts/serve.ts 8080 --like-github-pages` serves
`dist/` the way GitHub Pages does (compressed responses, with Range applied to
the compressed bytes), and `--compress-jars` also compresses `.jar` files; the
page must pass there too.

## OpenJDK tests

OpenJDK's regression tests (main, TestNG and JUnit) run separately:

```sh
node scripts/jtreg/run.ts <jdk-source> java/lang
```

`<jdk-source>` is a checkout of `openjdk/jdk25u` at the pinned JDK's tag:
`jdk-<version>-ga`, where `<version>` is `release=` in `scripts/build-jdk.sh`
without the `+build` part. A sparse checkout of `test/lib`, the test
directories, the `@library` directories they name and the Unicode and language
data under `src/java.base/share/data` (`lsrdata`, `unicodedata`) is enough;
`--only-passing --library-dirs` prints the `@library` directories of the listed
tests.

HotSpot always has every locale, but java-web loads the locale data only with
`--locale-data`, which slows start-up and locale-heavy tests (about 15% on the
`java/text`, `java/util/Locale`, `java/util/Calendar` and `java/time/format`
tests). So the runner passes it only to the tests in
`test/jtreg/locale-data.txt`. To find which new tests need it, run them with
and without the runner's `--locale-data` flag, which sets it for every test.

`test/jtreg/passing.txt` lists the tests CI runs, with `--only-passing`. It
holds only tests that check java-web's own code. java-web runs OpenJDK's class
library unmodified, so a test whose path through the VM a faster listed test
already covers adds CI time but no check. `test/jtreg/redundant.txt` lists
those, and a full run never adds them back; to run one again, move its line
from `redundant.txt` to `passing.txt`. To redo the split, run
`node scripts/jtreg/run.ts <jdk-source> --only-passing --coverage build/coverage --vm dist/node.js`
after `pnpm build`, then `node scripts/jtreg/prune.ts build/coverage`. Tests
in `locale-data.txt` and tests that fail under coverage always stay.

CI splits the selected tests into shards of about equal run time, from each
test's time in `test/jtreg/times.tsv`. One test's time can differ two- to
threefold between runs, depending on which tests share its runner, so refresh
the file from several full runs; each CI shard uploads its times as an
artifact:

```sh
for r in <run-id> <run-id> <run-id>; do gh run download $r -p 'times-*' -D build/times/$r; done
node scripts/jtreg/times.ts build/times/*
```

## Performance

`bench/Bench.java` runs small CPU benchmarks and prints the milliseconds each
takes. Run it on master and on the branch, several times each on the same
machine, and compare medians and spread. `java` on the same machine is the
reference:

```sh
build/hotspot/bin/javac -d build/bench bench/Bench.java
node src/node.ts -cp build/bench Bench
build/hotspot/bin/java -cp build/bench Bench
```

## Release

1. Open a `chore: release X.Y.Z` PR that bumps `package.json`, and merge it.
2. Run `gh release create vX.Y.Z --target <its commit on master>`. The notes
   are a few sentences for users, then the output of
   `node scripts/release-notes.ts vPREVIOUS vX.Y.Z`: the merged PRs by type,
   linked, and a compare link.
3. `release.yml` runs the tests, OpenJDK's included, then publishes to npm.
   It skips a prerelease.
