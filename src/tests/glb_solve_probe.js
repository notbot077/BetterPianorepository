// Extracts glbSolve() from a hands3d.js and measures the joint angles it produces for random fingertip targets.
const fs = require("fs");
function load(file) {
  const src = fs.readFileSync(file, "utf8");
  const a = src.indexOf("function glbYaw("), b = src.indexOf("function renderGlbHands(");
  if (a < 0 || b < 0) throw new Error("glbSolve not found in " + file);
  const body = src.slice(a, b);
  const consts = "";
  const mk = new Function("THREE", "clamp", "GEO", consts + "let _qa, _zAxis; " + body + "; return glbSolve;");
  class Q { constructor() { this.a = 0; } setFromAxisAngle(ax, ang) { this.a = ang; return this; } premultiply() { return this; } }
  const THREE = { Quaternion: Q, Vector3: class { constructor() {} } };
  return mk(THREE, (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v), { ST_MAX: 1.5, YAW_REL: 0.42 });
}
function mkFinger(thumb) {
  const q = () => ({ quaternion: { a: 0, setFromAxisAngle(ax, ang) { this.a = ang; return { premultiply: () => {} }; } } });
  return { A: q(), M: q(), D: q(), J0: { x: 0, y: 0, z: 0 }, hang: 0, seg: thumb ? [[1.0, 0.1], [0.8, 0], [0.7, 0]] : [[1.3, 0.1], [1.0, 0], [0.8, 0]],
           axis: {}, thumb, yawMin: -0.4, yawMax: 0.4, bMax: thumb ? 1.35 : 1.9 };
}
function probe(file, label) {
  const solve = load(file);
  let rnd = 12345; const R = () => (rnd = (rnd * 1664525 + 1013904223) >>> 0) / 4294967296;
  let n = 0, dipOver = 0, maxDip = 0, maxStep = 0, hook = 0;
  for (const thumb of [false, true]) {
    const F = mkFinger(thumb);
    // random targets
    for (let k = 0; k < 4000; k++) {
      const T = { x: 0.3 + 3.8 * R(), y: (R() - 0.5) * 1.6, z: -3 + 4.5 * R() };
      const dr = 0.55 + 0.40 * R(), mb = 0.5 * R() * (R() < 0.5 ? 1 : 0);
      F._be = undefined; solve(F, T, 1, mb, dr, undefined, 1 / 60);
      const dip = F.D.quaternion.a, pip = F.M.quaternion.a; n++;
      if (dip > 1.4 + 1e-9) dipOver++;
      if (dip > maxDip) maxDip = dip;
      if (dip > 1.2) hook++;
    }
    // smooth path, per-frame joint speed (rad/s at 60 fps): a fast finger lift
    F._be = undefined; let prev = null;
    for (let f = 0; f < 240; f++) {
      const ph = f / 240 * Math.PI * 2, T = { x: 2.2 + 1.2 * Math.sin(ph * 3), y: 0, z: -1.2 + 1.8 * Math.max(0, Math.sin(ph * 6)) };
      solve(F, T, 1, 0.3, 0.8, undefined, 1 / 60);
      const cur = [F.M.quaternion.a, F.D.quaternion.a];
      if (prev) for (let j = 0; j < 2; j++) maxStep = Math.max(maxStep, Math.abs(cur[j] - prev[j]) * 60);
      prev = cur;
    }
  }
  console.log(label.padEnd(8), "targets:", n, "| DIP > 80 deg (1.40 rad):", dipOver, "| max DIP:", (maxDip * 180 / Math.PI).toFixed(0) + " deg", "| DIP > 69 deg:", hook, "| max joint speed on a fast path:", maxStep.toFixed(1), "rad/s");
}
for (const [f, l] of process.argv.slice(2).map((s) => s.split("="))) probe(f, l);
