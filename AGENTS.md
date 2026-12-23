# java-web

A JVM written in TypeScript that runs unmodified Java 25 bytecode (classes and
JARs) in the browser, in the spirit of CheerpJ. It runs the real OpenJDK 25
class library: the JDK's own classes do the work, and this project implements
the JVM underneath them plus the native methods they call. It also runs under
Node, which is how the tests run.

## Direction

- Compatibility first. Run JDK classes unmodified and implement what HotSpot
  does for them (natives, VM upcalls, init order). Do not patch or replace JDK
  classes. When behavior differs from HotSpot, HotSpot is right.
- Performance second, and always measured. Startup time and memory matter as
  much as throughput; check numbers against `java` on the same machine.
- Small and memory efficient. It should run on low-end devices. Avoid
  dependencies; the runtime has none.
- The browser API mirrors CheerpJ's (`cheerpjInit`, `cheerpjRunMain`,
  `cheerpjRunJar`, `/app/` and `/files/` paths) so existing pages can switch.
- Headless Java first: console apps, libraries and javac. The image has every
  Java SE module, `java.desktop` for its headless parts (2D geometry, images,
  `Graphics2D` drawing on a `BufferedImage`, JavaBeans); GUI apps (AWT and
  Swing windows) are out of scope for now. Text draws with one bundled font,
  DejaVu Sans, rasterized in JS; its pixels differ from HotSpot's FreeType
  output, everything else follows a Linux HotSpot that has only that font.
- For Java in general, not for one user. Docs, examples, benchmarks and the
  reasons given for changes use general Java programs and libraries, never one
  downstream project's code, jars or domain.
- Prove it with tests: programs whose output must match HotSpot exactly, and
  OpenJDK's own regression tests where they can run.
- master is used: pages build pinned commits of it and rely on `cheerpjInit`
  (`natives`, `javaProperties`), `cheerpjRunMain`, `cheerpjRunLibrary`
  (static String calls), `cheerpOSAddStringFile`, `cjFileBlob`, `/files/` in
  IndexedDB and one VM per about:blank iframe. Keep these working.
- The release is an npm package of the built files in `dist/` only (the
  `files` list in `package.json`), versioned, with nothing built at install.
  `release.yml` publishes it when a GitHub release is created; never publish
  by hand.

## Terminology

Domain terms (native, intrinsic, NativeFrame, re-execute, mirror, object
layout, boot snapshot, Sock and the rest): [glossary.md](docs/internals/glossary.md).

## Verifying

- `pnpm jdk` downloads the pinned JDK 25 and builds `build/jdk`. Nothing runs
  without it.
- Before you push, run `pnpm lint`, `pnpm typecheck` and `pnpm test`. A change
  to `scripts/build-web.ts` or the Node entry also needs `pnpm build` and
  `node --expose-gc --test test/image.test.ts`.
- `node src/node.ts -cp DIR Main` runs a class; `--debug` logs VM events.
  `JW_JIT_STATS=1` prints what the JIT compiled, fell back on and entered
  through the run loop; `JW_JIT_DUMP=<method>` prints a method's generated JS.
- A behavior fix gets a program in `test/java` whose output matches HotSpot,
  or an OpenJDK test added to `test/jtreg/passing.txt`. Running OpenJDK's
  tests locally is in [development.md](docs/operations/development.md).
- A test in `passing.txt` that fails without a code change is fixed or taken
  out of the list, so a green pull request stays green on master and at
  release.
- Performance claims need numbers: median and spread, master against the
  branch, and `java`, all on the same machine.

## Pull requests

- Titles follow Conventional Commits: `type(scope): summary`, one sentence.
  Types: `feat`, `fix`, `perf`, `refactor`, `test`, `docs`, `ci`, `build`,
  `chore`. The scope is optional and names the area (`jit`, `net`, `fs`,
  `zip`, `jtreg`). Mark a change that breaks the page API or the package
  layout with `!` (`feat!: ...`). PRs merge by squash, so the title becomes
  the commit on master.
- The body follows [the PR template](.github/pull_request_template.md).
- Each push runs the OpenJDK tests the change needs (`scripts/jtreg/select.ts`).
  A change to the VM with no narrow mapping there runs all of `passing.txt`
  on up to 8 parallel jobs, so push finished work, not every step.
- `project516-review-bot` reviews every PR. Merge only once its review of the
  head commit has every finding fixed or answered on its thread. When it
  cannot read the whole diff, a subagent reviews the files it skipped.
- Releases: [development.md](docs/operations/development.md#release).

## Documentation

Most code changes need no doc change. Agents can read the code.

- `docs/internals/` holds decisions and their reasons, constraints that span
  components, and traps that are hard to see in the source. If reading the
  code answers the question, leave it out.
- Do not list fields, options, constants or files, narrate control flow, or
  append PR summaries. A local reason goes in a short code comment next to
  the code.
- When a documented decision changes, rewrite or remove the text. Do not
  append the new behavior after the old.
- `docs/user/` helps people run Java with java-web: what works, how to start,
  and what differs from HotSpot or CheerpJ. No implementation details.
- `docs/operations/` holds maintainer setup, test and release runbooks.

## Plans and work artifacts

- Do not commit plans, research notes or scratch files. Keep them outside the
  worktree.
- Track work in its GitHub issue. A merged PR is the record of the change.

## Where code lives

- `src/classfile.ts`, `src/runtime.ts`: class files; classes, methods, fields,
  objects and arrays.
- `src/interp.ts`, `src/jit.ts`, `src/thread.ts`: the interpreter and run
  loop, the JIT to JS, Java threads and frames.
- `src/jvm.ts`: loading, linking, initialization, resolution, the scheduler
  and boot. `src/indy.ts`: invokedynamic and method handles.
- `src/natives/`: JS implementations of JDK native methods and intrinsics, by
  package. `java2d*.ts` port libawt's Java2D loops and must match HotSpot's
  pixels; `font*.ts` are the font natives over one TrueType font; `crypto*.ts`
  and `base64.ts` have the digest, cipher and field arithmetic methods.
- `src/fs.ts`, `src/jimage.ts`, `src/image.ts`: the VFS and the JDK image.
  `src/sockets.ts`, `src/net-node.ts`, `src/http-proxy.ts`: sockets, host
  networking under Node, and the browser's HTTP proxy over `fetch`.
- `src/snapshot.ts`: boot and warm snapshots. `src/library.ts`,
  `src/bridge.ts`: library mode and its JS proxies.
- `src/profile.ts`, `src/savedcode.ts`: which methods a run compiled, and the
  code it generated for the JDK's, kept for the next run of the program.
- `src/jdwp.ts`, `src/debug.ts`, `src/redefine.ts`, `src/agents.ts`: the
  debugger agent, class redefinition and `-javaagent`.
- `src/node.ts`: the Node entry and `java-web` command. `src/browser/`: the
  page API and its worker.
- `scripts/build-jdk.sh` builds `build/jdk`; `scripts/build-web.ts` builds
  `dist/`; `scripts/jtreg/` runs and selects OpenJDK tests; `scripts/tls/` is
  the `javaweb.tls` provider the browser's `https:` relies on.
- `test/java/`: programs compared with HotSpot; `test/*.test.ts`: the rest.
