# java-web

A JVM written in TypeScript that runs Java 25 class files and JARs in the
browser and under Node. It runs the real OpenJDK 25 class library unmodified,
and its page API matches CheerpJ's. Existing pages can switch.

![The demo compiles and runs Hello World with javac, then runs it again after an edit, in real time.](docs/demo.gif)

[Live demo](https://java-web.project516.dev/): edit Java, compile it with javac and run it, all in your browser.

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
medians of 10 runs, measured 2026-12-23 in headless Chrome 158 on 4-core x64
Linux machines, one for the javac rows and one for the others. java-web was built
from master at `364e7f4`. CheerpJ 5.1 loaded from its CDN with `version: 25`, once with its default engine
and once with its WasmGC engine (`wasmGC: true`), which is a preview. Cold means
an empty browser cache. Warm means a reload of the same page. Downloads count
the runtime and JDK only, not the program's own jar. The hello world and javac
rows are timed by the page, from loading the runtime to the result. The javac
rows compile 31 small programs (2,268 lines) through `javax.tools`. The CPU row
is the total that [`bench/Bench.java`](bench/Bench.java) measures inside the JVM
for its 8 benchmarks, so it leaves out start-up. The npm release, 0.1.3, takes 0.90 s for hello world and 10.5 s for
javac, both cold, and 0.73 s for the CPU benchmarks.

| | java-web master | CheerpJ 5.1 | CheerpJ 5.1, WasmGC |
|---|---|---|---|
| Hello world, cold | 0.79 s, 2.5 MB | 4.04 s, 11.3 MB | 3.07 s, 11.3 MB |
| Hello world, warm | 0.29 s | 1.90 s | 1.16 s |
| javac, cold | 8.1 s, 12.6 MB | 13.0 s, 20.1 MB | 8.5 s, 20.2 MB |
| javac, warm | 6.2 s | 10.5 s | 6.0 s |
| CPU benchmarks, warm | 0.28 s | 0.41 s | 0.36 s |
| AWT and Swing windows | not yet | yes | yes |
| License | AGPL-3.0 | free for personal, educational, hobby and evaluation use, one-person companies and non-commercial open source, with a credit and loaded from CheerpJ's CDN; business use needs a licence | same |

java-web starts faster than both CheerpJ engines, and runs javac and the CPU
benchmarks faster than the default engine. Against the WasmGC engine, the ranges
of both javac rows overlap: java-web has the lower median cold, WasmGC warm. On
the CPU benchmarks java-web's total is lower because of the map and string
ones. The default engine is faster on the one that allocates objects (35 ms
against 58), WasmGC on sorting (60 ms against 70) and on `int` and `long`
arithmetic (5 and 3 ms against 12 and 11), and both on recursive calls (1 ms
against 6).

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
