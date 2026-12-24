# Glossary

- **java.home image**: `build/jdk`, a linked image with the Linux x64 JDK's
  class library in `lib/modules`, built the same on every host and mounted at
  `/jdk` in the VFS.
- **VFS**: the virtual file system the Java side sees (`src/fs.ts`).
- **native**: a JS function implementing a Java `native` method, keyed by
  `class.name(desc)`. A plain native returns its result; a generator native
  yields requests (call Java, wait on a promise) and returns at the end.
- **intrinsic**: a JS function that replaces a Java method that is not
  `native`, as HotSpot's intrinsics do. Same key and form as a native. One with
  a limit runs the method's bytecode for arguments the limit rejects.
- **NativeFrame**: a frame on a Java thread's stack that runs a generator
  native or VM work such as class initialization.
- **re-execute**: an instruction that needs class loading or initialization
  pushes that work and leaves its pc unchanged, so it runs again afterwards.
- **call site**: a number for a method and pc, which compiled code stores at
  its frame index in `SITES` before it calls out. A compiled method called by
  compiled code has no frame; a stack walk makes one from the site. So a
  runtime function that compiled code calls, and that can look at the stack,
  is passed that index, and sets the site and the thread's depth first.
- **PendingThrow**: thrown by JS code to raise a new Java exception; the
  interpreter builds it with its real constructor.
- **mirror**: the `java.lang.Class` object of a runtime class.
- **object layout**: a Java object is a JS object with `cls`, `s` (identity
  hash, monitor and VM data, once it has any) and its instance fields as
  properties `f0`, `f1`, ... (`JField.key`). Classes whose fields have the same
  kinds share one generated constructor, so one JS shape. An object whose class
  has a finalizer keeps its fields in a second object, `st`, that the Finalizer
  also holds.
- **handle**: how the VM names a Java object it gave to JS; the page's proxy
  holds it until the proxy is dropped.
- **wire value**: a value as it crosses between the VM and JS (`src/library.ts`).
- **boot snapshot**: the VM right after the JDK's boot, saved and loaded on
  later starts with the same key (build, properties, options, working
  directory) instead of booting. Boot sees an empty class path and no command,
  which are set after it, so programs share one. Kept in
  `~/.cache/java-web/snapshots` under Node and in IndexedDB in browsers;
  `dist/boot.pack` also carries the one for a page's default options.
- **warm snapshot**: a library-mode VM saved after its calls warmed it up,
  with the JIT's generated code, reused while the files those calls read are
  unchanged.
- **shipped code**: the JS the JIT generated for JDK methods while the build
  ran javac on some sources (`scripts/train`), in `jdk/javac.code.json`, so
  that a first run of javac has it. The build ID keys it. It is data compiled
  with `new Function`, not a script file: V8 caches the code of a script only
  for what had compiled when the script ran, and compiling it all on load to
  fill that cache made the first two loads slower.
- **Sock**: a socket, event or epoll file descriptor behind the `sun.nio.ch`
  natives. A backend (host sockets under Node, loopback inside the VM) moves
  its bytes.
- **pack**: a file of byte ranges from the JDK image that a page fetches in
  one request: `boot.pack` for a bare start, `jdk/app.pack` and
  `jdk/javac.pack` for what typical programs and javac read beyond it.
