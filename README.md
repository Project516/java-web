# java-web

A JVM written in TypeScript that runs Java 25 class files and JARs in the
browser and under Node. It runs the real OpenJDK 25 class library unmodified,
and its page API matches CheerpJ's. Existing pages can switch.

![The demo: a Java program redraws a line drawing as it is dragged, recolored and edited, then java-web and CheerpJ race to draw 60 pictures, in real time.](docs/demo.gif)

[Live demo](https://java-web.project516.dev/): change a Java program that draws a picture, compile it with javac as you
type, and race java-web against CheerpJ, all in your browser.

## Use it in a page

```sh
pnpm add @project516/java-web
```

Serve `node_modules/@project516/java-web/dist/` as static files, then:

```html
<script src="java-web.js"></script>
<pre id="console"></pre>
<script type="module">
  await cheerpjInit();
  await cheerpjRunJar("/app/my-app.jar");   // /app/ is the web server root
</script>
```

On a GitHub Pages project site, `/app/` is `user.github.io`, so the page's
files are under `/app/<repo>/`.
`cheerpjRunMain`, `cheerpjRunLibrary` (call Java from JS), JS natives and
`/files/` storage work too. See [browser.md](docs/user/browser.md).

## Use it under Node

```sh
npx @project516/java-web -cp classes Main          # or: npx @project516/java-web -jar app.jar
```

```js
import { runNode } from "@project516/java-web";
const code = await runNode({ classpath: ["classes"], mainClass: "Main" });
```

See [node.md](docs/user/node.md). To debug a program with `jdb` or an IDE, see [debugging.md](docs/user/debugging.md).

## What runs

- Console apps, libraries and javac: every Java SE module, plus `jdk.compiler`,
  `jdk.httpserver` and a few more.
- The headless parts of `java.desktop`, including `Graphics2D` on a
  `BufferedImage`, with HotSpot's pixels except for text.
- Sockets: real ones under Node. In the browser, loopback inside the VM and
  `http:`/`https:` through `fetch`.
- Child processes under Node, through the host's own programs.
- Not yet: AWT and Swing windows, child processes in the browser, IPv6.

Details: [support.md](docs/user/support.md).

## Compared with CheerpJ

[CheerpJ](https://cheerpj.com/) 5.1 takes the same page calls (`cheerpjInit`,
`cheerpjRunMain`), so the two can be compared on one page. The table gives
medians of 8 to 12 runs, measured 2026-12-24 in headless Chrome 158 on 4-core
x64 Linux machines, one each for hello world, javac and the CPU benchmarks.
java-web was built from master at `d482706` and came from a server on the same
machine. CheerpJ came from its CDN with `version: 25`, once with its default
engine and once with its WasmGC engine (`wasmGC: true`), which is a preview. So
the cold rows leave out most of the network time for java-web and not for
CheerpJ; the warm rows download nothing. Cold means an empty browser cache.
Warm means a reload of the same page. Downloads count the runtime and JDK only,
not the program's own jar. The hello world and javac rows are timed by the
page, from loading the runtime to the result. The javac rows compile 31 small
programs (2,268 lines) through `javax.tools`. The CPU rows are the total that
[`bench/Bench.java`](bench/Bench.java) measures inside the JVM for its 8
benchmarks, so they leave out start-up. The npm release, 0.1.3, is older and
slower than this.

| | java-web master | CheerpJ 5.1 | CheerpJ 5.1, WasmGC |
|---|---|---|---|
| Hello world, cold | 0.31 s, 2.8 MB | 2.74 s, 11.3 MB | 2.00 s, 11.3 MB |
| Hello world, warm | 0.25 s | 1.84 s | 1.11 s |
| javac, cold | 6.6 s, 12.0 MB | 15.0 s, 20.1 MB | 9.5 s, 20.2 MB |
| javac, warm | 6.2 s | 13.4 s | 7.9 s |
| CPU benchmarks, cold | 0.28 s | 0.38 s | 0.36 s |
| CPU benchmarks, warm | 0.26 s | 0.39 s | 0.36 s |
| AWT and Swing windows | not yet | yes | yes |
| License | AGPL-3.0 | free for personal, educational, hobby and evaluation use, one-person companies and non-commercial open source, with a credit and loaded from CheerpJ's CDN; business use needs a licence | same |

java-web has the lowest median in every timed row. Its range overlaps theirs
only on the CPU benchmarks, cold, where its slowest run took 0.40 s and their
fastest 0.35 s. Single CPU benchmarks differ: of the warm ones, the default
engine is faster on the one that allocates objects (36 ms against 50), WasmGC on
sorting (55 against 71) and on `int` and `double` arithmetic (6 and 9 against 11
and 17), and both on `long` arithmetic (12 and 2 against 14) and recursive calls
(1 and 2 against 3).

CheerpJ also runs Java 8, 11, 17 and 21, applets and JNLP; java-web runs only Java 25.

## Develop

You need Node 23.6+, pnpm, curl and bzip2 on Linux or macOS.

```sh
pnpm install
pnpm jdk          # downloads the pinned JDK 25 and builds the image
pnpm lint
pnpm typecheck
pnpm test         # compares programs against HotSpot
pnpm build        # builds dist/
```

To make a change, branch from master and open a pull request with a
Conventional Commits title. Fill in the
[PR template](.github/pull_request_template.md). A fix comes with a program in
`test/java` whose output matches HotSpot's, or an OpenJDK test added to
`test/jtreg/passing.txt`. More, including OpenJDK's tests and releases:
[development.md](docs/operations/development.md).

## License

AGPL-3.0-only. The OpenJDK class library is GPL-2.0 with the Classpath
Exception. The bundled DejaVu Sans font has its own license. Both notices
ship in `dist/jdk/legal/`.
