// Regression test for the hand planner in hands3d.js (no browser needed): loads the file with stubbed globals,
// plans a synthetic piece for the whole length and runs the draw loop. Run from the project folder:
//     node tests/hands_planner_test.js
const vm = require("vm"), fs = require("fs"), path = require("path");
const stubEl = () => new Proxy(function () {}, { get: (t, p) => p === "value" ? "" : p === "checked" ? true : p === "style" ? {} : p === "parentNode" ? null : p === "firstElementChild" ? stubEl() : (() => stubEl()), set: () => true, apply: () => stubEl() });
const doc = { readyState: "complete", getElementById: () => null, createElement: () => stubEl(), addEventListener() {}, head: stubEl(), documentElement: stubEl(), body: stubEl() };
const WHITE = [0, 2, 4, 5, 7, 9, 11], keyByMidi = new Map();
let wi = 0;
for (let m = 21; m <= 108; m++) if (WHITE.includes(m % 12)) keyByMidi.set(m, { type: "white", localWIdx: wi++, note: m % 12 });
for (let m = 21; m <= 108; m++) if (!WHITE.includes(m % 12)) keyByMidi.set(m, { type: "black", localWIdx: keyByMidi.get(m - 1).localWIdx, note: m % 12 });

function piece(bars, dense) {
  const notes = []; let t = 0;
  for (let b = 0; b < bars; b++) {
    const base = 55 + ((b * 5) % 14);
    for (const o of dense ? [0, 4, 7] : [0]) if (b % 2 === 0 || o === 0) notes.push({ midi: base + o + [0, 2, 4, 5, 7, 9][b % 6], t0: t, dur: 0.3, velocity: 0.7, track: 0 });
    notes.push({ midi: base - 24 + [0, 7, 4, 7][b % 4], t0: t, dur: 0.4, velocity: 0.7, track: 1 });
    if (b % 8 === 0) for (const o of [0, 4, 7, 12, 16, 19]) notes.push({ midi: 45 + o, t0: t, dur: 0.4, velocity: 0.7, track: 1 });   // 6-note chords
    t += 0.2;
  }
  return notes.sort((a, b) => a.t0 - b.t0);
}

// tiny random bidirectional GRU in the JSON layout hands-ai.js expects (no self-test block): exercises the AI code path
function randomModel(H = 16, NF = 9, L = 2) {
  const r = (n, sc) => Array.from({ length: n }, () => (Math.random() - 0.5) * sc);
  const layers = [];
  for (let i = 0; i < L; i++) {
    const inp = i === 0 ? NF : 2 * H, d = () => ({ wih: r(3 * H * inp, 0.8), whh: r(3 * H * H, 0.8), bih: r(3 * H, 0.4), bhh: r(3 * H, 0.4) });
    layers.push({ fwd: d(), bwd: d() });
  }
  return { hidden: H, features: NF, layers, out: { w: r(5 * 2 * H, 1), b: r(5, 0.4) }, temp: 1.3 };
}

async function run(name, notes, drawSeconds, withAI) {
  const win = {}, activeNotesNow = new Map(), logs = [];
  const model = withAI ? JSON.stringify(randomModel()) : null;
  Object.assign(win, { activeNotesNow, window: win, document: Object.assign({}, doc, { baseURI: "http://localhost/", currentScript: null }), URL, atob: globalThis.atob, Uint8Array, notes, whiteW: 20, blackW: 12, blackH: 60, whiteH: 100, pianoY: 300, keyByMidi, noteDelay: 2,
    blackKeyShift: () => 0, canvas: { width: 1200, height: 700, getContext: () => stubEl() }, ctx: stubEl(), console: { info: (m) => logs.push(String(m)), warn: (...a) => logs.push("WARN " + a.map((x) => (x && x.message) || x).join(" ")), log: console.log },
    performance, setTimeout, localStorage: { getItem: () => null, setItem() {} }, requestAnimationFrame() {}, navigator: {}, location: { href: "" },
    fetch: () => model ? Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(model) }) : Promise.reject(new Error("no network in test")) });
  const c = vm.createContext(win);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "hands3d.js"), "utf8"), c, { filename: "hands3d.js" });
  if (withAI) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "hands-ai.js"), "utf8"), c, { filename: "hands-ai.js" });
    await win.HandsAI.ensure("models/fingering.json");
    if (!win.HandsAI.ready) { console.log("FAIL " + name + ": AI not ready: " + win.HandsAI.status); return false; }
  }
  const t0 = Date.now(), ok = await win.planWholePiece();
  let errs = 0;
  for (let T = 0; T < drawSeconds; T += 1 / 30) {
    activeNotesNow.clear();
    notes.forEach((n) => { if (n.t0 + 2 <= T && T <= n.t0 + 2 + n.dur) activeNotesNow.set(n.midi, { track: n.track, velocity: n.velocity, t0: n.t0, midi: n.midi }); });
    try { win.drawHands(T, 1 / 30); } catch (e) { errs++; if (errs < 3) console.log("  draw error:", e.message); }
  }
  const agree = [logs.find((l) => /agrees with the AI/.test(l))].filter(Boolean).join("\n     ");
  const habit = logs.find((l) => /repeated figures/.test(l));
  const pass = ok === true && errs === 0 && (!withAI || !!agree) && !!habit && !logs.some((l) => /^WARN/.test(l));
  console.log((pass ? "PASS " : "FAIL ") + name + ": " + notes.length + " notes, planned=" + ok + " in " + ((Date.now() - t0) / 1000).toFixed(1) + "s, draw errors=" + errs + (agree ? "\n     " + agree : "") + (habit ? "\n     " + habit : ""));
  if (!pass) logs.filter((l) => /^WARN/.test(l)).slice(0, 3).forEach((l) => console.log("     " + l));
  return pass;
}
(async () => {
  const r = [await run("sparse 1 min", piece(300, false), 15), await run("dense 5 min", piece(1500, true), 5),
             await run("sparse 1 min + AI model", piece(300, false), 15, true), await run("dense 5 min + AI model", piece(1500, true), 5, true)];
  process.exit(r.every(Boolean) ? 0 : 1);
})();