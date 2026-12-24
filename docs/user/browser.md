# Using java-web in a page

The npm package holds the built files: `java-web.js`, `java-web-worker.js`,
`boot.pack` and `jdk/` for pages, and `node.js` and `cli.js` (the `java-web` command) for Node ([node.md](node.md)).
Serve `node_modules/@project516/java-web/dist/` as static files
and load `java-web.js` with a classic `<script>` tag. It finds the other files
next to itself, or where `cheerpjInit({ runtime: "/path/to/dist/" })` says.

- The JDK image is cut into files of 256 KB, so a page reads only the parts it
  needs. `jdk/image/` holds `java.base` and the files around the classes. Each
  other module is in `jdk/<module>/`. `jdk/ct.sym/` holds what
  `javac --release` reads.
  `boot.pack` holds what a bare start reads, from a class folder or a jar.
  `jdk/app.pack` holds what a typical program reads beyond that.
  `jdk/javac.pack` holds what javac adds.
  A page fetches each pack the first time it reads a class in it.
  `jdk/javac.code.json` holds JDK methods the build already compiled, which a
  page fetches when javac starts. A host may leave it out, which only makes the
  first javac run slower.
- The host should compress `.pack` and `.json` files, as GitHub Pages does. A
  page then downloads less than half of their size.
- A host can leave out the `jdk/<module>/` folder of a module its pages never
  load, and `jdk/ct.sym/` when nothing compiles with `--release`. A class of
  a left-out module does not load (`NoClassDefFoundError`), and the console
  names the missing folder. The `jrt:/` file system lists a left-out module in
  neither `/modules` nor `/packages`, as an image linked without it would.
  Programs that walk the JDK, such as IDE indexers, read the rest. To learn
  which modules are there, the runtime sends a `HEAD` request for the first
  file of each, a few at a time, soon after `boot.pack` has loaded. Without `localeData` nothing reads
  `jdk/jdk.localedata/` (26 MB). javac reads `jdk.compiler`,
  `java.compiler` and `jdk.zipfs`.
- The JIT compiles hot Java methods with `new Function`, so a page with a
  Content Security Policy needs `'unsafe-eval'` in `script-src`. Without it,
  Java still runs, only interpreted.

A page loads `java-web.js` and uses the same calls as CheerpJ:

```html
<script src="java-web.js"></script>
<pre id="console"></pre>
<script type="module">
  await cheerpjInit();
  await cheerpjRunJar("/app/my-app.jar");      // /app/ is the web server root
</script>
```

`cheerpjRunMain(className, classPath, ...args)`, `cheerpjCreateDisplay`,
`cheerpOSAddStringFile` (also as `cheerpjAddStringFile`), `cheerpOSRemoveStringFile`
and `cjFileBlob(path)` also work.

- `java-web.js` also loads in a Web Worker with `importScripts`. It finds the
  runtime next to itself, or at the `runtime` option. `cheerpjCreateDisplay` needs a page.
- `env: ["KEY=value"]` sets what `System.getenv()` returns, as in CheerpJ 5. A page
  has no environment otherwise. Under Node, Java sees the host's environment.
- `preloadProgress(done, total)` reports the bytes of the runtime downloaded at start.
  `total` is 0 while the server has not sent a length. The last call has `done === total`.
