// The demo page: a drawing that a Java program makes, and a race against CheerpJ.

const $ = (id) => document.getElementById(id);
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const JAR = "/app" + new URL("demo/demo.jar", document.baseURI).pathname;

// Rejects with an error named "Timeout" when work takes longer than ms.
async function within(ms, work, message) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(message), { name: "Timeout" })), ms);
  });
  try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
}

// ---- runtimes, each in a frame of its own ----

const RUNTIMES = {
  jw: { src: new URL("java-web.js", document.baseURI).href, options: {} },
  // CheerpJ's license asks pages to load it from its CDN
  cj: { src: "https://cjrtnc.leaningtech.com/5.1/loader.js", options: { version: 25, status: "none" } },
};
async function openRuntime(id, natives = {}, signal) {
  const frame = document.createElement("iframe");
  frame.className = "runtime";
  frame.title = "Java runtime";
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  document.body.append(frame);
  const page = frame.contentWindow, doc = frame.contentDocument;
  doc.body.innerHTML = '<pre id="console"></pre>';
  const close = () => frame.remove();
  signal?.addEventListener("abort", close);
  try {
    await new Promise((resolve, reject) => {
      const script = doc.createElement("script");
      script.src = RUNTIMES[id].src;
      script.onload = resolve;
      script.onerror = () => reject(new Error("the runtime did not download"));
      doc.head.append(script);
    });
    await page.cheerpjInit({ ...RUNTIMES[id].options, natives });
    signal?.throwIfAborted();
  } catch (e) {
    close();
    throw e;
  }
  return { page, close, output: () => doc.getElementById("console").textContent };
}
async function openStudio() {
  const runtime = await openRuntime("jw");
  try {
    const lib = await runtime.page.cheerpjRunLibrary(JAR);
    return { java: await lib.Studio, close: runtime.close };
  } catch (e) {
    runtime.close();
    throw e;
  }
}

// ---- the editor: a textarea over a highlighted copy of its text ----

const highlight = (src) => {
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const re = /(\/\/.*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\\n])*")|\b(0x[\da-fA-F_]+|\d[\d_]*(?:\.\d+)?[fL]?)\b|\b(import|public|class|static|final|void|double|float|byte|while|int|long|boolean|var|new|for|if|else|return|record|sealed|interface|permits|implements|switch|case|throws|package|private)\b/g;
  let html = "", at = 0;
  for (const m of src.matchAll(re)) {
    html += esc(src.slice(at, m.index)) + `<span class="${m[1] ? "c" : m[2] ? "s" : m[3] ? "n" : "k"}">${esc(m[0])}</span>`;
    at = m.index + m[0].length;
  }
  return html + esc(src.slice(at)) + "\n";
};
// A textarea over a highlighted copy of its text.
const editor = (box, onRun) => {
  const area = box.querySelector("textarea"), pre = box.querySelector("pre");
  const paint = () => { pre.innerHTML = highlight(area.value); };
  let escaped = false;
  area.addEventListener("input", paint);
  area.addEventListener("scroll", () => { pre.scrollTop = area.scrollTop; pre.scrollLeft = area.scrollLeft; });
  area.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { escaped = true; return; }
    if (e.key === "Tab" && !escaped && !e.shiftKey) { e.preventDefault(); document.execCommand("insertText", false, "    "); }
    escaped = false;
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); onRun(); }
  });
  return { get value() { return area.value; }, set value(v) { area.value = v; area.scrollTop = 0; paint(); } };
};

// ---- the drawing ----

const area = $("src"), art = $("art"), cap = $("cap"), err = $("err");
const ed = editor(document.querySelector(".code"), () => compileSoon(0));
ed.value = area.defaultValue;

// Java's ints are 0xRRGGBB; a canvas wants the bytes R, G, B, A.
function put(canvas, pixels) {
  const size = Math.sqrt(pixels?.length ?? 0);
  if (!size || size % 1) throw new Error("draw must return size * size pixels");
  const rgba = new Uint32Array(pixels.length);
  for (let i = 0; i < rgba.length; i++) {
    const p = pixels[i];
    rgba[i] = 0xff000000 | (p & 255) << 16 | p & 0xff00 | p >> 16 & 255;
  }
  if (canvas.width !== size) canvas.width = canvas.height = size;
  canvas.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(rgba.buffer), size, size), 0, 0);
}