- `cheerpjInit({ warmSnapshot: true })` saves a library VM once its calls have warmed it up (see below).
- `cheerpjInit({ jdwp: "transport=dt_socket,server=y,suspend=n,address=5005" })` serves a Java debugger in each program run, as `-agentlib:jdwp=` does ([debugging.md](debugging.md)).
- `cheerpjInit({ javaAgents: ["/app/agent.jar=options"] })` starts Java agents in each program run, as `-javaagent:` does ([support.md](support.md#java-agents)).
- `cheerpjInit({ debug: true })` logs VM events to the console, such as whether a warm snapshot was saved, skipped as busy (and why) or restored.
- `cheerpjInit({ maxHeap: "256m" })` sets what `Runtime.maxMemory()` reports and caps live Java memory (see below). It takes bytes or a size with `k`, `m` or `g`, as `-Xmx` does. CheerpJ has no such option.
- A file Java closes under `/files/downloads/` is downloaded by the browser.
  `/files/uploads/` exists for files the page adds there.
- The browser console gets whole lines, so two `print` calls and a `println` log one
  line. A partial line is logged after 100 ms.
- `javaWebWriteStdin(text)` feeds `System.in` (CheerpJ has no such call). A read
  waits until the page sends text. Text sent before Java reads it is kept.
  `javaWebWriteStdin(null)` ends the input. Nothing is echoed, so the page shows
  what the user typed itself.
- `javaWebConnect(port)` connects the page to a TCP port a VM listens on at
  127.0.0.1 (CheerpJ has no such call). It resolves to `{ readable, writable, close() }`:
  a `ReadableStream` and a `WritableStream` of `Uint8Array`s, as `WebSocketStream`
  gives. Java sees a connection from 127.0.0.1. Closing `writable` shuts down
  the page's side of the connection. `close()` closes it. It rejects when nothing
  listens on the port. With `sharedLoopback: true` it also reaches other frames' VMs.

Library mode calls Java from JS, as in CheerpJ's library mode guide. The VM
keeps running between calls:

```js
const lib = await cheerpjRunLibrary("/app/tools.jar");   // "" for the JDK alone
const ArrayList = await lib.java.util.ArrayList;         // a class
const list = await new ArrayList();                      // an object
await list.add("x");                                     // a method
const System = await lib.java.lang.System;
await System.out.println(await list.size());             // a static field, then a method
const Tools = await lib.com.example.Tools;
try {
  await Tools.run("input");                              // static methods
} catch (e) {
  if (e instanceof (await lib.java.io.IOException)) console.log(await e.getMessage());
}
```

- A Java exception rejects the call with a proxy of the throwable. It works with
  `instanceof` and its methods. It is also an `Error` whose `message` is
  `java.io.IOException: text`.
- Read a field with `await`, write it by assignment. A field read can also be
  passed on without awaiting it: `a.y = a.x`. Writes and calls run in order.
  An assignment cannot be awaited, so a failed write is an unhandled
  rejection. Call a setter to wait for the write.
- Overloads are chosen by how well each argument fits the parameter type, then
  varargs as a last resort. Pass an array or the elements for a varargs parameter.
  Instance calls expose public methods. Static calls also expose package-private
  and protected helpers used by native callbacks. Private methods are excluded.
- Java strings are JS strings. Boxed `Integer`, `Double`, `Boolean` and the
  other numbers are JS primitives. A JS number passed as an `Object` becomes
  an `Integer` when it is whole and a `Double` otherwise. Any other object is a proxy.
- Java `long` and boxed `Long` results are JS numbers, following
  [CheerpJ's LiveConnect conversion rules](https://cheerpj.com/docs/reference/CJ3Library).
  Values outside the JS safe-integer range can lose precision. Return a string
  or `long[]` (a `BigInt64Array`) when every bit must be preserved. JS `bigint`
  arguments can be passed to Java `long` parameters without losing precision.
- Arrays are copies. A primitive array is a typed array (`Int32Array` for `int[]`,
  `Int8Array` for `byte[]`, `Uint8Array` for `boolean[]`) and a reference array is
  a JS array. A typed array you pass to a call is updated with what Java wrote
  to it, so `Arrays.fill(buf, 7)` and `stream.read(buf)` work. Changing an array
  you got back does not change the Java array.
- The VM keeps each object it gave to the page until the page drops its proxy.
  A `FinalizationRegistry` tells the VM then.
- `cheerpjRunLibrary` can be called before `cheerpjInit`. Its promise settles once
  `cheerpjInit` has been called and finished, so do not `await` it first.

Java `native` methods can be written in JS the CheerpJ way: name the function
after the JNI name and pass it in `natives`. It gets `lib` first, then `this`
for instance methods, then the arguments, and uses the same proxies as library
mode. `lib` calls back into the Java VM that made the call. An `async` function
makes only the calling Java thread wait. That thread runs the callbacks and
any other library call meanwhile.

```js
await cheerpjInit({
  natives: {
    async Java_com_example_Bridge_send(lib, self, json) {
      await self.log("sending");                          // call a method on `this`
      const Bridge = await lib.com.example.Bridge;
      return JSON.stringify(await Bridge.handle(JSON.parse(json)));
    },
  },
});
```

A Java class can also load its natives from a JS module:
`System.loadLibrary("name")` imports `name.js` from a directory on
`java.library.path`, and the module's default export is a table of natives like the
one above. Set the path with `javaProperties: ["java.library.path=/app/js/"]`. A name
that no directory has a `.js` file for throws `UnsatisfiedLinkError`, as on HotSpot,
unless it is one of the JDK's own libraries, which are built in.

Natives run on the page's main thread while Java runs in a Worker, so a typed
array argument is a copy. What the native writes to it goes back to Java when it
returns. Output goes to the element with id `console`, or to the display. `/files/`
is writable storage in IndexedDB.

## Directories under /app/

HTTP cannot list a directory, so `File.list()` of a directory under `/app/`
returns null. The VM treats a path as a directory when its name has no dot and the
server has no file there, or answers with an HTML page.

A site can publish listings. A file named `java-web.list` in a directory holds
the names in it, one per line, with `/` after each directory name, as `ls -p`
prints them. The VM reads listings only when the directory `/app/` maps to has
one. A site without listings sees one extra request per page.

`/app/` maps to the server root, so a site served under a subpath, such as
`https://example.org/sub/`, has its own root listing at `/app/sub/java-web.list`.
Such a site passes that folder as `cheerpjInit({ listingRoot: "/app/sub/" })`.
The VM then reads listings for that folder and the folders below it, only when
it has one. It never asks for listings elsewhere. A page that knows its base
URL can work out the folder itself:

```js
await cheerpjInit({ listingRoot: "/app" + new URL("./", document.baseURI).pathname });
```

In folders with listings:

- `list()` of a directory returns the names in its listing, without
  `java-web.list` itself. A directory without a listing still lists as null.
- In a directory with a listing, a name with `/` is a directory, dots in it or
  not. A name the listing lacks is missing, without asking the server. A
  file's size still comes from a `HEAD` request. Class files are fetched
  directly, listing or not.

A build can write them all at once (add `-A` to `ls` to list names that start
with a dot):

```sh
find site -type d -exec sh -c 'ls -p "$1" > "$1/java-web.list"' _ {} \;
```

## Memory limit

Without `maxHeap`, a browser page caps only a single array (at 1 GB). A Java
program that keeps allocating grows until the tab dies. With `maxHeap`, the VM
also adds up the live bytes of every array of 4 KB or more, and throws
`OutOfMemoryError: Java heap space` when the sum stays over the cap. Objects and
smaller arrays do not count, so a program that only allocates those is not
capped. The cap is at most 1 GB.

Browsers have no `gc()`, and `performance.memory` does not exist in a Worker.
The VM counts arrays itself, from allocation until the engine collects the array
and runs its finalizer. An array Java dropped keeps counting until then.
When the sum passes the cap, the VM allocates a temporary 256 MB buffer, which makes
Chromium collect, and pauses its threads for a few milliseconds at a time.
It throws only when finalizers have stopped running for 100 ms with the sum still
over the cap, or after 1 s over. A program that drops its data is not stopped.
One that holds it is stopped slightly past the cap. In headless Chromium, a
loop that keeps 256 KB arrays held 1.06 times the cap for `maxHeap: "256m"`, 1.1
times for `"64m"` and 1.3 times for `"32m"`. The error came after about
0.1 s.

The check needs `FinalizationRegistry` (Chrome 84, Firefox 79, Safari 14.1).
Where it is missing, only the per-array cap applies. It has been run in Chromium
only. Other engines may collect later and stop a program further past the cap.
The snapshot cache is per `maxHeap` value.

The runtime comes with a snapshot of the JDK after its boot, so with the
default `cheerpjInit` options no visit waits for a boot. With other options
that change the boot, the worker keeps a snapshot of the first VM that boots, in
memory and in IndexedDB (the 4 most recently used), and later runs with the
same options start from it, in this page and in later visits. Programs with
different class paths share it.

It also keeps the names of the methods each program's run compiled (16
programs), so that the next run compiles them sooner, and the JavaScript
compiled for them (4 programs), which the next run uses as it is. Code made
from your classes is used only while each class it was made from is unchanged,
and code for classes of your own class loaders is never kept.

With `warmSnapshot: true`, `cheerpjRunLibrary` also saves its VM after a call
returns once its calls have loaded at least 200 classes since boot (one javac
compile loads over a thousand) and no library handles are live. Later library
starts with the same class path restore that image, after checking that the
files, missing paths and directory listings those calls used are unchanged. In
Chromium, the first javac compile after it takes about half the time of one
after a boot snapshot. An image is about 20 MB. It holds the JS the JIT
generated for the methods compiled so far. A restored method compiles that
code on its first call. IndexedDB keeps the 2 most recent warm images separately
from boot snapshots. With `debug: true`, the console says whether a VM was
saved, skipped as busy (with the reason) or restored, and why a restore missed.

The image is only reused while every file the warm-up read is unchanged, so
warm up with calls that read fixed files. For example, compile a small source
that never changes before the first real compile. A first compile of the user's
own project records that project's files and directory listings, and the image
then misses as soon as one of them changes.