// The page takes its background from the picture's corner, and its text color
// from the source's ink when the two contrast enough to read.
const hex = (n) => "#" + (n & 0xffffff).toString(16).padStart(6, "0");
function luminance(n) {
  const [r, g, b] = [16, 8, 0].map((shift) => (n >> shift & 255) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function colorPage(paper) {
  const ink = parseInt(/\bink = 0x([\da-fA-F]{6})\b/.exec(ed.value)?.[1] ?? "0", 16);
  const a = luminance(paper), b = luminance(ink);
  const contrast = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  const root = document.documentElement.style;
  root.setProperty("--wall", hex(paper));
  root.setProperty("--ink", contrast >= 4.5 ? hex(ink) : a > 0.18 ? "#000000" : "#ffffff");
}

const FULL = 800, SMALLEST = 440, STUCK_MS = 4000;
let studio = null, warm = false, turn = 0, wanted = false, drawing = false, movedAt = -1e9, movingSize = FULL, settle = 0;
// the fields changed since the last picture, and the version and fields of the last one that worked
let pending = {}, version = "", good = { version: "", fields: {} };
// the fields changed since javac was last given the source, which it does not have
let uncompiled = {};
// what the last exception showed, to take away once a picture works again
let stopped = "";
// set when there is no VM to draw with and none is coming
let dead = false;

// One picture at a time, always of the latest state. While something moves,
// pictures shrink on machines too slow for full size.
async function draw() {
  wanted = true;
  if (!studio || drawing) return;
  drawing = true;
  while (wanted && studio) {
    wanted = false;
    const changes = pending, moving = performance.now() - movedAt < 200;
    pending = {};
    try {
      const from = performance.now();
      // the first write to a new class runs its static initializer, which may never end either
      const work = (async () => {
        for (const [name, value] of Object.entries(changes)) await studio.java.set(name, value);
        return studio.java.draw(moving ? movingSize : FULL, turn);
      })();
      // the first pictures also download and compile, so only later ones have a limit
      const pixels = await (warm ? within(STUCK_MS, work, "no picture") : work);
      const ms = performance.now() - from;
      put(art, pixels);
      art.style.background = "none";
      colorPage(pixels[0]);
      if (err.textContent === stopped) err.textContent = "";
      good = { version, fields: { ...(version === good.version ? good.fields : {}), ...changes } };
      cap.textContent = (warm ? `Drawn by Java in ${Math.round(ms)} ms.` : "Drawn by Java.") + " Drag to turn it.";
      if (moving) {
        // aims at 13 ms a picture, to fit one in each screen refresh, moving part of the way there each time
        const fitting = movingSize * Math.sqrt(13 / ms);
        movingSize = Math.round(Math.max(SMALLEST, Math.min(FULL, 0.7 * movingSize + 0.3 * fitting)));
        clearTimeout(settle);
        settle = setTimeout(draw, 220);
      }
    } catch (e) {
      const exited = /VM has exited$/.test(e.message);
      if (exited || e.name === "Timeout") {
        err.textContent = exited ? "This version ended its JVM. Look for a call to System.exit."
          : `This version drew nothing for ${STUCK_MS / 1000} seconds, so it was stopped. Look for a loop that never ends.`;
        try { await restart(); } catch { dead = true; err.textContent += " Java did not start again. Reload the page."; }
      } else {
        err.textContent = stopped = "The program stopped: " + e.message;
        pending = { ...changes, ...pending };
      }
      cap.textContent = "The picture is from the last version that worked";
    }
  }
  drawing = false;
}
// A Java loop that never ends holds its VM forever, so that VM is replaced by a new one with the last version that worked.
async function restart() {
  studio.close();
  studio = null;
  const next = await openStudio();
  if (good.version) await next.java.load(good.version);
  for (const [name, value] of Object.entries(good.fields)) await next.java.set(name, value);
  version = good.version;
  studio = next;
}
const move = () => { movedAt = performance.now(); draw(); };

let dragX = null;
art.addEventListener("pointerdown", (e) => { dragX = e.clientX; art.setPointerCapture(e.pointerId); });
art.addEventListener("pointermove", (e) => {
  if (dragX === null) return;
  turn += (e.clientX - dragX) * 0.008;
  dragX = e.clientX;
  move();
});
for (const end of ["pointerup", "pointercancel"]) art.addEventListener(end, () => { dragX = null; });
art.addEventListener("keydown", (e) => {
  const step = { ArrowLeft: -0.08, ArrowRight: 0.08 }[e.key];
  if (step) { e.preventDefault(); turn += step; move(); }
});

// Finds a field's number in the source, but not in a line that is commented out: what is before it, and the number.
const literal = (name) => new RegExp(`(^(?:(?!//).)*?\\b${name}\\s*=\\s*)(-?(?:0x[\\da-f_]+|[\\d_]*\\.?[\\d_]+\\.?(?:e[-+]?\\d+)?[df]?))(?=\\s*[,;])`, "im");
// A dial changes the running program's field and the number in its source.
function setField(name, value, text) {
  const next = ed.value.replace(literal(name), (all, before) => before + text);
  if (next !== ed.value) {
    const at = area.scrollTop;
    ed.value = next;
    area.scrollTop = at;
  }
  pending[name] = uncompiled[name] = value;
}
function showDial(name, text) {
  $(name).value = text;
  $("o-" + name).textContent = text;
}
function setDial(name, text) {
  showDial(name, text);
  setField(name, Number(text), text);
}
const DIALS = ["across", "down", "fade"];
for (const name of DIALS) {
  $(name).addEventListener("input", (e) => { setDial(name, e.target.value); move(); });
}
for (const button of document.querySelectorAll(".pick")) {
  const { across, down, paper, ink } = button.dataset;
  let path = "M";
  for (let t = 0; t < 6.3; t += 0.05) path += `${(10 * Math.sin(across * t)).toFixed(1)} ${(10 * Math.sin(down * t + 0.9)).toFixed(1)} `;
  button.style.cssText = `--p:#${paper};--i:#${ink}`;
  button.querySelector("path").setAttribute("d", path);
  button.addEventListener("click", () => {
    setDial("across", across);
    setDial("down", down);
    setField("paper", parseInt(paper, 16), "0x" + paper);
    setField("ink", parseInt(ink, 16), "0x" + ink);
    draw();
  });
}

// ---- compiling: javac has a VM of its own, so it never holds up a drawing ----

let compiler = null, compileTimer = 0, edits = 0;
function openCompiler() {
  compiler ??= openStudio().then(async (s) => {
    try {
      await s.java.compile(area.defaultValue);
      return s.java;
    } catch (e) {
      s.close();
      throw e;
    }
  });
  compiler.catch(() => { compiler = null; });
  return compiler;
}
function compileSoon(delay) {
  clearTimeout(compileTimer);
  compileTimer = setTimeout(compile, delay);
}
async function compile() {
  const edit = ++edits;
  const slow = setTimeout(() => { cap.textContent = "Loading javac"; }, 400);
  try {
    const javac = await openCompiler();
    if (edit !== edits) return;
    uncompiled = {};
    const from = performance.now(), result = await javac.compile(ed.value), ms = Math.round(performance.now() - from);
    clearTimeout(slow);
    while (!dead && (drawing || !studio)) await wait(10);
    if (dead) {
      cap.textContent = "Java is not running";
      err.textContent = "Reload the page to try again.";
      return;
    }
    if (edit !== edits) return;
    const problem = result.startsWith("ok") ? await studio.java.load(result) : result;
    err.textContent = problem;
    if (problem) {
      cap.textContent = "The picture is from the last version that worked";
      return;
    }
    version = result;
    pending = { ...uncompiled };
    for (const name of DIALS) {
      const number = literal(name).exec(ed.value)?.[2].replaceAll("_", "") ?? "";
      const typed = /x/i.test(number) ? Number(number) : parseFloat(number);
      if (!Number.isNaN(typed)) showDial(name, String(typed));
    }
    await draw();
    if (!err.textContent) cap.textContent = `Compiled by javac in ${ms} ms`;
  } catch (e) {
    err.textContent = "The compiler failed: " + e.message;
    cap.textContent = "The picture is from the last version that worked";
  } finally {
    clearTimeout(slow);
  }
}
area.addEventListener("input", () => compileSoon(350));
area.addEventListener("focus", () => ready.then(openCompiler).catch(() => {}));

const ready = openStudio().then(async (s) => {
  studio = s;
  await draw();
  // Run what the first drag or click needs, so that it is loaded and compiled by then.
  while (drawing) await wait(10);
  drawing = true;
  await s.java.set("across", Number($("across").value));
  for (let i = 0; i < 6; i++) await s.java.draw(SMALLEST, turn);
  drawing = false;
  warm = true;
  if (wanted) draw();
});
ready.then(() => {
  // javac takes memory and 9 MB of downloads, so phones and saved data wait for a tap in the editor
  if (matchMedia("(pointer: fine)").matches && !navigator.connection?.saveData) openCompiler().catch(() => {});
}, (e) => { dead = true; cap.textContent = `Java did not start: ${e.message}. Reload to try again.`; });

// ---- the race ----

const PICTURES = 60, RACE_SIZE = 400, RACE_LIMIT_MS = 90_000;
const lanes = ["jw", "cj"].map((id) => {
  const lane = document.querySelector(".lane." + id);
  return { id, name: lane.querySelector("h3").textContent, canvas: lane.querySelector("canvas"), clock: lane.querySelector(".clock"), note: lane.querySelector("p") };
});
// The dot is outside the fixed-width digits, which would space it too widely.
const showTime = (clock, ms) => { clock.innerHTML = (ms / 1000).toFixed(2).replace(".", "<i>.</i>") + "<i> s</i>"; };
for (const lane of lanes) showTime(lane.clock, 0);

// Starts a runtime and has it draw, from nothing to the last picture.
async function runLane(lane, pictures, show) {
  const from = performance.now(), stop = new AbortController();
  const work = (async () => {
    const runtime = await openRuntime(lane.id, {
      async Java_Race_show(lib, pixels, i) { if (!stop.signal.aborted) show(pixels, i, performance.now() - from); },
    }, stop.signal);
    const code = await runtime.page.cheerpjRunMain("Race", JAR, String(RACE_SIZE), String(pictures));
    if (code !== 0) throw new Error(runtime.output().trim() || `exit code ${code}`);
  })();
  try { await within(RACE_LIMIT_MS, work, "it took too long"); } finally { stop.abort(); }
}

const go = $("go"), verdict = $("verdict");
let practiced = false;
async function practice() {
  go.textContent = "Downloading both";
  // the page's own VMs would take processor time from the race
  await within(20_000, Promise.allSettled([ready.then(() => compiler)])).catch(() => {});
  const tries = await Promise.allSettled(lanes.map(async (lane) => {
    lane.note.textContent = "Downloading, not timed";
    try {
      await runLane(lane, 1, () => {});
    } catch (e) {
      throw new Error(`${lane.name}: ${e.message}`);
    }
    lane.note.textContent = "Ready";
  }));
  const failed = tries.find((lane) => lane.reason);
  if (failed) throw failed.reason;
  practiced = true;
}
async function raceAll() {
  go.textContent = "Racing";
  for (const lane of lanes) Object.assign(lane, { time: 0, failed: false }).note.textContent = "Waiting for its turn";
  // In turns, because CheerpJ runs Java on the page's thread, and java-web would wait for that thread to show each picture.
  for (const lane of lanes) {
    const from = performance.now();
    let first = 0, running = true;
    lane.note.textContent = "Starting its JVM";
    const tick = () => {
      if (!running || lane.time) return;
      showTime(lane.clock, performance.now() - from);
      requestAnimationFrame(tick);
    };
    tick();
    try {
      await runLane(lane, PICTURES, (pixels, i, ms) => {
        put(lane.canvas, pixels);
        first ||= ms;
        if (i === PICTURES - 1) showTime(lane.clock, lane.time = ms);
        lane.note.textContent = `First picture at ${(first / 1000).toFixed(2)} s, ${i + 1} of ${PICTURES} drawn`;
      });
    } catch (e) {
      lane.failed = true;
      lane.time = 0;
      lane.note.textContent = "Stopped: " + e.message;
    }
    running = false;
  }
  const [winner, other] = [...lanes].sort((a, b) => a.time - b.time);
  if (lanes.every((lane) => lane.time)) {
    verdict.textContent = `${winner.name} finished ${((other.time - winner.time) / 1000).toFixed(2)} s ahead of ${other.name} on this machine, ${(other.time / winner.time).toFixed(1)} times as fast.`;
  }
}
go.addEventListener("click", async () => {
  go.disabled = true;
  verdict.textContent = "";
  for (const lane of lanes) {
    showTime(lane.clock, 0);
    lane.canvas.getContext("2d").clearRect(0, 0, lane.canvas.width, lane.canvas.height);
  }
  try {
    if (!practiced) await practice();
    await raceAll();
    go.textContent = "Race again";
  } catch (e) {
    for (const lane of lanes) lane.note.textContent = "Ready";
    verdict.textContent = `The race could not start. ${e.message}.`;
    go.textContent = "Try again";
  }
  go.disabled = false;
});
