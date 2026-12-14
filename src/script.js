const REFERENCE_PIANO_WIDTH = 1920;
const REFERENCE_PIANO_HEIGHT = 180;
const PIANO_HEIGHT_RATIO = REFERENCE_PIANO_HEIGHT / REFERENCE_PIANO_WIDTH;
// User-adjustable multiplier on top of the default width-based ratio,
// driven by the "Key height" slider (50%-250%, default 100%).
let pianoHeightScale = 1;
function computePianoHeight(){
  return canvas.width * PIANO_HEIGHT_RATIO * pianoHeightScale;
}

let pianoHeight = REFERENCE_PIANO_HEIGHT;
let waterfallHeight = 1080;
let waterfallRadius = 6;
// Width (px, at base resolution) of the stroke drawn around each falling
// note. 0 = no outline (default/off).
let noteOutlineWidth = 0;
let canvas = document.getElementById('waterfall');
let ctx = canvas.getContext('2d');

let formatMode = "landscape";

// Canvas fills the browser window by default. Escape switches to a fixed size from "Piano width".
let isFullscreen = true;

// Master scale factor for every "fixed pixel" size used when drawing (particle radii,
// piano key corner radii, note fall speed, glow blur, line widths, etc). Everything that
// draws `SOME_CONSTANT * renderScale` was tuned against REFERENCE_PIANO_WIDTH, so this
// must always reflect canvas.width relative to that reference — not the internal export
// supersample factor, and not a hardcoded 1 — otherwise the exact same drawing code
// produces visibly different-looking proportions (smaller particles, squarer/more
// "kanciaste" piano keys, slower-looking falling notes) whenever the canvas size changes,
// e.g. between browser window widths or between different export resolutions.
let renderScale = 1;

function setCanvasSize(){
  if (isFullscreen) {
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
  } else {
    const pianoWidthVal = parseInt(document.getElementById('pianoWidth').value);
    if (formatMode === "shorts") {
      canvas.width = pianoWidthVal;
      canvas.height = Math.round(pianoWidthVal * 16 / 9);
    } else {
      canvas.width = pianoWidthVal;
      canvas.height = waterfallHeight;
    }
  }
  renderScale = canvas.width / REFERENCE_PIANO_WIDTH;
  canvas.classList.toggle('canvas-fullscreen', isFullscreen);
  pianoHeight = computePianoHeight();
  ctx.imageSmoothingEnabled = false;
}
setCanvasSize();

// Pointer position in canvas pixel space (not CSS space) for magnetism targeting.
function updatePointerFromEvent(clientX, clientY){
  const rect = canvas.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return;
  const scaleX = canvas.width / rect.width;
  const scaleY = canvas.height / rect.height;
  mouseX = (clientX - rect.left) * scaleX;
  mouseY = (clientY - rect.top) * scaleY;
}
canvas.addEventListener('mousemove', (e) => updatePointerFromEvent(e.clientX, e.clientY));
canvas.addEventListener('mouseleave', () => { mouseX = null; mouseY = null; });
canvas.addEventListener('touchmove', (e) => {
  if (e.touches && e.touches[0]) updatePointerFromEvent(e.touches[0].clientX, e.touches[0].clientY);
}, { passive: true });

// ------------------------- Play the piano by touch/click -------------------------
// Pointer Events so mouse/touch/multi-finger chords share one code path via qwertyNoteOn/Off.
function pianoKeyAtPoint(clientX, clientY){
  if (arPick || arActive()) return null;       // video overlay: there is no keyboard of ours to play, and clicks are used to mark corners
  if (view3DActive()) return window.Piano3DScene.pickMidi(clientX, clientY, canvas);
  const rect = canvas.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return null;
  const scaleX = canvas.width / rect.width;
  const scaleY = canvas.height / rect.height;
  const x = (clientX - rect.left) * scaleX;
  const y = (clientY - rect.top) * scaleY;
  if (y < pianoY || y > pianoY + whiteH || whiteW <= 0) return null;
  const ry = y - pianoY;

  // Black keys are drawn on top of the white keys, so hit-test them first
  // — otherwise a tap that visually lands on a black key would register on
  // the white key underneath it instead.
  if (ry <= blackH) {
    for (const k of blackKeys) {
      const bx = k.localWIdx * whiteW + whiteW - blackW / 2 + blackKeyShift(k.note);
      if (x >= bx && x <= bx + blackW) return k.midi;
    }
  }
  const wi = Math.floor(x / whiteW);
  if (wi >= 0 && wi < whiteKeys.length) return whiteKeys[wi].midi;
  return null;
}

const pianoTouchPointers = new Map(); // pointerId -> currently-sounding midi (or null while off the keys)

canvas.addEventListener('pointerdown', (e) => {
  const midi = pianoKeyAtPoint(e.clientX, e.clientY);
  if (midi === null) return;
  e.preventDefault();
  try { canvas.setPointerCapture(e.pointerId); } catch (err) {}
  pianoTouchPointers.set(e.pointerId, midi);
  qwertyNoteOn(midi, 100);
});

canvas.addEventListener('pointermove', (e) => {
  if (!pianoTouchPointers.has(e.pointerId)) return;
  const prevMidi = pianoTouchPointers.get(e.pointerId);
  const midi = pianoKeyAtPoint(e.clientX, e.clientY);
  if (midi === prevMidi) return;
  // Glissando: dragging a held finger/mouse across the keys stops the
  // previous note and starts the new one, just like sliding a finger
  // across a real keyboard. Sliding off the piano entirely just stops.
  if (prevMidi !== null) qwertyNoteOff(prevMidi);
  if (midi !== null) qwertyNoteOn(midi, 100);
  pianoTouchPointers.set(e.pointerId, midi);
});

function releasePianoPointer(e){
  if (!pianoTouchPointers.has(e.pointerId)) return;
  const midi = pianoTouchPointers.get(e.pointerId);
  if (midi !== null) qwertyNoteOff(midi);
  pianoTouchPointers.delete(e.pointerId);
}
canvas.addEventListener('pointerup', releasePianoPointer);
canvas.addEventListener('pointercancel', releasePianoPointer);
canvas.addEventListener('pointerleave', (e) => {
  // A captured touch keeps sending move/up events even once the pointer is
  // physically outside the canvas, so only treat leaving as "release" for
  // an uncaptured pointer type (mouse).
  if (e.pointerType === 'mouse') releasePianoPointer(e);
});

const waterfallScale = 180;
let pianoY = canvas.height - pianoHeight;
let saberY = pianoY - 2;
const defaultTrackColors = [
  "#569D11", "#376BAE", "#F57900", "#CB91D0", "#EE7878", "#E2D038"
];
let trackCount = 0, trackColors = [];
// Color for live QWERTY/MIDI notes, independent of per-track colors; falls back to trackColors[0].
let qwertyNoteColor = null;
function getQwertyNoteColor(){
  return qwertyNoteColor || trackColors[0] || defaultTrackColors[0];
}
// Dedicated gradient for those same live-played notes — independent from
// any file track's gradient, so it works with no file loaded and isn't
// tied to Track 1's own gradient setting.
let qwertyNoteGradientEnabled = false;
let qwertyNoteGradientColor2 = "#ffffff";
// Per-track gradient: when enabled for a track, its notes and key-press
// glow blend from trackColors[i] (top) to trackGradientColor2[i] (bottom)
// instead of a flat/shaded single color.
let trackGradientEnabled = [];
let trackGradientColor2 = [];
const lastMidi = 108;
const keyNames = ["A","A#","B","C","C#","D","D#","E","F","F#","G","G#"];
let keysTotal = 88;
let firstMidi = lastMidi - keysTotal + 1;
const keyMap = [];

let visibleKeysCount = 88;
let keyOffset = 0;

function buildKeyMap(){
  keyMap.length = 0;
  let pitch = firstMidi, whiteIdx = 0;
  for(let i=0;i<keysTotal;i++,pitch++){
    let noteIdx=(((pitch-21)%12)+12)%12, octave=Math.floor((pitch-12)/12);
    let isBlack=keyNames[noteIdx].includes('#');
    keyMap.push({midi:pitch, note:keyNames[noteIdx], octave:octave,
      type: isBlack?"black":"white", wIdx:isBlack?whiteIdx-1:whiteIdx});
    if(!isBlack) whiteIdx++;
  }
}
buildKeyMap();

function setKeysTotal(newTotal){
  keysTotal = newTotal;
  firstMidi = lastMidi - keysTotal + 1;
  buildKeyMap();

  const visibleKeysEl = document.getElementById('visibleKeys');
  visibleKeysEl.max = keysTotal;
  visibleKeysCount = Math.min(visibleKeysCount, keysTotal);
  visibleKeysEl.value = visibleKeysCount;
  document.getElementById('keyCountDisplay').textContent = visibleKeysCount;

  const maxOffset = keysTotal - visibleKeysCount;
  const offsetSlider = document.getElementById('keyOffset');
  offsetSlider.max = maxOffset;
  keyOffset = Math.min(keyOffset, maxOffset);
  offsetSlider.value = keyOffset;
  document.getElementById('keyOffsetDisplay').textContent = keyOffset;

  markPianoBaseDirty();
  recomputeVisibleKeyLists();
  drawWaterfall(0);
}

let whiteKeys = [];
let blackKeys = [];
let keyByMidi = new Map();
let whiteW = 0, whiteH = pianoHeight;
let blackW = 0, blackH = 0;

// Black key centering offsets (fraction of black key width), matching real piano layout.
const BLACK_KEY_SHIFT_FRAC = { "C#": -0.15, "D#": 0.17, "F#": -0.13, "G#": 0, "A#": 0.17 };
function blackKeyShift(note){
  return (BLACK_KEY_SHIFT_FRAC[note] || 0) * blackW * keyLookNum('stagger', 1);
}
// Piano panel "key shape" options live in window.KEYLOOK (see wireKeyLook); safe to call before it exists.
function keyLookNum(key, def){
  const v = window.KEYLOOK && window.KEYLOOK[key];
  return (typeof v === 'number' && isFinite(v)) ? v : def;
}

function recomputeVisibleKeyLists() {
  const startIdx = keyOffset;
  const endIdx = keyOffset + visibleKeysCount;
  const slice = keyMap.slice(startIdx, endIdx);

  const whitesOnly = slice.filter(k => k.type === "white");
  whitesOnly.forEach((k, idx) => k.localWIdx = idx);
  slice.forEach(k => {
    if (k.type === "white") return;
    let prevWhiteIndex = -1;
    for (let i = 0; i < slice.length; i++) {
      if (slice[i].midi === k.midi) break;
      if (slice[i].type === "white") prevWhiteIndex = slice[i].localWIdx;
    }
    k.localWIdx = prevWhiteIndex;
  });

  whiteKeys = slice.filter(k=>k.type==="white");
  blackKeys = slice.filter(k=>k.type==="black");

  keyByMidi = new Map();
  for(const k of whiteKeys) keyByMidi.set(k.midi, k);
  for(const k of blackKeys) keyByMidi.set(k.midi, k);

  whiteW = canvas.width/whiteKeys.length;
  whiteH = pianoHeight;
  blackW = whiteW*0.58*keyLookNum('blackWidth', 1);
  blackH = whiteH*keyLookNum('blackLength', 0.62);

  markPianoBaseDirty();
  if (window.__arFillVis) window.__arFillVis();
}

function updateVisibleKeys() {
  const visibleKeysEl = document.getElementById('visibleKeys');
  visibleKeysEl.max = keysTotal;
  visibleKeysCount = Math.min(keysTotal, parseInt(visibleKeysEl.value) || keysTotal);
  document.getElementById('keyCountDisplay').textContent = visibleKeysCount;

  const maxOffset = keysTotal - visibleKeysCount;
  const offsetSlider = document.getElementById('keyOffset');
  offsetSlider.max = maxOffset;
  if (keyOffset > maxOffset) {
    keyOffset = maxOffset;
    offsetSlider.value = keyOffset;
    document.getElementById('keyOffsetDisplay').textContent = keyOffset;
  }

  markPianoBaseDirty();
  recomputeVisibleKeyLists();
  drawWaterfall(0);
}

function updateKeyOffset() {
  const maxOffset = keysTotal - visibleKeysCount;
  keyOffset = Math.min(maxOffset, parseInt(document.getElementById('keyOffset').value));
  document.getElementById('keyOffsetDisplay').textContent = keyOffset;
  markPianoBaseDirty();
  recomputeVisibleKeyLists();
  drawWaterfall(0);
}

let pianoBaseCanvas = document.createElement('canvas');
let pianoBaseCtx = pianoBaseCanvas.getContext('2d');
let pianoBaseDirty = true;
function markPianoBaseDirty(){ pianoBaseDirty = true; }

// ---- Stage 1 of the Canvas2D -> Three.js/WebGL migration ----
// pianoRenderer3D toggles whether renderPianoBase() paints the keybed with
// Canvas2D (into pianoBaseCanvas, as before) or with the Piano3D WebGL
// renderer (into pianoBaseCanvasGL, a separate canvas element — a canvas's
// context type is fixed for its lifetime, so 2D and WebGL each need their
// own element). Either way the result ends up as an ordinary <canvas> that
// drawWaterfall() blits with ctx.drawImage(), so nothing downstream (saber,
// active-note glow, watermark, shadow) needs to know or care which renderer
// produced it.
let pianoRenderer3D = false;
let pianoBaseCanvasGL = document.createElement('canvas');
const pianoRenderer3DEl = document.getElementById('pianoRenderer3D');
if (pianoRenderer3DEl) {
  pianoRenderer3DEl.onchange = (e) => {
    const want = !!e.target.checked;
    if (want && !(window.Piano3D && window.Piano3D.available())) {
      // No WebGL / Three.js available in this browser — stay on 2D and
      // let the user know why the checkbox didn't take.
      e.target.checked = false;
      alert('WebGL is not available in this browser, so the WebGL renderer cannot be used. Staying on the 2D renderer.');
      return;
    }
    if (want) window.Piano3D.init(pianoBaseCanvasGL);
    pianoRenderer3D = want;
    markPianoBaseDirty();
    drawWaterfall(0);
  };
}

// ---- 3D piano view with FLAT notes ("3D piano view") ----
// The keyboard is rendered as real 3D geometry by Piano3DScene (perspective
// camera, tilted), while the waterfall — notes, saber, particles, glow,
// everything script.js already draws on the 2D canvas — stays flat: it is
// drawn exactly as before onto the 2D canvas, then pasted as a texture onto a
// tilted plane that runs from the keyboard into the distance. Notes are never
// extruded into solids. The result is blitted back onto the main canvas, so
// bloom/vignette, recording and export keep working unchanged.
let view3D = false;
let view3DTilt = 56; // view angle in DEGREES, 0..89 (0 = camera level with the keys)
// ---- Video overlay (AR): the person's own video is the picture, the notes are projected onto ITS keyboard ----
let arVisManual = false;       // true once the person picked the visible keys by hand (auto-detection then leaves them alone)
let arVis = null;              // which part of the app's keyboard the marked quad covers, in white-key units { lo, hi } (null = all of it; set when the camera does not see the whole keyboard)
let arLeanAuto = true, arLeanManual = 0.5;   // notes wall lean: automatic, or fixed by the slider (0 = upright .. 1 = flat)
let arReach = 1;                // how much of the available height above the keys the notes use (0.1 .. 1)
let arDepth = 1;                // scale of the note wall (1 = square pixels; larger = taller notes in perspective)
let _arLean = 0;               // 0 = notes stand upright, 1 = notes lie flat; follows the camera so the notes never collapse into a line
let arVideo = false;          // mode on/off (also needs a background video and at least one set of keyboard corners)
let arKeys = [];              // keyframes of the keyboard: [{ t: video seconds, q: [u0,v0,u1,v1,u2,v2,u3,v3] }], corners in 0..1 of the video frame:
                              //   far-left, far-right, near-right, near-left of the white keys. Several keyframes = the camera moves, the quad is interpolated.
let arPick = null;            // while the corners are being clicked: the points so far
let arKeyAlpha = 0.5;         // strength of the colour on pressed keys
let povCam = false;           // POV camera: pianist's-eye view that follows the playing hands along the keyboard (needs the 3D view)
let povZoom = 55;             // 0..100 how close the POV camera gets (0 = whole keyboard, 100 = about half of it)
let view3DParallax = 50;     // 0..100 — perspective strength: how 3D the keyboard looks (field of view)
// 0 = bardzo płasko (15° nad klawiaturą), 100 = prawie prosto z góry (89°).
function view3DTiltToDeg(v){ return Math.max(0, Math.min(89, +v || 0)); }
const sceneGLCanvas = document.createElement('canvas');
const bg3DCanvas = document.createElement('canvas');
const bg3DCtx = bg3DCanvas.getContext('2d');

function view3DActive(){
  return (view3D || arActive()) && !sheetMusicMode && !!(window.Piano3DScene && window.Piano3DScene.available());
}

function syncView3DUi(){
  const row = document.getElementById('view3DTiltRow');
  if (row) row.style.display = view3D ? '' : 'none';
  const disp = document.getElementById('view3DTiltDisplay');
  if (disp) disp.textContent = view3DTilt + '\u00b0';
  { const r = document.getElementById('view3DParallaxRow'); if (r) r.style.display = view3D ? '' : 'none'; }
  const pd = document.getElementById('view3DParallaxDisplay');
  if (pd) pd.textContent = String(view3DParallax);
  { const r = document.getElementById('povCamRow'); if (r) r.style.display = view3D ? '' : 'none'; }
  { const r = document.getElementById('povZoomRow'); if (r) r.style.display = (view3D && povCam) ? '' : 'none'; }
  const pz = document.getElementById('povZoomDisplay');
  if (pz) pz.textContent = String(povZoom);
}

const view3DEl = document.getElementById('view3D');
if (view3DEl) {
  view3DEl.onchange = (e) => {
    const want = !!e.target.checked;
    if (want && !(window.Piano3DScene && window.Piano3DScene.available())) {
      e.target.checked = false;
      alert('WebGL is not available in this browser, so the 3D piano view cannot be used.');
      return;
    }
    view3D = want;
    syncView3DUi();
    markPianoBaseDirty();
    drawWaterfall(playing ? (performance.now()/1000 - startTime) : 0);
  };
}
const view3DTiltEl = document.getElementById('view3DTilt');
if (view3DTiltEl) {
  view3DTiltEl.oninput = () => {
    view3DTilt = Math.max(0, Math.min(89, parseInt(view3DTiltEl.value, 10) || 0));
    syncView3DUi();
    if (view3D && !playing) drawWaterfall(0);
  };
}
const view3DParallaxEl = document.getElementById('view3DParallax');
if (view3DParallaxEl) {
  view3DParallaxEl.value = view3DParallax;
  view3DParallaxEl.oninput = () => {
    view3DParallax = Math.max(0, Math.min(100, parseInt(view3DParallaxEl.value, 10) || 0));
    syncView3DUi();
    if (view3D && !playing) drawWaterfall(0);
  };
}
const povCamEl = document.getElementById('povCam');
if (povCamEl) {
  povCamEl.onchange = (e) => { povCam = !!e.target.checked; syncView3DUi(); if (view3D && !playing) drawWaterfall(0); };
}
const povZoomEl = document.getElementById('povZoom');
if (povZoomEl) {
  povZoomEl.value = povZoom;
  povZoomEl.oninput = () => {
    povZoom = Math.max(0, Math.min(100, parseInt(povZoomEl.value, 10) || 0));
    syncView3DUi();
    if (view3D && !playing) drawWaterfall(0);
  };
}
syncView3DUi();

// POV camera focus: where on the keyboard (canvas px) the hands are / are going. Sounding notes count fully, notes that start
// within the next 0.6 s pull the camera gently ahead of the hands, so it arrives before a jump instead of after it.
let _povFocus = null;
function povKeyX(midi){
  const k = keyByMidi.get(midi);
  if (!k || !(k.localWIdx >= 0)) return null;
  return k.type === 'white' ? k.localWIdx * whiteW + whiteW / 2 : k.localWIdx * whiteW + whiteW + blackKeyShift(k.note);
}
function povFocusX(curT){
  let sx = 0, sw = 0;
  for (const midi of activeNotesNow.keys()) { const x = povKeyX(midi); if (x != null) { sx += x; sw += 1; } }
  const T1 = curT + 0.6;
  let lo = 0, hi = notes.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (notes[m].t0 < curT) lo = m + 1; else hi = m; }
  for (let i = lo; i < notes.length && notes[i].t0 < T1; i++) {
    const x = povKeyX(notes[i].midi);
    if (x != null) { const w = 0.2 + 0.6 * (1 - (notes[i].t0 - curT) / 0.6); sx += x * w; sw += w; }
  }
  if (sw > 0) _povFocus = sx / sw;           // nothing playing: stay where the hands were
  return _povFocus;
}

// ============================ VIDEO OVERLAY (AR) ============================
function arActive(){
  return arVideo && !arPick && !!bgVideo && bgVideo.videoWidth > 0 && arKeys.length > 0;
}
// where the video frame sits on the canvas (same maths as drawBackgroundVideoCPU)
function arFitRect(){
  const cw = canvas.width, ch = canvas.height, iw = bgVideo.videoWidth || 1, ih = bgVideo.videoHeight || 1;
  if (bgImageFit === 'stretch' || bgImageFit === 'tile') return { dx: 0, dy: 0, dw: cw, dh: ch };
  const s = bgImageFit === 'cover' ? Math.max(cw / iw, ch / ih) : Math.min(cw / iw, ch / ih);
  const dw = iw * s, dh = ih * s;
  return { dx: (cw - dw) / 2, dy: (ch - dh) / 2, dw, dh };
}
const _arQ = new Array(8).fill(0);
function arQuadAt(t){
  const k = arKeys, n = k.length;
  if (n === 1 || t <= k[0].t) return k[0].q;
  if (t >= k[n - 1].t) return k[n - 1].q;
  let lo = 0, hi = n - 1;                                         // binary search: an auto-tracked file has hundreds of keyframes
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (k[m].t <= t) lo = m; else hi = m; }
  const a = k[lo], b = k[hi], gap = Math.max(1e-6, b.t - a.t);
  let f = (t - a.t) / gap;
  if (gap > 1) f = f * f * (3 - 2 * f);                           // far-apart hand-made keyframes ease in and out; dense tracked ones are linear
  for (let j = 0; j < 8; j++) _arQ[j] = a.q[j] + (b.q[j] - a.q[j]) * f;
  return _arQ;
}
// 3x3 homography (row-major, h33 = 1) that maps 4 points src[i] -> dst[i]; null if the corners are degenerate
function solveHomography(src, dst){
  const A = [];
  for (let i = 0; i < 4; i++) {
    const x = src[i][0], y = src[i][1], u = dst[i][0], v = dst[i][1];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
  }
  for (let c = 0; c < 8; c++) {                                  // Gauss-Jordan with partial pivoting
    let p = c;
    for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    if (Math.abs(A[p][c]) < 1e-12) return null;
    [A[c], A[p]] = [A[p], A[c]];
    for (let r = 0; r < 8; r++) {
      if (r === c) continue;
      const f = A[r][c] / A[c][c];
      for (let k = c; k < 9; k++) A[r][k] -= f * A[c][k];
    }
  }
  return [A[0][8] / A[0][0], A[1][8] / A[1][1], A[2][8] / A[2][2], A[3][8] / A[3][3], A[4][8] / A[4][4], A[5][8] / A[5][5], A[6][8] / A[6][6], A[7][8] / A[7][7], 1];
}
// layer geometry -> canvas pixels: returns { Hw (world X, world Y up -> canvas px), Hu (unit keyboard rect -> canvas px) } for the current video time
let arFov = 70;                // horizontal field of view of the camera that filmed the video (phone ~65-75, wide POV / action cam ~90-120)
let arUpright = true;          // notes stand upright behind the keys (like a screen) instead of lying flat and stretching toward the horizon
// Homography (canvas px) of a VERTICAL wall that stands on the keyboard's back edge, from the flat keyboard homography Hw.
// Input of the result: (X, Yworld = h - layerY, 1), same convention as Hw. Returns null when the geometry is not usable.
function arWallHomography(Hw, cx, cy, Yw0, size, kY, fFix, lean){
  kY = kY > 0 ? kY : 1;                                           // real depth per layer px of depth (keys are ~6.4 times longer than wide)
  const col = (j, k) => [(Hw[j] - cx * Hw[6 + j]) * k, (Hw[3 + j] - cy * Hw[6 + j]) * k, Hw[6 + j] * k];
  const A = col(0, 1), B = col(1, 1 / kY), C = col(2, 1);        // B now per unit of REAL depth, so both axes share one metric
  const fDef = 0.9 * size;                                        // typical phone / camera: focal length ~ image width
  // unknown f from two constraints on the plane's axes a, b (a.b = 0 and |a| = |b|); g = 1 / f^2, least squares
  const P = A[0] * B[0] + A[1] * B[1], Q = A[2] * B[2];
  const R = A[0] * A[0] + A[1] * A[1] - B[0] * B[0] - B[1] * B[1], S = A[2] * A[2] - B[2] * B[2];
  const dd = P * P + R * R;
  let f = fDef;
  if (fFix > 0) f = fFix;
  else if (dd > 1e-12) { const g = -(P * Q + R * S) / dd; if (g > 0) f = Math.max(0.5 * fDef, Math.min(2.5 * fDef, 1 / Math.sqrt(g))); }
  const sg = C[2] < 0 ? -1 : 1;
  const a = [sg * A[0] / f, sg * A[1] / f, sg * A[2]], b = [sg * B[0] / f, sg * B[1] / f, sg * B[2]], c = [sg * C[0] / f, sg * C[1] / f, sg * C[2]];
  const lam = (Math.hypot(a[0], a[1], a[2]) + Math.hypot(b[0], b[1], b[2])) / 2;
  if (!(lam > 1e-9) || !(c[2] > 0)) return null;
  let e = [(a[1] * b[2] - a[2] * b[1]) / lam, (a[2] * b[0] - a[0] * b[2]) / lam, (a[0] * b[1] - a[1] * b[0]) / lam];   // plane normal, length ~ lam
  const bw = [b[0] * kY, b[1] * kY, b[2] * kY];                    // b per layer px of depth (as in Hw)
  const p0 = [c[0] + Yw0 * bw[0], c[1] + Yw0 * bw[1], c[2] + Yw0 * bw[2]];
  const L = 0.2 * size;
  if (!(p0[2] > 1e-9) || !(p0[2] + L * e[2] > 1e-9)) e = e.map(v => -v);
  const v0 = p0[1] / p0[2], v1 = (p0[1] + L * e[1]) / (p0[2] + L * e[2]);
  if (v1 > v0) e = e.map(v => -v);                                // "up" must go up in the picture
  if (lean > 0) e = e.map((v, i) => v * (1 - lean) + bw[i] * lean);   // lean the wall back towards the flat keyboard plane (lean 1 = exactly flat)
  const c3 = [c[0] + Yw0 * (bw[0] - e[0]), c[1] + Yw0 * (bw[1] - e[1]), c[2] + Yw0 * (bw[2] - e[2])];
  const K = (v) => [f * v[0] + cx * v[2], f * v[1] + cy * v[2], v[2]];
  const k1 = K(a), k2 = K(e), k3 = K(c3);
  const H = [k1[0], k2[0], k3[0], k1[1], k2[1], k3[1], k1[2], k2[2], k3[2]];
  return H.every(isFinite) ? H : null;
}
let _arGoodQ = null;
// a keyboard outline must be a convex quad of sensible size; anything else (a bad tracking step) would stretch the whole overlay
function arQuadOk(P){
  let pos = 0, neg = 0, area = 0;
  for (let i = 0; i < 4; i++) {
    const a = P[i], b = P[(i + 1) % 4], c = P[(i + 2) % 4];
    const cr = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    if (cr > 0) pos++; else neg++;
    area += a[0] * b[1] - b[0] * a[1];
  }
  if (!(pos === 4 || neg === 4)) return false;
  const top = Math.hypot(P[1][0] - P[0][0], P[1][1] - P[0][1]), bot = Math.hypot(P[2][0] - P[3][0], P[2][1] - P[3][1]);
  if (!(top > 8 && bot > 8) || Math.max(top, bot) / Math.min(top, bot) > 3) return false;     // far edge cannot be 3x narrower than the near edge
  return Math.abs(area) / 2 > 400;
}
function arVisRange(){
  const n = whiteKeys.length || 1;
  if (arVis && isFinite(arVis.lo) && isFinite(arVis.hi) && arVis.hi - arVis.lo >= 2) return { lo: arVis.lo, hi: arVis.hi };
  return { lo: 0, hi: n };
}
// the smallest lean (0 = upright .. 1 = flat) at which the notes area is really usable: most of its height stays in front of the camera
// and inside the picture, and it covers a decent part of the picture above the keys
function arPickLean(Hw, cx, cy, Yw0, size, kY, fFix){
  const H0 = arWallHomography(Hw, cx, cy, Yw0, size, kY, fFix, 0);
  if (!H0) return 1;
  const w = canvas.width, h = canvas.height, L = pianoY, stepY = Math.max(2, L / 160);
  const proj = (H, X, Yw) => { const ww = H[6] * X + H[7] * Yw + H[8]; return ww > 0.05 ? (H[3] * X + H[4] * Yw + H[5]) / ww : null; };
  const measure = (H) => {                                     // same test the renderer uses to decide how far up the notes can go
    let last = Yw0, ytop = proj(H, w / 2, Yw0);
    for (let y = pianoY; y >= 0; y -= stepY) {
      const Yw = h - y;
      let bad = false;
      for (let sx = 0; sx <= 1; sx += 0.5) { const yy = proj(H, sx * w, Yw); if (yy === null || yy < -0.1 * h) { bad = true; break; } }
      if (bad) break;
      last = Yw; ytop = proj(H, w / 2, Yw);
    }
    return { usable: (last - Yw0) / Math.max(1, L), top: ytop };
  };
  const yb = proj(H0, w / 2, Yw0);
  if (yb === null) return 1;                                   // the keys' back edge cannot even be projected (camera very close): flat is the safe choice
  if (!(yb > 4)) return 0;                                     // keys at the very top of the picture: nothing to improve
  const target = Math.min(0.9 * yb, Math.max(0.28 * h, 0.5 * yb));
  for (let l = 0; l <= 1.0001; l += 0.1) {
    const H = l === 0 ? H0 : arWallHomography(Hw, cx, cy, Yw0, size, kY, fFix, Math.min(1, l));
    if (!H) continue;
    const m = measure(H);
    if (m.usable >= 0.7 && m.top !== null && yb - Math.max(0, m.top) >= target) return Math.min(1, l);
  }
  return 1;
}
function arHomography(){
  const q = arQuadAt(bgVideo.currentTime || 0), fr = arFitRect(), P = [];
  for (let i = 0; i < 4; i++) P.push([fr.dx + q[2 * i] * fr.dw, fr.dy + q[2 * i + 1] * fr.dh]);
  if (!arQuadOk(P)) { if (!_arGoodQ) return null; P.length = 0; for (const p of _arGoodQ) P.push(p.slice()); }
  else _arGoodQ = P.map(p => p.slice());
  const Hu = solveHomography([[0, 0], [1, 0], [1, 1], [0, 1]], P);     // unit square (the whole row of white keys) -> the marked quad
  if (!Hu) return null;
  const h = canvas.height, sy = 1 / whiteH, ty = (h - pianoY) / whiteH;
  // the marked quad covers the white keys vis.lo .. vis.hi (the whole keyboard unless the camera cuts it off)
  const vis = arVisRange(), xLo = vis.lo * whiteW, sx = 1 / Math.max(1, (vis.hi - vis.lo) * whiteW), ox = -xLo * sx;
  // layer px (X, Yworld = h - layerY) -> unit keyboard coords (s = (X - xLo) / span, t = (layerY - pianoY) / whiteH), then Hu
  const Hw = [Hu[0] * sx, -Hu[1] * sy, Hu[0] * ox + Hu[1] * ty + Hu[2], Hu[3] * sx, -Hu[4] * sy, Hu[3] * ox + Hu[4] * ty + Hu[5], Hu[6] * sx, -Hu[7] * sy, Hu[6] * ox + Hu[7] * ty + Hu[8]];
  let Hwall = null;
  if (arUpright) {
    const cxv = fr.dx + fr.dw / 2, cyv = fr.dy + fr.dh / 2;
    const fFix = (fr.dw / 2) / Math.tan(arFov * Math.PI / 360);               // focal length (px) from the horizontal field of view
    const kY = 6.4 * whiteW / whiteH * arDepth;                               // a key is ~6.4 times longer than wide (x the depth slider)
    // A wall standing on the keys is seen edge-on from a high camera (phone held above the keys) and collapses into a line: the notes
    // vanish. So lean it back, just as far as needed for it to take a sensible part of the picture (smoothly, no jumps).
    const want = arLeanAuto ? arPickLean(Hw, cxv, cyv, h - pianoY, fr.dw, kY, fFix) : arLeanManual;
    _arLean = (playing && arLeanAuto) ? _arLean + (want - _arLean) * 0.15 : want;
    if (_arLean < 0.97) Hwall = arWallHomography(Hw, cxv, cyv, h - pianoY, fr.dw, kY, fFix, _arLean);
  }
  return { Hw, Hu, Hwall };
}
function arComposite(hasBackdrop, curT, dt){
  const S = window.Piano3DScene;
  if (!S.init(sceneGLCanvas)) return;
  const w = canvas.width, h = canvas.height;
  const hm = arHomography();
  if (!hm) return;
  const Hu = hm.Hu;
  // how far above the keys the notes can be shown: stop where the perspective runs out (w -> 0) or the picture ends
  let y0 = pianoY;
  const stepY = Math.max(2, pianoY / 160);
  scan: for (let y = pianoY; y >= 0; y -= stepY) {
    const t = (y - pianoY) / whiteH;
    for (let s = 0; s <= 1; s += 0.5) {
      const wd = Hu[6] * s + Hu[7] * t + Hu[8];
      if (!(wd > 0.02) || wd < 0.3 * (Hu[6] * s + Hu[8])) break scan;        // stop once the perspective has shrunk the depth to < 30 % of the keys'
      if ((Hu[3] * s + Hu[4] * t + Hu[5]) / wd < -0.2 * h) break scan;
    }
    y0 = y;
  }
  y0 = pianoY - (pianoY - y0) * arReach;
  y0 = Math.min(y0, pianoY - whiteH * 0.5);
  const rects = [];
  for (const [midi, a] of activeNotesNow) {
    const k = keyByMidi.get(midi);
    if (!k || !(k.localWIdx >= 0)) continue;
    const c = toHex6(resolveKeyColor(a, curT || 0));
    if (k.type === 'white') rects.push({ x: k.localWIdx * whiteW, y: pianoY, w: whiteW, h: whiteH, c, b: 0 });
    else rects.push({ x: k.localWIdx * whiteW + whiteW - blackW / 2 + blackKeyShift(k.note), y: pianoY, w: blackW, h: blackH, c, b: 1 });
  }
  let ok = false;
  try {
    if (hm.Hwall) {
      // upright notes: the part above the keys is a wall standing on the keyboard's back edge; the key row stays flat. Same frame, two passes.
      const Hv = hm.Hwall;
      let yw = pianoY;
      for (let y = pianoY; y >= 0; y -= stepY) {
        let bad = false;
        for (let sx = 0; sx <= 1; sx += 0.5) {
          const X = sx * w, Yw = h - y, ww = Hv[6] * X + Hv[7] * Yw + Hv[8];
          if (!(ww > 0.05) || (Hv[3] * X + Hv[4] * Yw + Hv[5]) / ww < -0.1 * h) { bad = true; break; }
        }
        if (bad) break;
        yw = y;
      }
      yw = pianoY - (pianoY - yw) * arReach;
      yw = Math.min(yw, pianoY - 2);
      ok = S.renderOverlay({ width: w, height: h, layerCanvas: canvas, backdropCanvas: hasBackdrop ? bg3DCanvas : null, clearColor: bgColor,
        H: Hv, y0: Math.max(0, yw), y1: pianoY, keyRects: [], keyAlpha: arKeyAlpha });
      if (ok) ok = S.renderOverlay({ width: w, height: h, layerCanvas: canvas, backdropCanvas: null, clearColor: bgColor,
        H: hm.Hw, y0: pianoY, y1: pianoY + whiteH, keyRects: rects, keyAlpha: arKeyAlpha, keepFrame: true });
    } else {
      ok = S.renderOverlay({ width: w, height: h, layerCanvas: canvas, backdropCanvas: hasBackdrop ? bg3DCanvas : null, clearColor: bgColor,
        H: hm.Hw, y0: Math.max(0, y0), y1: pianoY + whiteH, keyRects: rects, keyAlpha: arKeyAlpha });
    }
  }
  catch (err) { if (!arComposite._warned) { arComposite._warned = true; console.error('video overlay failed:', err); } return; }
  if (!ok) return;
  if (typeof ctx.reset === 'function') ctx.reset(); else { canvas.width = canvas.width; }
  ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
  ctx.drawImage(sceneGLCanvas, 0, 0, w, h);
}
// ---- marking the keyboard: 4 clicks on the video ----
const AR_HINTS = ['1/4: click the FAR-LEFT corner of the white keys (back edge, lowest key)', '2/4: FAR-RIGHT corner (back edge, highest key)', '3/4: NEAR-RIGHT corner (front edge, highest key)', '4/4: NEAR-LEFT corner (front edge, lowest key)'];
function arSetHint(t){ const e = document.getElementById('arHint'); if (e) e.textContent = t || ''; }
function arRedraw(){ try { drawWaterfall(playing ? (performance.now() / 1000 - startTime) : 0); } catch (e) {} }
function arStoreKey(){
  const f = document.getElementById('bgVideoFile') && document.getElementById('bgVideoFile').files && document.getElementById('bgVideoFile').files[0];
  return f ? 'arKeys:' + f.name + ':' + f.size : null;
}
function arSave(){ try { const k = arStoreKey(); if (k) { localStorage.setItem(k, JSON.stringify(arKeys)); localStorage.setItem(k + ':vis', JSON.stringify(arVis)); } } catch (e) {} }
function arLoad(){ try { const k0 = arStoreKey(), sv = k0 && localStorage.getItem(k0 + ':vis'); if (sv) { const v = JSON.parse(sv); arVis = (v && isFinite(v.lo) && isFinite(v.hi)) ? { lo: +v.lo, hi: +v.hi } : null; arFillVisSelects(); } } catch (e) {}
  try { const k = arStoreKey(), s = k && localStorage.getItem(k); if (s) { const v = JSON.parse(s); if (Array.isArray(v)) arKeys = v.filter(o => o && isFinite(o.t) && Array.isArray(o.q) && o.q.length === 8); } } catch (e) {} }
// keyframes made by track_keyboard.py:  { keys: [{ t, q: [8 numbers, 0..1 of the frame] }] }  (a bare array works too)
// ---- which keys the camera sees (partly visible keyboard) ----
function arFillVisSelects(){
  const lo = document.getElementById('arVisLo'), hi = document.getElementById('arVisHi');
  if (!lo || !hi) return;
  const n = whiteKeys.length;
  if (lo.options.length !== n) {
    lo.innerHTML = ''; hi.innerHTML = '';
    whiteKeys.forEach((k, i) => { const t = k.note + k.octave; lo.add(new Option(t, String(i))); hi.add(new Option(t, String(i))); });
  }
  const v = arVisRange();
  lo.value = String(Math.max(0, Math.min(n - 1, Math.round(v.lo))));
  hi.value = String(Math.max(0, Math.min(n - 1, Math.round(v.hi) - 1)));
}
window.__arFillVis = arFillVisSelects;
function arVisChanged(){
  const lo = document.getElementById('arVisLo'), hi = document.getElementById('arVisHi');
  let a = parseInt(lo.value, 10), b = parseInt(hi.value, 10) + 1;
  if (!(b - a >= 2)) { arSetHint('Pick at least two keys.'); arFillVisSelects(); return; }
  arVis = (a === 0 && b === whiteKeys.length) ? null : { lo: a, hi: b };
  arVisManual = true;
  arSave(); arRedraw();
}
function arSyncUi(){
  const row = document.getElementById('arRow');
  if (row) row.style.display = arVideo ? '' : 'none';
  arFillVisSelects();
  const cb = document.getElementById('arVideo');
  if (cb) cb.checked = arVideo;
}
function arStartPick(){
  if (!bgVideo) { arSetHint('Load your video first (Background -> Video).'); return; }
  arPick = [];
  arSetHint(AR_HINTS[0]);
  arRedraw();
}
function arFinishPick(){
  const t = bgVideo.currentTime || 0, q = [].concat.apply([], arPick);
  arPick = null;
  const i = arKeys.findIndex(k => Math.abs(k.t - t) < 0.3);
  if (i >= 0) arKeys[i] = { t, q }; else arKeys.push({ t, q });
  arKeys.sort((a, b) => a.t - b.t);
  arSave();
  arSetHint('Keyframes: ' + arKeys.length + '. If the camera moves, scrub to another moment and mark the corners again.');
  arRedraw();
}
canvas.addEventListener('pointerdown', (e) => {
  if (!arPick) return;
  e.preventDefault(); e.stopImmediatePropagation();
  const r = canvas.getBoundingClientRect();
  if (!r.width || !r.height) return;
  const cx = (e.clientX - r.left) * canvas.width / r.width, cy = (e.clientY - r.top) * canvas.height / r.height, fr = arFitRect();
  arPick.push([(cx - fr.dx) / fr.dw, (cy - fr.dy) / fr.dh]);
  if (arPick.length >= 4) arFinishPick(); else { arSetHint(AR_HINTS[arPick.length]); arRedraw(); }
}, true);
function drawArMarkers(){
  if (!arPick || !bgVideo) return;
  const fr = arFitRect(), pts = arPick.map(p => [fr.dx + p[0] * fr.dw, fr.dy + p[1] * fr.dh]), r = Math.max(5, canvas.width / 220);
  ctx.save();
  ctx.lineWidth = Math.max(2, r / 3); ctx.strokeStyle = '#ffd400'; ctx.fillStyle = '#ffd400';
  ctx.beginPath(); pts.forEach((p, i) => i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])); if (pts.length === 3) ctx.closePath(); ctx.stroke();
  pts.forEach((p, i) => { ctx.beginPath(); ctx.arc(p[0], p[1], r, 0, 6.2832); ctx.fill(); ctx.fillStyle = '#000'; ctx.font = (r * 2) + 'px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(String(i + 1), p[0], p[1]); ctx.fillStyle = '#ffd400'; });
  ctx.restore();
}
{
  const cb = document.getElementById('arVideo');
  if (cb) cb.onchange = (e) => { arVideo = !!e.target.checked; if (arVideo && !arKeys.length) arLoad(); if (!arVideo) arPick = null; arSyncUi(); arSetHint(arKeys.length ? 'Keyframes: ' + arKeys.length : 'Press "Mark keyboard corners", then click the 4 corners on the video.'); arRedraw(); };
  const pb = document.getElementById('arPickBtn'); if (pb) pb.onclick = arStartPick;
  { const a = document.getElementById('arVisLo'), b = document.getElementById('arVisHi'), c = document.getElementById('arVisAll');
    if (a) a.onchange = arVisChanged; if (b) b.onchange = arVisChanged;
    if (c) c.onclick = () => { arVis = null; arVisManual = false; arSave(); arFillVisSelects(); arRedraw(); arSetHint('Whole keyboard.'); }; }
  const cl = document.getElementById('arClearBtn'); if (cl) cl.onclick = () => { arKeys = []; arPick = null; arVis = null; arVisManual = false; arSave(); arFillVisSelects(); arSetHint('Cleared.'); arRedraw(); };
  const fv = document.getElementById('arFov');
  if (fv) { fv.value = arFov; fv.oninput = () => { arFov = Math.max(30, Math.min(140, parseFloat(fv.value) || 70)); if (!playing) arRedraw(); }; }
  const povBtn = document.getElementById('arPovBtn'), pf = document.getElementById('arPovFile');
  if (povBtn && pf) {
    povBtn.onclick = () => pf.click();
    pf.onchange = () => {
      const f = pf.files && pf.files[0];
      if (!f) return;
      const main = document.getElementById('bgVideoFile');
      try { const dt = new DataTransfer(); dt.items.add(f); main.files = dt.files; } catch (e) { arSetHint('This browser cannot hand the file over; use Background -> Video instead.'); return; }
      arKeys = []; arVideo = true; arSyncUi();
      main.dispatchEvent(new Event('change', { bubbles: true }));
      arSetHint('Loading your video...');
      let tries = 0;
      const wait = setInterval(() => {                           // the background video becomes ready asynchronously
        if (bgVideo && bgVideo.videoWidth > 0 && bgVideo.src && bgVideo.src.indexOf('blob:') === 0 && bgVideo.readyState >= 2) { clearInterval(wait); arLoad(); if (!arKeys.length) arStartPick(); }
        else if (++tries > 200) { clearInterval(wait); arSetHint('The video did not load.'); }
      }, 100);
      pf.value = '';
    };
  }
  { // perspective sliders (saved in the browser)
    const g = id => document.getElementById(id);
    let st = {}; try { st = JSON.parse(localStorage.getItem('bp_arPersp') || '{}') || {}; } catch (e) {}
    if (isFinite(st.fov)) arFov = st.fov;
    if (typeof st.auto === 'boolean') arLeanAuto = st.auto;
    if (isFinite(st.lean)) arLeanManual = Math.max(0, Math.min(1, st.lean));
    if (isFinite(st.reach)) arReach = Math.max(0.1, Math.min(1, st.reach));
    if (isFinite(st.depth)) arDepth = Math.max(0.3, Math.min(3, st.depth));
    const save = () => { try { localStorage.setItem('bp_arPersp', JSON.stringify({ fov: arFov, auto: arLeanAuto, lean: arLeanManual, reach: arReach, depth: arDepth })); } catch (e) {} };
    const show = (id, txt) => { const e = g(id); if (e) e.textContent = txt; };
    const sync = () => {
      const f = g('arFov'); if (f) f.value = arFov; show('arFovVal', Math.round(arFov) + '\u00b0');
      const a = g('arLeanAuto'); if (a) a.checked = arLeanAuto;
      const l = g('arLean'); if (l) { l.value = Math.round(arLeanManual * 100); l.disabled = arLeanAuto; } show('arLeanVal', arLeanAuto ? 'auto' : Math.round(arLeanManual * 100) + '%');
      const r = g('arReach'); if (r) r.value = Math.round(arReach * 100); show('arReachVal', Math.round(arReach * 100) + '%');
      const d = g('arDepth'); if (d) d.value = Math.round(arDepth * 100); show('arDepthVal', Math.round(arDepth * 100) + '%');
    };
    const bind = (id, fn) => { const e = g(id); if (e) e.oninput = e.onchange = () => { fn(e); sync(); save(); arRedraw(); }; };
    bind('arFov', e => { arFov = Math.max(30, Math.min(140, parseFloat(e.value) || 70)); });
    bind('arLeanAuto', e => { arLeanAuto = !!e.checked; });
    bind('arLean', e => { arLeanManual = Math.max(0, Math.min(1, (parseFloat(e.value) || 0) / 100)); });
    bind('arReach', e => { arReach = Math.max(0.1, Math.min(1, (parseFloat(e.value) || 100) / 100)); });
    bind('arDepth', e => { arDepth = Math.max(0.3, Math.min(3, (parseFloat(e.value) || 100) / 100)); });
    const rb = g('arPerspReset'); if (rb) rb.onclick = () => { arFov = 70; arLeanAuto = true; arLeanManual = 0.5; arReach = 1; arDepth = 1; sync(); save(); arRedraw(); };
    sync();
  }
  const uc = document.getElementById('arUpright');
  if (uc) { uc.checked = arUpright; uc.onchange = () => { arUpright = !!uc.checked; if (!playing) arRedraw(); }; }
  const va = document.getElementById('arKeyAlpha');
  if (va) { va.value = arKeyAlpha; va.oninput = () => { arKeyAlpha = Math.max(0, Math.min(1, parseFloat(va.value) || 0)); if (!playing) arRedraw(); }; }
  const vf = document.getElementById('bgVideoFile');
  if (vf) vf.addEventListener('change', () => { arKeys = []; arPick = null; arVis = null; arVisManual = false; arLoad(); arSyncUi(); });
  arSyncUi();
}

// Called at the end of drawWaterfall() when the 3D view is on: `canvas` then
// holds only the flat layer (notes/effects on a transparent background).
// Plain "#rrggbb" for the 3D scene, whatever format a colour was made in (hsl(), rgb(), #rgb, ...).
function toHex6(c){
  if (typeof c !== 'string') return '#808080';
  if (c.length === 7 && c.charCodeAt(0) === 35) return c;
  const rgb = _rgbOf(c);
  const f = v => Math.min(255, Math.max(0, Math.round(v)));
  return '#' + ((1 << 24) | (f(rgb[0]) << 16) | (f(rgb[1]) << 8) | f(rgb[2])).toString(16).slice(1);
}
function composite3DView(hasBackdrop, curT, dt){
  const S = window.Piano3DScene;
  if (!S.init(sceneGLCanvas)) return;
  const w = canvas.width, h = canvas.height;
  const active = new Map();
  for (const [midi, a] of activeNotesNow) {
    // Same rules as the 2D keyboard: a track's "Gradient" wins over the
    // "Key press glow" preset; otherwise the preset recolours the key.
    // Gradient tracks: the falling note blends colour -> colour2 over the whole field, so at the
    // keyboard it has colour2. The key used to blend colour -> colour2 along its own length, which
    // showed the top colour (e.g. green key under blue notes). Now the key is solid colour2.
    const col = toHex6(resolveKeyColor(a, curT || 0));
    if (window.KEYCOLOR_DEBUG) { // diagnostics: type  KEYCOLOR_DEBUG = true  in the console
      const _n = performance.now();
      if (!window._kcdScriptT || _n - window._kcdScriptT > 500) {
        window._kcdScriptT = _n;
        console.log("[KEYCOLOR script]", JSON.stringify(Array.from(activeNotesNow, ([m, x]) => ({ midi: m, track: x.track, noteColor: x.color, grad2: x.grad2 || null, black: x.isBlack, final: resolveKeyColor(x, curT || 0) })).slice(0, 12)), "keyGlowStyle=" + keyGlowStyle, "rainbow=" + rainbowMode, "night=" + nightMode);
      }
    }
    active.set(midi, { velocity: 1, color: col, color2: null });
  }
  // The saber lights the 3D keys too (the flat glow gradient below is skipped in the 3D view): colour = what the blade
  // currently glows in (set while the saber is drawn earlier in this frame), strength / reach follow Glow + Piano glow sliders.
  let saberLight = null;
  if (saberEnabled && saberActiveGlowColor && saberPianoGlow > 0) {
    const sc = _rgbOf(saberActiveGlowColor);
    saberLight = {
      r: sc[0] / 255, g: sc[1] / 255, b: sc[2] / 255,
      amt: Math.min(0.9, 0.55 * saberGlow * saberPianoGlow),
      y: saberY + saberYOffset * renderScale,
      reach: (60 + 40 * saberGlow) * renderScale * saberThickness,
    };
  }
  let ok = false;
  try { ok = S.renderComposite({
    saberLight,
    width: w, height: h,
    whiteKeys, blackKeys, whiteW, whiteH, blackW, blackH,
    blackKeyShift, palette: getPianoPalette(pianoStyle, nightMode), renderScale,
    activeMidis: active, pianoY,
    keyTexPattern: getKeyTexturePattern(keyTextureStyle), keyTextureStyle,
    layerCanvas: canvas,
    backdropCanvas: hasBackdrop ? bg3DCanvas : null,
    clearColor: bgColor,
    tiltDeg: view3DTiltToDeg(view3DTilt),
    pianoAlpha,
    lightAmt: keyLightAmt,
    perspective: view3DParallax,
    pov: povCam ? { on: true, zoom: povZoom, x: povFocusX(curT || 0), snap: !playing && !isRendering } : null,
    dt: isRendering ? dt : 0,
    refractKey: (g, w, h, r, color, alpha, seed) => drawRefractKeyTexture(g, 0, 0, w, h, r, color, alpha, seed, null),
    refractFadeRate,
  }); } catch (err) {
    // Never let a WebGL hiccup abort a whole video export — log once and skip this frame's piano.
    if (!composite3DView._warned) { composite3DView._warned = true; console.error('3D piano render failed:', err); }
    return;
  }
  if (!ok) return;
  // A leaked clip()/unbalanced save() from earlier drawing in this frame would make the
  // clearRect + drawImage below only touch part of the canvas, leaving the flat
  // (un-warped) notes layer visible above a hard seam and the saber cut to a rectangle.
  // reset() drops the clip and the whole state stack, and clears the bitmap.
  if (typeof ctx.reset === 'function') ctx.reset();
  else { canvas.width = canvas.width; }
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  ctx.drawImage(sceneGLCanvas, 0, 0, w, h);
}

// Keyboard "look" palettes. Each style changes real structure (flat vs.
// glossy, translucent glass, glowing neon edges, wood grain, gold trim) —
// not just a recolor of the same shapes.
function getPianoPalette(style, nightMode){
  switch(style){
    case "modern":
      return {
        whiteTop: "#f4f5f7", whiteMid: "#e9ebee", whiteBottom: "#d7dade",
        blackTop: "#26272b", blackMid: "#1a1b1e", blackBottom: "#0c0d0f",
        whiteStroke: "#b8bcc2", blackStroke: "#000",
        flat: true, glowEdges: false, sheen: false, glassy: false, trim: null
      };
    case "neon":
      return {
        whiteTop: "#1c2333", whiteMid: "#141a29", whiteBottom: "#0a0e18",
        blackTop: "#0c0f1a", blackMid: "#080a12", blackBottom: "#04050a",
        whiteStroke: "#39e6ff", blackStroke: "#ff3ec9",
        flat: true, glowEdges: true, glowWhite: "#39e6ff", glowBlack: "#ff3ec9",
        sheen: false, glassy: false, trim: { c1:"rgba(57,230,255,0.35)", c2:"rgba(255,62,201,0.15)" }
      };
    case "vintage":
      return {
        whiteTop: "#f4e9c9", whiteMid: "#ecd9a6", whiteBottom: "#c9a35f",
        blackTop: "#4a3520", blackMid: "#2c1e10", blackBottom: "#160f07",
        whiteStroke: "#8a6a35", blackStroke: "#1a1006",
        flat: false, glowEdges: false, sheen: true, glassy: false,
        trim: { c1:"#8a2f22", c2:"#5c1c14" }
      };
    case "glass":
      return {
        whiteTop: "rgba(255,255,255,0.95)", whiteMid: "rgba(220,235,245,0.55)", whiteBottom: "rgba(160,190,210,0.35)",
        blackTop: "rgba(40,50,65,0.9)", blackMid: "rgba(15,20,30,0.75)", blackBottom: "rgba(5,8,14,0.6)",
        whiteStroke: "rgba(255,255,255,0.6)", blackStroke: "rgba(150,200,255,0.4)",
        flat: false, glowEdges: false, sheen: true, glassy: true, trim: null
      };
    case "deluxe":
      return {
        whiteTop: "#fffaf0", whiteMid: "#fbf3e2", whiteBottom: "#d9c9a3",
        blackTop: "#3c3c42", blackMid: "#131318", blackBottom: "#000000",
        whiteStroke: "#8a7852", blackStroke: "#000",
        flat: false, glowEdges: false, sheen: true, glassy: false,
        trim: { c1:"#e9c874", c2:"#9a7418" }
      };
    case "classic":
    default:
      if (nightMode) {
        return { whiteTop:"#f8f6f2", whiteMid:"#fefefe", whiteBottom:"#c9c0b2",
          blackTop:"#3a3a42", blackMid:"#16171f", blackBottom:"#020308",
          whiteStroke:"#444", blackStroke:"#111",
          flat:false, glowEdges:false, sheen:true, glassy:false, trim:null };
      }
      return { whiteTop:"#ffffff", whiteMid:"#f6f6f6", whiteBottom:"#cdc4b6",
        blackTop:"#3a3a42", blackMid:"#16171f", blackBottom:"#020308",
        whiteStroke:"#444", blackStroke:"#111",
        flat:false, glowEdges:false, sheen:true, glassy:false, trim:null };
  }
}

function renderPianoBase(){
  const h = Math.max(1, Math.ceil(whiteH));
  const w = Math.max(1, Math.ceil(canvas.width));
  const keyTexPattern = getKeyTexturePattern(keyTextureStyle);
  const P = getPianoPalette(pianoStyle, nightMode);

  if (pianoRenderer3D && window.Piano3D && window.Piano3D.available()) {
    pianoBaseCanvasGL.width = w;
    pianoBaseCanvasGL.height = h;
    window.Piano3D.init(pianoBaseCanvasGL);
    window.Piano3D.render({
      width: w, height: h,
      whiteKeys, blackKeys, whiteW, whiteH, blackW, blackH,
      blackKeyShift, palette: P, keyTexPattern, keyTextureStyle, renderScale, markKeysNotes,
    });
    pianoBaseDirty = false;
    return;
  }

  pianoBaseCanvas.width = w;
  pianoBaseCanvas.height = h;
  const pctx = pianoBaseCtx;
  pctx.clearRect(0, 0, pianoBaseCanvas.width, h);

  for(let i = 0; i < whiteKeys.length; i++){
    const k = whiteKeys[i];
    const x = k.localWIdx * whiteW;
    const rad = P.flat ? 2 * renderScale : 5 * renderScale;

    let grad = pctx.createLinearGradient(x, 0, x, whiteH);
    if (P.flat) {
      grad.addColorStop(0, P.whiteTop);
      grad.addColorStop(1, P.whiteBottom);
    } else {
      grad.addColorStop(0, P.whiteTop);
      grad.addColorStop(0.28, P.whiteMid);
      grad.addColorStop(0.82, P.whiteMid);
      grad.addColorStop(1, P.whiteBottom);
    }
    fillRoundRect(pctx, x + 1, 0, whiteW - 2, whiteH, rad, grad);

    if (!P.flat) {
      // Side shading between adjacent keys (depth cue).
      let sideGrad = pctx.createLinearGradient(x, 0, x + whiteW, 0);
      sideGrad.addColorStop(0, "rgba(0,0,0,0.40)");
      sideGrad.addColorStop(0.15, "rgba(0,0,0,0.18)");
      sideGrad.addColorStop(0.5, "rgba(0,0,0,0.05)");
      sideGrad.addColorStop(1, "rgba(0,0,0,0.0)");
      pctx.fillStyle = sideGrad;
      pctx.fillRect(x + 1, 0, whiteW - 2, whiteH);

      // Top glossy highlight.
      let topGrad = pctx.createLinearGradient(x, 0, x, 26 * renderScale);
      topGrad.addColorStop(0, "rgba(255,255,255,0.9)");
      topGrad.addColorStop(0.6, "rgba(255,255,255,0.1)");
      topGrad.addColorStop(1, "rgba(255,255,255,0.0)");
      pctx.fillStyle = topGrad;
      pctx.fillRect(x + 1, 0, whiteW - 2, 26 * renderScale);

      // Soft ambient-occlusion shadow near the front edge of the key.
      let aoGrad = pctx.createLinearGradient(x, whiteH * 0.82, x, whiteH);
      aoGrad.addColorStop(0, "rgba(0,0,0,0)");
      aoGrad.addColorStop(1, "rgba(0,0,0,0.16)");
      pctx.fillStyle = aoGrad;
      pctx.fillRect(x + 1, whiteH * 0.82, whiteW - 2, whiteH * 0.18);

      // Bright front lip / bezel.
      pctx.fillStyle = "rgba(255,255,255,0.55)";
      pctx.fillRect(x + 1, whiteH - 2 * renderScale, whiteW - 2, 1 * renderScale);
    } else {
      // Minimal flat design: just a thin crisp gap line instead of heavy gloss.
      pctx.fillStyle = "rgba(0,0,0,0.10)";
      pctx.fillRect(x + 1, 0, 1 * renderScale, whiteH);
    }

    if (P.glassy) {
      // Diagonal glass reflection streak.
      pctx.save();
      pctx.beginPath();
      pctx.rect(x + 1, 0, whiteW - 2, whiteH);
      pctx.clip();
      let streak = pctx.createLinearGradient(x, 0, x + whiteW * 0.6, whiteH);
      streak.addColorStop(0, "rgba(255,255,255,0)");
      streak.addColorStop(0.45, "rgba(255,255,255,0.35)");
      streak.addColorStop(0.55, "rgba(255,255,255,0.35)");
      streak.addColorStop(1, "rgba(255,255,255,0)");
      pctx.fillStyle = streak;
      pctx.fillRect(x - whiteW, 0, whiteW * 3, whiteH);
      pctx.restore();
    }

    if (P.glowEdges) {
      pctx.save();
      pctx.strokeStyle = P.glowWhite;
      pctx.shadowColor = P.glowWhite;
      pctx.shadowBlur = 6 * renderScale;
      pctx.lineWidth = 1.2 * renderScale;
      pctx.strokeRect(x + 1.5, 1, whiteW - 3, whiteH - 2);
      pctx.restore();
    }

    if (keyTexPattern) {
      pctx.globalAlpha = keyTextureStyle === "vfx" ? 0.75 : 0.5;
      fillRoundRect(pctx, x + 1, 0, whiteW - 2, whiteH, rad, keyTexPattern);
      pctx.globalAlpha = 1;
    }

    pctx.strokeStyle = P.whiteStroke;
    pctx.lineWidth = 0.8 * renderScale;
    pctx.strokeRect(x + 1, 0, whiteW - 2, whiteH);

    if (markKeysNotes && ['C','D','E','F','G','A','B'].includes(k.note.replace('#',''))) {
      pctx.save();
      pctx.font = `bold ${17 * renderScale}px Arial`;
      pctx.fillStyle = P.glowEdges ? "#39e6ff" : "#32406f";
      pctx.globalAlpha = 0.7;
      pctx.textAlign = "center";
      pctx.textBaseline = "bottom";
      pctx.fillText(k.note.replace('#',''), x + whiteW/2, whiteH - 6 * renderScale);
      pctx.restore();
    }
  }

  for(let k of blackKeys){
    const x = k.localWIdx * whiteW + whiteW - blackW / 2 + blackKeyShift(k.note);
    const rad = P.flat ? 2 * renderScale : 4 * renderScale;

    let grad = pctx.createLinearGradient(x, 0, x, blackH);
    if (P.flat) {
      grad.addColorStop(0, P.blackTop);
      grad.addColorStop(1, P.blackBottom);
    } else {
      grad.addColorStop(0, P.blackTop);
      grad.addColorStop(0.35, P.blackMid);
      grad.addColorStop(0.85, P.blackMid);
      grad.addColorStop(1, P.blackBottom);
    }
    fillRoundRect(pctx, x + 1, 0, blackW - 2, blackH, rad, grad);

    if (!P.flat) {
      let topGrad = pctx.createLinearGradient(x, 0, x, 18 * renderScale);
      topGrad.addColorStop(0, "rgba(255,255,255,0.38)");
      topGrad.addColorStop(0.5, "rgba(255,255,255,0.08)");
      topGrad.addColorStop(1, "rgba(255,255,255,0.0)");
      pctx.fillStyle = topGrad;
      pctx.fillRect(x + 2, 1, blackW - 4, 18 * renderScale);
    }

    if (P.sheen) {
      let sheen = pctx.createLinearGradient(x, 0, x + blackW, 0);
      sheen.addColorStop(0, "rgba(255,255,255,0)");
      sheen.addColorStop(0.5, "rgba(255,255,255,0.14)");
      sheen.addColorStop(1, "rgba(255,255,255,0)");
      pctx.fillStyle = sheen;
      pctx.fillRect(x + 1, 0, blackW - 2, blackH * 0.9);
    }

    if (!P.flat) {
      let aoGradB = pctx.createLinearGradient(x, blackH * 0.8, x, blackH);
      aoGradB.addColorStop(0, "rgba(0,0,0,0)");
      aoGradB.addColorStop(1, "rgba(0,0,0,0.35)");
      pctx.fillStyle = aoGradB;
      pctx.fillRect(x + 1, blackH * 0.8, blackW - 2, blackH * 0.2);
      pctx.fillStyle = "rgba(255,255,255,0.25)";
      pctx.fillRect(x + 1, blackH - 1.5 * renderScale, blackW - 2, 1 * renderScale);
    }

    if (P.glowEdges) {
      pctx.save();
      pctx.strokeStyle = P.glowBlack;
      pctx.shadowColor = P.glowBlack;
      pctx.shadowBlur = 8 * renderScale;
      pctx.lineWidth = 1.2 * renderScale;
      pctx.strokeRect(x + 1.5, 1, blackW - 3, blackH - 2);
      pctx.restore();
    }

    if (keyTexPattern) {
      pctx.globalAlpha = keyTextureStyle === "vfx" ? 0.6 : 0.35;
      fillRoundRect(pctx, x + 1, 0, blackW - 2, blackH, rad, keyTexPattern);
      pctx.globalAlpha = 1;
    }

    pctx.strokeStyle = P.blackStroke;
    pctx.lineWidth = 0.8 * renderScale;
    pctx.strokeRect(x + 1, 0, blackW - 2, blackH);
  }

  // Decorative trim strip along the very top edge of the keybed — gold
  // pinstripe for the deluxe grand look, a felt-like maroon strip for
  // vintage, a glowing dual-tone line for neon.
  if (P.trim) {
    let trimGrad = pctx.createLinearGradient(0, 0, 0, 6 * renderScale);
    trimGrad.addColorStop(0, P.trim.c1);
    trimGrad.addColorStop(1, P.trim.c2);
    if (P.glowEdges) {
      pctx.save();
      pctx.shadowColor = P.trim.c1;
      pctx.shadowBlur = 10 * renderScale;
      pctx.fillStyle = trimGrad;
      pctx.fillRect(0, 0, pianoBaseCanvas.width, 3 * renderScale);
      pctx.restore();
    } else {
      pctx.fillStyle = trimGrad;
      pctx.fillRect(0, 0, pianoBaseCanvas.width, 5 * renderScale);
    }
  }

  pianoBaseDirty = false;
}

recomputeVisibleKeyLists();
let noteSpeed = 1.0;

function updatePianoSize(){
  setCanvasSize();
  pianoY = canvas.height - pianoHeight;
  saberY = pianoY - 2;
  markPianoBaseDirty();
  recomputeVisibleKeyLists();
  drawWaterfall(0);
}

document.getElementById('visibleKeys').oninput = updateVisibleKeys;
document.getElementById('keyOffset').oninput = updateKeyOffset;
document.getElementById('pianoWidth').oninput = updatePianoSize;

const pianoHeightScaleEl = document.getElementById('pianoHeightScale');
if (pianoHeightScaleEl) {
  pianoHeightScaleEl.oninput = () => {
    pianoHeightScale = parseInt(pianoHeightScaleEl.value) / 100;
    const disp = document.getElementById('pianoHeightDisplay');
    if (disp) disp.textContent = pianoHeightScaleEl.value + '%';
    updatePianoSize();
  };
}

const pianoKeysCountEl = document.getElementById('pianoKeysCount');
if (pianoKeysCountEl) {
  pianoKeysCountEl.onchange = e => setKeysTotal(parseInt(e.target.value));
}

const formatModeEl = document.getElementById('formatMode');
if (formatModeEl) {
  formatModeEl.onchange = e => {
    formatMode = e.target.value;
    updatePianoSize();
  };
}

let watermarkEnabled = true;
let watermarkText = "Better Piano";
let watermarkPosition = "bottom-center";
let watermarkStyle = "pill";      // "pill" (badge), "plain", "stamp" (boxed corner), "diagonal" (tiled)
let watermarkFont = "modern";     // "modern", "display", "gothic", "sakura", "mono"
let watermarkSize = 1;            // multiplier on the base font size
let watermarkColor = "#a0f8ff";   // used when watermarkUseAccent is off
let watermarkUseAccent = true;    // when on, follows the saber palette like before; when off, uses watermarkColor
let watermarkOpacity = 0.7;       // base opacity (still breathes a little on top of this)
let watermarkAngle = -22.5;       // tilt (degrees) for the "diagonal" tiled style
let watermarkBlend = "normal";    // "normal", "glow" (additive/"lighter"), "ink" (multiply)
let watermarkReactive = false;    // pulses brighter/bigger while notes are actively sounding
let watermarkLogo = null;         // uploaded Image, drawn alongside the text
let watermarkLogoUrl = null;
document.getElementById('watermarkEnabled').checked = true;
document.getElementById('watermarkEnabled').onchange = e => watermarkEnabled = !!e.target.checked;
document.getElementById('watermarkText').oninput = e => watermarkText = e.target.value;
const watermarkPositionEl = document.getElementById('watermarkPosition');
if (watermarkPositionEl) {
  watermarkPositionEl.onchange = e => watermarkPosition = e.target.value;
}
const watermarkStyleEl = document.getElementById('watermarkStyle');
if (watermarkStyleEl) watermarkStyleEl.onchange = e => watermarkStyle = e.target.value;
const watermarkFontEl = document.getElementById('watermarkFont');
if (watermarkFontEl) watermarkFontEl.onchange = e => watermarkFont = e.target.value;
const watermarkSizeEl = document.getElementById('watermarkSize');
if (watermarkSizeEl) watermarkSizeEl.oninput = e => {
  watermarkSize = clampNum(e.target.value, 0.5, 2.5, watermarkSize);
  const disp = document.getElementById('watermarkSizeDisplay');
  if (disp) disp.textContent = watermarkSize.toFixed(1) + 'x';
};
const watermarkColorEl = document.getElementById('watermarkColor');
if (watermarkColorEl) watermarkColorEl.oninput = e => watermarkColor = e.target.value;
const watermarkUseAccentEl = document.getElementById('watermarkUseAccent');
if (watermarkUseAccentEl) watermarkUseAccentEl.onchange = e => watermarkUseAccent = !!e.target.checked;
const watermarkOpacityEl = document.getElementById('watermarkOpacity');
if (watermarkOpacityEl) watermarkOpacityEl.oninput = e => {
  watermarkOpacity = clampNum(e.target.value, 0.1, 1, watermarkOpacity);
  const disp = document.getElementById('watermarkOpacityDisplay');
  if (disp) disp.textContent = watermarkOpacity.toFixed(2);
};
const watermarkAngleEl = document.getElementById('watermarkAngle');
if (watermarkAngleEl) watermarkAngleEl.oninput = e => {
  watermarkAngle = clampNum(e.target.value, -90, 90, watermarkAngle);
  const disp = document.getElementById('watermarkAngleDisplay');
  if (disp) disp.textContent = Math.round(watermarkAngle) + '°';
};
const watermarkBlendEl = document.getElementById('watermarkBlend');
if (watermarkBlendEl) watermarkBlendEl.onchange = e => watermarkBlend = e.target.value;
const watermarkReactiveEl = document.getElementById('watermarkReactive');
if (watermarkReactiveEl) watermarkReactiveEl.onchange = e => watermarkReactive = !!e.target.checked;

// Optional small logo image drawn next to the watermark text (or tiled
// alongside it in "diagonal" mode) — reuses the same object-URL pattern as
// the background-image upload elsewhere in this file.
const watermarkLogoFileEl = document.getElementById('watermarkLogoFile');
if (watermarkLogoFileEl) watermarkLogoFileEl.onchange = e => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  if (watermarkLogoUrl) URL.revokeObjectURL(watermarkLogoUrl);
  watermarkLogoUrl = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => { watermarkLogo = img; };
  img.src = watermarkLogoUrl;
};
const clearWatermarkLogoEl = document.getElementById('clearWatermarkLogo');
if (clearWatermarkLogoEl) clearWatermarkLogoEl.onclick = () => {
  if (watermarkLogoUrl) URL.revokeObjectURL(watermarkLogoUrl);
  watermarkLogo = null;
  watermarkLogoUrl = null;
  if (watermarkLogoFileEl) watermarkLogoFileEl.value = "";
};

// Maps a watermarkBlend choice to a canvas composite operation.
function watermarkBlendOp(style){
  if (style === "glow") return "lighter";  // additive — brightens whatever's underneath
  if (style === "ink") return "multiply";  // darkens/tints whatever's underneath, like a stamped ink mark
  return "source-over";
}

// Maps a watermarkFont choice to an actual font-family stack. "gothic" and
// "sakura" load from Google Fonts via style.css's @import — they're
// decorative/display faces, so they get their own size nudge below since
// blackletter and brush-script faces read smaller/lighter than a plain
// sans at the same px size.
function watermarkFontFamily(style){
  switch(style){
    case "gothic": return "'UnifrakturMaguntia', 'Segoe UI', serif";
    case "sakura": return "'Yuji Syuku', 'Segoe UI', serif";
    case "display": return "var(--font-display, 'Fraunces'), Georgia, serif";
    case "mono": return "var(--font-mono, 'JetBrains Mono'), ui-monospace, monospace";
    case "modern":
    default: return "'Segoe UI', Arial, sans-serif";
  }
}
// Blackletter/brush faces need a size bump and a weight keyword to read
// clearly at the same nominal size as the plain sans watermark.
function watermarkFontSizeMul(style){
  if (style === "gothic") return 1.25;
  if (style === "sakura") return 1.35;
  return 1;
}
function watermarkFontWeight(style){
  if (style === "gothic" || style === "sakura") return "400"; // these faces only ship one weight
  return "600";
}

let bgColor = "#07101e";
document.getElementById('bgColor').oninput = e => { bgColor = e.target.value; };

let bgImage = null;
let bgImageUrl = null;
let bgImageFit = "cover";
let bgImageDim = 0;

document.getElementById('bgImageFile').onchange = e => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  if (bgImageUrl) URL.revokeObjectURL(bgImageUrl);
  bgImageUrl = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => { bgImage = img; drawWaterfall(playing ? (performance.now()/1000 - startTime) : 0); };
  img.src = bgImageUrl;
};

document.getElementById('bgImageFit').onchange = e => {
  bgImageFit = e.target.value;
  drawWaterfall(playing ? (performance.now()/1000 - startTime) : 0);
};

document.getElementById('bgImageDim').oninput = e => {
  bgImageDim = parseFloat(e.target.value) || 0;
  drawWaterfall(playing ? (performance.now()/1000 - startTime) : 0);
};

document.getElementById('clearBgImage').onclick = () => {
  if (bgImageUrl) URL.revokeObjectURL(bgImageUrl);
  bgImage = null;
  bgImageUrl = null;
  document.getElementById('bgImageFile').value = "";
  drawWaterfall(playing ? (performance.now()/1000 - startTime) : 0);
};

// ---- Video background: an uploaded video (or the bundled refract.mp4)
// looped and drawn behind everything each frame, same Fit/Dim controls
// as the image background. ----
let bgVideo = null;
let bgVideoUrl = null;
let bgVideoVolume = 0;

const bgVideoFileEl = document.getElementById('bgVideoFile');
if (bgVideoFileEl) {
  bgVideoFileEl.onchange = e => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    if (bgVideoUrl) URL.revokeObjectURL(bgVideoUrl);
    bgVideoUrl = URL.createObjectURL(file);
    const vid = document.createElement("video");
    vid.src = bgVideoUrl;
    vid.loop = true;
    vid.muted = bgVideoVolume === 0;
    vid.volume = bgVideoVolume;
    vid.playsInline = true;
    vid.autoplay = false;   // play/pause follow the song (see syncBgVideoLive)
    vid.preload = "auto";
    vid.addEventListener("canplay", () => {
      bgVideo = vid;
      if (playing && !paused) vid.play().catch(() => {}); else vid.pause();
      drawWaterfall(playing ? (performance.now()/1000 - startTime) : 0);
    }, { once: true });
    vid.load();
  };
}

const bgVideoVolumeEl = document.getElementById('bgVideoVolume');
if (bgVideoVolumeEl) {
  bgVideoVolumeEl.oninput = e => {
    bgVideoVolume = parseFloat(e.target.value) || 0;
    if (bgVideo) {
      bgVideo.volume = bgVideoVolume;
      bgVideo.muted = bgVideoVolume === 0;
    }
  };
}

// The background video runs only while the song plays: paused / stopped song = paused video.
// (During an export syncTextureVideoToRenderTime() drives it frame by frame instead.)
function syncBgVideoLive(){
  if (!bgVideo || isRendering) return;
  const want = playing && !paused;
  if (want && bgVideo.paused) bgVideo.play().catch(() => {});
  else if (!want && !bgVideo.paused) bgVideo.pause();
}

const clearBgVideoEl = document.getElementById('clearBgVideo');
if (clearBgVideoEl) {
  clearBgVideoEl.onclick = () => {
    if (bgVideo) { bgVideo.pause(); bgVideo.src = ""; }
    if (bgVideoUrl) URL.revokeObjectURL(bgVideoUrl);
    bgVideo = null;
    bgVideoUrl = null;
    if (bgVideoFileEl) bgVideoFileEl.value = "";
    drawWaterfall(playing ? (performance.now()/1000 - startTime) : 0);
  };
}

// ---- WebGL background-video engine ----
// GPU quad render of the background video; falls back to drawBackgroundVideoCPU without WebGL or for "tile" fit.
let bgGL = null, bgGLCanvasEl = null, bgGLProgram = null;
let bgGLTex = null, bgGLBuf = null, bgGLAvailable = null;
let bgGLUniforms = {};
let bgGLFrameStamp = -1;
let bgGLW = 0, bgGLH = 0;
let bgGLLost = false;   // GPU reset / tab backgrounded for long: the 2D path draws the video until the context is back

function initBgGL(w, h){
  if (bgGLAvailable === false) return false;
  if (!bgGLCanvasEl) {
    bgGLCanvasEl = document.createElement("canvas");
    // Without these the background stayed black for good after a GPU reset (every GL call on a lost context silently does nothing).
    bgGLCanvasEl.addEventListener("webglcontextlost", (e) => { e.preventDefault(); bgGLLost = true; });
    bgGLCanvasEl.addEventListener("webglcontextrestored", () => {
      bgGLAvailable = null; bgGL = null; bgGLProgram = null; bgGLTex = null; bgGLBuf = null;
      bgGLW = bgGLH = 0; bgGLFrameStamp = -1; bgGLUniforms = {};
      bgGLLost = false;   // the next frame rebuilds shaders / texture from scratch
    });
  }

  if (bgGLAvailable === true) {
    if (bgGLW !== w || bgGLH !== h) {
      bgGLCanvasEl.width = w; bgGLCanvasEl.height = h;
      bgGLW = w; bgGLH = h;
      bgGL.viewport(0, 0, w, h);
    }
    return true;
  }

  try {
    bgGLCanvasEl.width = w; bgGLCanvasEl.height = h;
    bgGLW = w; bgGLH = h;
    const gl = bgGLCanvasEl.getContext("webgl", { premultipliedAlpha: true, alpha: true })
      || bgGLCanvasEl.getContext("experimental-webgl", { premultipliedAlpha: true, alpha: true });
    if (!gl) { bgGLAvailable = false; return false; }
    bgGL = gl;

    const vsSrc = `
      attribute vec2 aPos;
      varying vec2 vUv;
      void main(){
        vUv = aPos * 0.5 + 0.5;
        gl_Position = vec4(aPos, 0.0, 1.0);
      }
    `;
    // uCropOffset/uCropScale map screen UV to video UV for cover/contain/stretch fit.
    // uBounds discard fragments outside the fitted rect (only matters in "contain" mode).
    const fsSrc = `
      precision mediump float;
      varying vec2 vUv;
      uniform sampler2D uVideo;
      uniform vec2 uCropOffset;
      uniform vec2 uCropScale;
      uniform vec2 uBoundsX;
      uniform vec2 uBoundsY;
      void main(){
        if (vUv.x < uBoundsX.x || vUv.x > uBoundsX.y || vUv.y < uBoundsY.x || vUv.y > uBoundsY.y) discard;
        vec2 uv = uCropOffset + vUv * uCropScale;
        gl_FragColor = vec4(texture2D(uVideo, uv).rgb, 1.0);
      }
    `;
    function compile(type, src){
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        console.warn("BG shader compile error:", gl.getShaderInfoLog(sh));
        return null;
      }
      return sh;
    }
    const vs = compile(gl.VERTEX_SHADER, vsSrc);
    const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
    if (!vs || !fs) { bgGLAvailable = false; return false; }

    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      console.warn("BG shader link error:", gl.getProgramInfoLog(prog));
      bgGLAvailable = false;
      return false;
    }
    bgGLProgram = prog;

    bgGLBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, bgGLBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, 1,1]), gl.STATIC_DRAW);

    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    bgGLTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, bgGLTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    bgGLUniforms = {
      uVideo: gl.getUniformLocation(prog, "uVideo"),
      uCropOffset: gl.getUniformLocation(prog, "uCropOffset"),
      uCropScale: gl.getUniformLocation(prog, "uCropScale"),
      uBoundsX: gl.getUniformLocation(prog, "uBoundsX"),
      uBoundsY: gl.getUniformLocation(prog, "uBoundsY"),
    };
    bgGLAvailable = true;
    gl.viewport(0, 0, w, h);
    return true;
  } catch (e) {
    console.warn("WebGL background init failed:", e);
    bgGLAvailable = false;
    return false;
  }
}

function drawBackgroundVideoGL(iw, ih, cw, ch){
  const gl = bgGL;

  let dw, dh, dx, dy;
  if (bgImageFit === "stretch") {
    dw = cw; dh = ch; dx = 0; dy = 0;
  } else {
    const scale = bgImageFit === "cover"
      ? Math.max(cw / iw, ch / ih)
      : Math.min(cw / iw, ch / ih);
    dw = iw * scale; dh = ih * scale;
    dx = (cw - dw) / 2; dy = (ch - dh) / 2;
  }

  const cropScaleX = cw / dw;
  const cropOffsetX = -dx / dw;
  const cropScaleY = ch / dh;
  const cropOffsetY = 1 - ch / dh + dy / dh;

  // Screen-space bounds of the fitted image; outside these, discard so background color shows (only matters for "contain").
  const boundsX0 = Math.max(0, dx / cw);
  const boundsX1 = Math.min(1, (dx + dw) / cw);
  const boundsY0 = Math.max(0, 1 - (dy + dh) / ch);
  const boundsY1 = Math.min(1, 1 - dy / ch);

  if (bgGLFrameStamp !== refractFrameCounter) {
    bgGLFrameStamp = refractFrameCounter;
    gl.bindTexture(gl.TEXTURE_2D, bgGLTex);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, bgVideo);
    } catch (e) { /* frame not ready — keep last uploaded */ }
  }

  gl.useProgram(bgGLProgram);
  gl.viewport(0, 0, cw, ch);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);

  gl.bindBuffer(gl.ARRAY_BUFFER, bgGLBuf);
  const aPos = gl.getAttribLocation(bgGLProgram, "aPos");
  gl.enableVertexAttribArray(aPos);
  gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, bgGLTex);
  gl.uniform1i(bgGLUniforms.uVideo, 0);
  gl.uniform2f(bgGLUniforms.uCropOffset, cropOffsetX, cropOffsetY);
  gl.uniform2f(bgGLUniforms.uCropScale, cropScaleX, cropScaleY);
  gl.uniform2f(bgGLUniforms.uBoundsX, boundsX0, boundsX1);
  gl.uniform2f(bgGLUniforms.uBoundsY, boundsY0, boundsY1);

  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

  ctx.drawImage(bgGLCanvasEl, 0, 0, cw, ch);
}

function drawBackgroundVideoCPU(){
  const cw = canvas.width, ch = canvas.height;
  const iw = bgVideo.videoWidth, ih = bgVideo.videoHeight;
  if (!iw || !ih || bgVideo.readyState < 2) return;

  if (bgImageFit === "stretch") {
    ctx.drawImage(bgVideo, 0, 0, cw, ch);
  } else if (bgImageFit === "tile") {
    const pattern = ctx.createPattern(bgVideo, "repeat");
    ctx.save();
    ctx.fillStyle = pattern;
    ctx.fillRect(0, 0, cw, ch);
    ctx.restore();
  } else {
    const scale = bgImageFit === "cover"
      ? Math.max(cw / iw, ch / ih)
      : Math.min(cw / iw, ch / ih);
    const dw = iw * scale, dh = ih * scale;
    const dx = (cw - dw) / 2, dy = (ch - dh) / 2;
    ctx.drawImage(bgVideo, dx, dy, dw, dh);
  }
}

function drawBackgroundVideo(){
  const cw = canvas.width, ch = canvas.height;
  const iw = bgVideo.videoWidth, ih = bgVideo.videoHeight;
  if (!iw || !ih || bgVideo.readyState < 2) return;

  // "tile" isn't supported by the GL path (non-power-of-two REPEAT is
  // unreliable in WebGL1) — always use the CPU/2D pattern fill for it.
  if (!bgGLLost && bgImageFit !== "tile" && initBgGL(cw, ch)) {
    drawBackgroundVideoGL(iw, ih, cw, ch);
  } else {
    drawBackgroundVideoCPU();
  }

  if (bgImageDim > 0) {
    ctx.save();
    ctx.fillStyle = `rgba(0,0,0,${bgImageDim})`;
    ctx.fillRect(0, 0, cw, ch);
    ctx.restore();
  }
}

function drawBackgroundImage(){
  const cw = canvas.width, ch = canvas.height;
  const iw = bgImage.naturalWidth, ih = bgImage.naturalHeight;
  if (!iw || !ih) return;

  if (bgImageFit === "stretch") {
    ctx.drawImage(bgImage, 0, 0, cw, ch);
  } else if (bgImageFit === "tile") {
    const pattern = ctx.createPattern(bgImage, "repeat");
    ctx.save();
    ctx.fillStyle = pattern;
    ctx.fillRect(0, 0, cw, ch);
    ctx.restore();
  } else {
    const scale = bgImageFit === "cover"
      ? Math.max(cw / iw, ch / ih)
      : Math.min(cw / iw, ch / ih);
    const dw = iw * scale, dh = ih * scale;
    const dx = (cw - dw) / 2, dy = (ch - dh) / 2;
    ctx.drawImage(bgImage, dx, dy, dw, dh);
  }

  if (bgImageDim > 0) {
    ctx.save();
    ctx.fillStyle = `rgba(0,0,0,${bgImageDim})`;
    ctx.fillRect(0, 0, cw, ch);
    ctx.restore();
  }
}

let notes = [], midiLoaded = false, midiDuration = 0;
let handTracks = [];

// Pedal events from the MIDI file (CC64/66/67), merged and time-sorted like `notes`: { t, type, on }.
let pedalEvents = [];
// Master switch for that behavior — "Pedals follow MIDI file" checkbox.
// Turned off, the pedals stay purely manual (click / Comma·Period·Slash).
let autoPedalFromMidi = true;
let playing = false, paused = false, startTime = 0;
let particles = [];
let rainbowMode = false, bounceParticles = false, ghostNotes = false, gravity = 0.16;
let particleType = "ember"; let particleAmount = 90; let particleSize = 1.3; let particleSpeed = 1.6; let particleAlpha = 0.95;
let particleLifetime = 45;
let particleHelixAmount = 1.2;
let helixEnabled = false;
let particleSideways = 1.3;
let particleBlur = false; let pianoAlpha = 1; let keyLightAmt = 1; let nightMode = true; let tempoValue = 120; let autoplay = false;
let shadowDepth = 18; let saberStyle = "neon";
let saberEnabled = true; let saberThickness = 1; let saberGlow = 1;
let saberColor = "#17ffff"; // used to tint the "Preset 3" video blade and the light it casts onto the piano
let saberPianoGlow = 1; // how much the blade's light spills onto the piano surface below it (0 = off)
let saberActiveGlowColor = null; // set each frame while the saber is drawn; read afterwards to light the piano
// --- Advanced saber settings ---
let saberFlickerSpeed = 1;   // multiplies the animation clock driving the blade's wave/flicker motion
let saberWaveAmount = 1;     // multiplies the wave/flame amplitude (how far the blade bends/flares)
let saberYOffset = 0;        // px at base resolution; shifts the blade up(-)/down(+) relative to the piano top
let saberEmbersEnabled = true;
let saberEmbersAmount = 1;   // multiplies the ember/spark count
let saberAdditiveBlend = false; // "lighter" compositing on the blade layers for a brighter, HDR-ish glow
let noteTextureStyle = "classic";
let noteShapeStyle = "rect"; // "rect" (default rounded bar) or "diamond"
let note3DEnabled = false; // cylindrical left-bright/right-dark shading across each note's width, so a flat bar reads as a lit glass/neon rod instead of a flat card
// Note shadow: a second copy of the note's own shape, drawn as its own
// object BEHIND the real note (offset down + heavily blurred, additive
// glow), so the note reads as floating above a bright glowing "shadow" of
// itself instead of a flat card — the fake-3D look from the reference image.
let noteGlowShadowEnabled = true;
let noteGlowShadowDepth = 7;    // px (pre-renderScale) the shadow is offset from the note — how "lifted" it looks
let noteGlowShadowBlur = 24;    // px (pre-renderScale) blur on the shadow object
let noteGlowShadowOpacity = 0.3; // kept low by default — a subtle glow behind the note, not a second bright note
// --- Advanced note-shadow settings ---
let noteGlowShadowStyle = "glow";     // "glow" (bright additive light-spill, original look), "realistic" (dark, normal-blend drop shadow), "double" (dark base + glow layered together — the most pronounced fake-3D depth)
let noteGlowShadowUseAccent = true;   // true = shadow color is derived from each note's own color (original behavior); false = every shadow uses noteGlowShadowColor instead, for a uniform look regardless of track/rainbow color
let noteGlowShadowColor = "#101010";  // fixed shadow color, only used when noteGlowShadowUseAccent is off
let noteGlowShadowAutoAngle = true;   // true = direction auto-computed from the keyboard's center, like one light hanging over the middle of the piano (original behavior); false = every note leans the same fixed noteGlowShadowAngle
let noteGlowShadowAngle = 0;          // degrees, only used when noteGlowShadowAutoAngle is off. 0 = straight down, negative = leans left, positive = leans right
let sceneGlowStrength = 1;            // 0..2 multiplier on every falling note's own bright halo (shadowBlur) — pushes the whole scene toward a stronger neon/bloom look
let vignetteEnabled = true;           // darkened corners/edges so the falling notes don't end abruptly in flat black
let vignetteStrength = 0.4;           // 0..1, how dark/strong the vignette gets at the very corners
let bloomEnabled = true;              // soft camera-style glow: a blurred, brightened copy of the whole frame added back additively, so bright neon areas spill light onto their surroundings instead of having a hard edge
let bloomStrength = 0.35;             // 0..1, how much of the blurred copy gets added back
let refractZoom = 1.5; // how tightly the refract video is cropped ("closeness")
let refractFadeRate = 24; // how fast the refract fades off a key after release (1/s, higher = faster)
let refractStrength = 0.045; // how strong the chromatic-aberration/prism distortion on the refract texture is
let keyTextureStyle = "none";
let pianoStyle = "classic";
let keyGlowStyle = "track";
let keySpikeEnabled = true; // Synthesia-style sparkle flare where an active note meets the key
let keySpikeStyle = "classic"; // "classic" (cross-flare) or "fire" (flickering flame)
// Advanced key-spike tuning (applies to both styles):
let keySpikeScale = 1;       // overall size multiplier (0.4 - 2)
let keySpikeSway = 1;        // how much it drifts/wobbles/flickers side to side (0 - 2)
let keySpikeIntensity = 1;   // brightness/opacity multiplier (0.2 - 2)
let keySpikeFadeDuration = 0.28; // seconds to fully die out after the note ends (0.05 - 1.5)
let keySpikeFlickerSpeed = 1; // animation speed multiplier (0.2 - 3)
let keySpikeGlow = 1;         // soft shadow-blur multiplier (0 - 2.5)
let keySpikeColorMix = 1;     // how much white gets mixed into the note's own color (0 - 2, 0 = pure note color)
// "fire" style only:
let keySpikeFireHeight = 1.9;   // flame height as a multiple of its half-width (1 - 3.5)
let keySpikeFireCoreSize = 0.66; // inner hot-core tongue size relative to the outer flame (0.3 - 0.9)
let keySpikeFireEmbers = 3;      // number of drifting embers (0 - 8)
// "classic" style only:
let keySpikeClassicRayLength = 1;  // cross-ray length multiplier (0.5 - 2)
let keySpikeClassicCoreSize = 1;   // bright center core size multiplier (0.5 - 2)
let keySpikeClassicHaloSize = 1;   // soft round halo size multiplier (0.5 - 2)
// Per-note state so a key spike dies down smoothly instead of cutting off the instant the note ends:
// midi -> { cx, cy, color, w, alpha } — alpha counts down to 0 over keySpikeFadeDuration once the note is no longer active.
let keySpikeFades = new Map();
let noteDelay = 1.0; let markKeysNotes = false;
let notesUp = false;   // "Note direction: Up": notes leave the keyboard when played and rise (only the notes move; keyboard stays)
let disableParticles = false;
let lagDisablerEnabled = false;
let particlesUp = true;
let maxParticles = 260;
let autoQuality = true;
let turbulenceAmount = 0.3;
let turbulenceTime = 0;

// ---- Embersi-style emitter controls ----
// Emitter Size: extra random scatter added around the spawn point, so
// particles don't all originate from a single pixel-thin line on the key.
let particleEmitterSize = 6;        // 0..100 px (at 1x renderScale)
// Spiral: reuses the existing helix system (particleHelixAmount is the
// spiral's amount/radius) but adds an explicit turn-rate multiplier, same
// as the "Speed" sub-field under "Spiral" in Embersi.
let particleSpiralSpeed = 100;      // 0..300 %, multiplies the base turn rate
// Velocity shaping
let particleVelocityRandom = 45;    // 0..100 %, how much speed varies particle-to-particle
let particleVelocitySpread = 55;    // 0..100 %, how wide the emission cone is around straight up/down
let particleVelocityResponse = 60;  // 0..100 %, how much MIDI note velocity (how hard the key was struck) scales speed
// Particle life / size randomization (percent-based, replacing the old
// fixed-ratio randomization baked directly into the spawn formulas)
let particleLifeRandom = 65;        // 0..100 %
let particleSizeRandom = 40;        // 0..100 %
// Glow: replaces the old on/off particleBlur checkbox with a continuous
// shadowBlur intensity, matching Embersi's numeric "Glow" field.
let particleGlow = 8;               // 0..20
// Physics
let particleDrag = 0;               // 0..100 %, per-frame velocity damping
let vectorFieldStrength = 0;        // 0..100 %, alias/companion for turbulenceAmount-driven flow
let vectorFieldScale = 100;         // 10..300 %, spatial frequency multiplier for the flow-field noise
let vectorFieldEvolutionSpeed = 100; // 0..300 %, how fast the flow-field noise animates over time
let particlePhysicsTimeFactor = 100; // 10..300 %, global speed multiplier for all particle physics

// ---- New physics: wind, magnetism, collisions ----
let windStrength = 0;      // 0..2, 0 = off
let windAngle = 90;        // degrees, canvas convention: 0=right, 90=down, 180=left, 270=up
let windGust = true;       // natural gust variation instead of a constant push
let windTime = 0;

let magnetStrength = 0;    // -2..2, negative = repel, positive = attract, 0 = off
let magnetSource = "mouse"; // "mouse" | "center" | "piano"
let mouseX = null, mouseY = null; // last known pointer position in canvas pixel space

let wallBounceEnabled = false;      // bounce particles off the left/right canvas edges
let particleCollisionsEnabled = false; // soft particle-vs-particle repulsion
let midiBaseName = "better_piano_render";
let activeNotesNow = new Map();
// Raw bytes of the last-loaded MIDI file, kept for re-parsing during SoundFont export.
let rawMidiBuffer = null;

let sheetMusicMode = false;

// ---- Practice mode ----
// Pauses playback at each unplayed note/chord until it's played (Synthesia-style wait mode).
let practiceMode = false;
let practiceCursor = 0; // index into `notes` — first note not yet cleared
// How close together (in seconds) two notes' start times have to be to count
// as the same chord/step that must be played together.
const PRACTICE_STEP_EPSILON = 0.045;

// -- Advanced practice options --
let practiceMistakeFlash = true;   // flash the canvas red on a wrong key
let practiceRewindEnabled = true;  // send the cursor back a few steps after a mistake
let practiceRewindSteps = 1;
let practiceRampEnabled = false;   // start slow and speed back up to full tempo as steps are cleared
let practiceStartSpeedPct = 60;
let practiceRampStepPct = 2;
let practiceMaxSpeedPct = 100;
let practiceSpeed = 1; // current effective playback-speed multiplier while practice mode is active
let practiceStats = { correct: 0, mistakes: 0 };

// -- Section loop --
let practiceLoopEnabled = false;
let practiceLoopStart = 0; // seconds
let practiceLoopEnd = 0;   // seconds; <= practiceLoopStart means "end of song"

function resetPracticeCursor(){
  practiceCursor = 0;
  practiceSpeed = practiceRampEnabled ? practiceStartSpeedPct / 100 : 1;
  practiceStats = { correct: 0, mistakes: 0 };
  updatePracticeStatsDisplay();
}

// Groups the notes starting at `notes[fromIndex]` into one "step" — every
// note whose start time is within PRACTICE_STEP_EPSILON of the first one —
// and returns { t0, midis, startIndex, endIndex }, or null once there are no more notes.
function getPracticeStep(fromIndex){
  if (fromIndex >= notes.length) return null;
  const t0 = notes[fromIndex].t0;
  const midis = [];
  let i = fromIndex;
  while (i < notes.length && notes[i].t0 - t0 <= PRACTICE_STEP_EPSILON) {
    midis.push(notes[i].midi);
    i++;
  }
  return { t0, midis: Array.from(new Set(midis)), startIndex: fromIndex, endIndex: i };
}

// Walks the whole song once into a flat list of steps — only used when a
// mistake needs to rewind by a number of *steps*, so recomputing fresh each
// time is cheap even for large files (this only runs on a mistake, not every frame).
function buildPracticeStepList(){
  const steps = [];
  let i = 0;
  while (i < notes.length) {
    const step = getPracticeStep(i);
    if (!step) break;
    steps.push(step);
    i = step.endIndex;
  }
  return steps;
}

// Moves the cursor back `count` steps from the step currently starting at
// `fromIndex`, clamped to the start of the song.
function rewindPracticeCursor(fromIndex, count){
  if (count <= 0) return fromIndex;
  const steps = buildPracticeStepList();
  let idx = steps.findIndex(s => s.startIndex === fromIndex);
  if (idx === -1) return 0;
  idx = Math.max(0, idx - count);
  return steps[idx].startIndex;
}

// Briefly flashes the canvas red (wrong note) or green (step cleared).
let practiceFlashTimer = null;
function practiceFlash(kind){
  const canvasEl = document.getElementById('waterfall');
  if (!canvasEl) return;
  const cls = kind === 'wrong' ? 'practice-flash-wrong' : 'practice-flash-correct';
  canvasEl.classList.remove('practice-flash-wrong', 'practice-flash-correct');
  void canvasEl.offsetWidth; // restart the CSS animation even if it's already running
  canvasEl.classList.add(cls);
  clearTimeout(practiceFlashTimer);
  practiceFlashTimer = setTimeout(() => canvasEl.classList.remove(cls), kind === 'wrong' ? 380 : 260);
}

function updatePracticeStatsDisplay(){
  const el = document.getElementById('practiceStats');
  if (!el) return;
  if (!practiceMode) { el.style.display = "none"; return; }
  const total = practiceStats.correct + practiceStats.mistakes;
  const acc = total > 0 ? Math.round((practiceStats.correct / total) * 100) : 100;
  el.style.display = "";
  el.textContent = `Correct: ${practiceStats.correct}   Mistakes: ${practiceStats.mistakes}   Accuracy: ${acc}%   Tempo: ${Math.round(practiceSpeed * 100)}%`;
}

// Called once a step's required notes are all held down.
function onPracticeStepCleared(){
  practiceStats.correct++;
  if (practiceRampEnabled) {
    practiceSpeed = Math.min(practiceMaxSpeedPct / 100, practiceSpeed + practiceRampStepPct / 100);
  }
  practiceFlash('correct');
  updatePracticeStatsDisplay();
}

// Called from qwertyNoteOn for every freshly-pressed key while practice mode
// is on. If it isn't one of the notes the current step is waiting for, it's
// a mistake: flash red, count it, and optionally rewind a few steps.
function registerPracticeMistakeIfWrong(midi){
  const step = getPracticeStep(practiceCursor);
  if (!step) return;
  if (step.midis.includes(midi)) return;
  practiceStats.mistakes++;
  if (practiceMistakeFlash) practiceFlash('wrong');
  if (practiceRewindEnabled) {
    practiceCursor = rewindPracticeCursor(practiceCursor, practiceRewindSteps);
    const newStep = getPracticeStep(practiceCursor);
    if (newStep) {
      // Jump the timeline back to just before the rewound step so there's a
      // brief lead-in instead of landing exactly on top of the notes.
      const target = Math.max(0, newStep.t0 + noteDelay - 0.4);
      startTime = (performance.now() / 1000) - target;
    }
  }
  updatePracticeStatsDisplay();
}

// If a section loop is active and the timeline reached its end, jump back to
// the loop start (and, in practice mode, rewind the wait-for-notes cursor to
// match). Independent of practiceMode — works as a plain A-B loop too.
function applySectionLoop(curT){
  if (!practiceLoopEnabled) return curT;
  const end = practiceLoopEnd > practiceLoopStart ? practiceLoopEnd : midiDuration;
  if (curT < end) return curT;
  startTime = (performance.now() / 1000) - practiceLoopStart;
  if (practiceMode) {
    const idx = notes.findIndex(n => n.t0 + noteDelay >= practiceLoopStart);
    practiceCursor = idx === -1 ? 0 : idx;
  }
  return practiceLoopStart;
}

// Returns current (possibly frozen/ramped) time; keeps startTime advancing during a freeze. Also updates the practice status line.
function applyPracticeGate(rawT, dt){
  // Speed ramp / slow-motion: continuously siphon off (1 - practiceSpeed) of
  // every real second into startTime, so curT only advances at
  // practiceSpeed × real time. No-op once practiceSpeed reaches 1.
  if (practiceSpeed !== 1) {
    startTime += dt * (1 - practiceSpeed);
    rawT = (performance.now() / 1000) - startTime;
  }

  const step = getPracticeStep(practiceCursor);
  const statusEl = document.getElementById('practiceStatus');
  if (!step) {
    if (statusEl) statusEl.textContent = "";
    return rawT;
  }
  const stepStart = step.t0 + noteDelay;
  if (rawT < stepStart) {
    if (statusEl) statusEl.textContent = "";
    return rawT;
  }
  const allHeld = step.midis.every(m => qwertyPhysicallyHeld.has(m));
  if (allHeld) {
    practiceCursor = step.endIndex;
    onPracticeStepCleared();
    if (statusEl) statusEl.textContent = "";
    return rawT;
  }
  // Not all required keys are down yet — freeze the timeline right here by
  // advancing startTime in lockstep with the wall clock.
  startTime += dt;
  if (statusEl) {
    const names = step.midis.map(midiNoteName).join(" + ");
    statusEl.textContent = "Waiting for: " + names;
  }
  return stepStart;
}

// Small helper for the practice status text — turns a MIDI number into a
// readable note name like "C4" / "F#3".
function midiNoteName(midi){
  const names = ["C","C#","D","D#","E","F","F#","G","G#","A","A#","B"];
  const octave = Math.floor(midi / 12) - 1;
  return names[midi % 12] + octave;
}

const MIN_NOTE_DUR = 0.08;
const MIN_NOTE_HEIGHT_PX = 6;

// ---- Note textures ----
// Small tileable patterns painted onto an offscreen canvas, then wrapped as a
// repeating CanvasPattern. Cached per-style so switching the dropdown is instant.
const noteTexturePatternCache = {};
function paintNoteTexture(style, c, g){
  g.clearRect(0,0,c.width,c.height);
  if(style === "none") return;

  if(style === "classic"){
    g.fillStyle = "rgba(255,255,255,0.06)";
    g.fillRect(0,0,c.width,c.height);
    g.fillStyle = "rgba(255,255,255,0.22)";
    for(let y=0; y<c.height; y+=8){
      for(let x=0; x<c.width; x+=8){
        g.beginPath();
        g.arc(x+1.5, y+1.5, 0.9, 0, Math.PI*2);
        g.fill();
      }
    }
    g.strokeStyle = "rgba(255,255,255,0.13)";
    g.lineWidth = 0.7;
    g.beginPath();
    for(let i=-c.height; i<c.width; i += 10){
      g.moveTo(i, 0);
      g.lineTo(i + c.height, c.height);
    }
    g.stroke();
  } else if(style === "diagonal"){
    g.strokeStyle = "rgba(255,255,255,0.28)";
    g.lineWidth = 2;
    g.beginPath();
    for(let i=-c.height; i<c.width; i += 8){
      g.moveTo(i, 0);
      g.lineTo(i + c.height, c.height);
    }
    g.stroke();
  } else if(style === "carbon"){
    const cell = 8;
    for(let y=0; y<c.height; y+=cell){
      for(let x=0; x<c.width; x+=cell){
        const alt = ((x/cell) + (y/cell)) % 2 === 0;
        g.fillStyle = alt ? "rgba(255,255,255,0.10)" : "rgba(0,0,0,0.18)";
        g.fillRect(x, y, cell, cell);
        g.strokeStyle = "rgba(255,255,255,0.06)";
        g.strokeRect(x+0.5, y+0.5, cell-1, cell-1);
      }
    }
  } else if(style === "grid"){
    g.strokeStyle = "rgba(255,255,255,0.22)";
    g.lineWidth = 1;
    const step = 8;
    g.beginPath();
    for(let x=0; x<=c.width; x+=step){ g.moveTo(x,0); g.lineTo(x,c.height); }
    for(let y=0; y<=c.height; y+=step){ g.moveTo(0,y); g.lineTo(c.width,y); }
    g.stroke();
  } else if(style === "glass"){
    let grad = g.createLinearGradient(0,0,c.width,c.height);
    grad.addColorStop(0, "rgba(255,255,255,0.02)");
    grad.addColorStop(0.45, "rgba(255,255,255,0.32)");
    grad.addColorStop(0.55, "rgba(255,255,255,0.32)");
    grad.addColorStop(1, "rgba(255,255,255,0.02)");
    g.fillStyle = grad;
    g.fillRect(0,0,c.width,c.height);
  } else if(style === "scales"){
    g.strokeStyle = "rgba(255,255,255,0.24)";
    g.lineWidth = 1;
    const r = 8;
    for(let y=-r; y<c.height+r; y+=r){
      for(let x=-r; x<c.width+r; x+=r*2){
        g.beginPath();
        g.arc(x, y, r, 0, Math.PI, false);
        g.stroke();
        g.beginPath();
        g.arc(x+r, y, r, 0, Math.PI, false);
        g.stroke();
      }
    }
  } else if(style === "vfx"){
    // Bold glowing vertical light beams with a bright core and soft
    // falloff on each side, plus scattered digital static specks and
    // faint scanlines — matches the piano VFX reference image.
    g.fillStyle = "rgba(90,220,255,0.08)";
    g.fillRect(0,0,c.width,c.height);
    const beamXs = [4, 15, 26];
    for(const bx of beamXs){
      const beamGrad = g.createLinearGradient(bx-3, 0, bx+3, 0);
      beamGrad.addColorStop(0, "rgba(150,240,255,0)");
      beamGrad.addColorStop(0.5, "rgba(225,252,255,0.95)");
      beamGrad.addColorStop(1, "rgba(150,240,255,0)");
      g.fillStyle = beamGrad;
      g.fillRect(bx-3, 0, 6, c.height);
    }
    g.fillStyle = "rgba(255,255,255,0.05)";
    for(let y=0; y<c.height; y+=2){
      g.fillRect(0, y, c.width, 1);
    }
    g.fillStyle = "rgba(255,255,255,0.9)";
    for(let i=0;i<20;i++){
      const x = Math.random()*c.width, y = Math.random()*c.height;
      g.fillRect(x, y, 1, Math.random()*3+1);
    }
  }
}
function getNoteTexturePattern(style){
  if(style === "none" || style === "refract" || style === "custom") return null;
  if(noteTexturePatternCache[style]) return noteTexturePatternCache[style];
  const c = document.createElement('canvas');
  c.width = 32; c.height = 32;
  const g = c.getContext('2d');
  paintNoteTexture(style, c, g);
  const pat = ctx.createPattern(c, "repeat");
  noteTexturePatternCache[style] = pat;
  return pat;
}

// ---- "Refract" note texture: refract.mp4 drawn onto notes, recolored to the note's color via "hue" blend mode. ----
let refractVideo = null;
let refractVideoReady = false;
// The "canplay" event alone is not reliable (it can be missed/starved on a busy page, and the
// video then silently stays on the fallback look forever), so also trust readyState.
function refractVideoOk(){
  if(!refractVideoReady && typeof refractVideo !== 'undefined' && refractVideo && refractVideo.readyState >= 3 && refractVideo.videoWidth) refractVideoReady = true;
  return !!(refractVideoReady && refractVideo && refractVideo.videoWidth);
}
let refractVideoLoadAttempted = false;
let refractFrameCounter = 0; // bumped once per drawWaterfall() call
function initRefractVideo(){
  if(refractVideoLoadAttempted) return;
  refractVideoLoadAttempted = true;
  refractVideo = document.createElement("video");
  refractVideo.src = "./refract.mp4";
  refractVideo.loop = true;
  refractVideo.muted = true;
  refractVideo.playsInline = true;
  refractVideo.autoplay = true;
  refractVideo.preload = "auto";
  refractVideo.addEventListener("canplay", () => { refractVideoReady = true; });
  refractVideo.addEventListener("error", () => {
    refractVideoReady = false;
    const err = refractVideo.error;
    console.warn('Note texture "refract" needs a file named "refract.mp4" placed in the same folder as index.html.', err ? `(code ${err.code}: ${err.message})` : "");
  });
  // Autoplay can be blocked until a user gesture; safe to ignore here.
  refractVideo.play().catch(() => {});
}
// Golden-ratio offset generator: spreads an integer seed into 0..1 so notes sample different video regions.
function refractSeedFrac(seed, mult){
  const v = seed * mult;
  return v - Math.floor(v);
}

// ---- WebGL refraction engine ----
// GLSL chromatic-aberration/prism shader on refract.mp4, recolored and drawn into the note/key shape.
let refractGL = null, refractGLCanvasEl = null, refractGLProgram = null;
let refractGLTex = null, refractGLBuf = null;
let refractGLAvailable = null; // null = not tested yet, true/false after first attempt
let refractGLUniforms = {};
const REFRACT_GL_SIZE = 160;
let refractGLFrameStamp = -1; // which drawWaterfall() call last uploaded the video frame

function initRefractGL(){
  if(refractGLAvailable !== null) return refractGLAvailable;
  try{
    refractGLCanvasEl = document.createElement("canvas");
    refractGLCanvasEl.width = REFRACT_GL_SIZE;
    refractGLCanvasEl.height = REFRACT_GL_SIZE;
    const gl = refractGLCanvasEl.getContext("webgl", { premultipliedAlpha: false, alpha: false })
      || refractGLCanvasEl.getContext("experimental-webgl", { premultipliedAlpha: false, alpha: false });
    if(!gl) { refractGLAvailable = false; return false; }
    refractGL = gl;

    const vsSrc = `
      attribute vec2 aPos;
      varying vec2 vUv;
      void main(){
        vUv = aPos * 0.5 + 0.5;
        gl_Position = vec4(aPos, 0.0, 1.0);
      }
    `;
    const fsSrc = `
      precision mediump float;
      varying vec2 vUv;
      uniform sampler2D uVideo;
      uniform vec2 uCropOffset;
      uniform vec2 uCropScale;
      uniform vec3 uColor;
      uniform vec3 uColor2;
      uniform float uAberration;
      // Fraction (0..1) of the gradient ramp at this quad's top/bottom edge.
      // Defaults (0, 1) reproduce the old local per-quad blend (full uColor
      // -> uColor2 across just this shape). Callers drawing a falling note
      // instead pass the note's position within the whole play field, so
      // color reflects how far it has fallen rather than its own height.
      uniform float uGradT0;
      uniform float uGradT1;

      // RGB<->HSL conversions; keeps the note's hue/saturation, pulls lightness from the video for detail.
      vec3 rgb2hsl(vec3 c){
        float maxc = max(max(c.r, c.g), c.b);
        float minc = min(min(c.r, c.g), c.b);
        float l = (maxc + minc) * 0.5;
        float h = 0.0;
        float s = 0.0;
        if(maxc != minc){
          float d = maxc - minc;
          s = l > 0.5 ? d / (2.0 - maxc - minc) : d / (maxc + minc);
          if(maxc == c.r){ h = (c.g - c.b) / d + (c.g < c.b ? 6.0 : 0.0); }
          else if(maxc == c.g){ h = (c.b - c.r) / d + 2.0; }
          else { h = (c.r - c.g) / d + 4.0; }
          h /= 6.0;
        }
        return vec3(h, s, l);
      }
      float hue2rgb(float p, float q, float t){
        if(t < 0.0) t += 1.0;
        if(t > 1.0) t -= 1.0;
        if(t < 1.0/6.0) return p + (q - p) * 6.0 * t;
        if(t < 1.0/2.0) return q;
        if(t < 2.0/3.0) return p + (q - p) * (2.0/3.0 - t) * 6.0;
        return p;
      }
      vec3 hsl2rgb(vec3 hsl){
        float h = hsl.x, s = hsl.y, l = hsl.z;
        if(s == 0.0) return vec3(l);
        float q = l < 0.5 ? l * (1.0 + s) : l + s - l * s;
        float p = 2.0 * l - q;
        return vec3(
          hue2rgb(p, q, h + 1.0/3.0),
          hue2rgb(p, q, h),
          hue2rgb(p, q, h - 1.0/3.0)
        );
      }

      vec3 tapRGB(vec2 p, vec2 dir){
        return vec3(texture2D(uVideo, p + dir * uAberration).r,
                    texture2D(uVideo, p).g,
                    texture2D(uVideo, p - dir * uAberration).b);
      }

      void main(){
        vec2 uv = uCropOffset + vUv * uCropScale;
        vec2 dir = vUv - 0.5;
        // Small high-contrast details of the video (triangles / arrow-like marks) turned into harsh
        // glitches once the video was zoomed onto a narrow key. Average a few taps, mostly along the
        // key's length, so such details smear into soft flowing streaks instead.
        vec2 sy = vec2(0.0, uCropScale.y * 0.035);
        vec2 sx = vec2(uCropScale.x * 0.012, 0.0);
        vec3 c = tapRGB(uv, dir) * 0.30
               + (tapRGB(uv + sy, dir) + tapRGB(uv - sy, dir)) * 0.18
               + (tapRGB(uv + sy * 2.0, dir) + tapRGB(uv - sy * 2.0, dir)) * 0.09
               + (tapRGB(uv + sx, dir) + tapRGB(uv - sx, dir)) * 0.08;
        float r = c.r, g = c.g, b = c.b;
        float luma = dot(vec3(r, g, b), vec3(0.299, 0.587, 0.114));
        float fringe = abs(r - b) * 1.6;

        // Push contrast on the video's luminance so the wood-grain / wave
        // detail reads clearly instead of flattening into gray.
        float contrastLuma = clamp((luma - 0.5) * 1.6 + 0.5, 0.0, 1.0);

        // Blends uColor -> uColor2 for gradient tracks (no-op if equal).
        // Interpolated in HSL (shortest hue path), not RGB, to avoid a gray seam.
        vec3 hslA = rgb2hsl(uColor);
        vec3 hslB = rgb2hsl(uColor2);
        float gradT = clamp(mix(uGradT1, uGradT0, vUv.y), 0.0, 1.0);
        float dh = hslB.x - hslA.x;
        if(dh > 0.5) dh -= 1.0;
        if(dh < -0.5) dh += 1.0;
        float hue = fract(hslA.x + dh * gradT + 1.0);
        float satGrad = mix(hslA.y, hslB.y, gradT);
        float lightness = clamp(contrastLuma * 0.8 + fringe * 0.3, 0.14, 0.94); // floor: no near-black specks
        // Force strong saturation so the result reads as vivid track color
        // (green stays green, blue stays blue) rather than washing pale.
        // Black / white / grey tracks have no hue: forcing min saturation 0.65 made them red, and lightness from the
        // video alone could never be black or white. "chroma" fades 0 (achromatic) .. 1 (a real colour).
        float chroma = smoothstep(0.04, 0.22, satGrad);
        float sat = mix(0.0, max(satGrad, 0.65), chroma);
        float lightGrey = clamp(mix(hslA.z, hslB.z, gradT) + (lightness - 0.5) * 0.5, 0.0, 1.0);   // colour's own lightness + a little video detail
        lightness = mix(lightGrey, lightness, chroma);
        vec3 tinted = hsl2rgb(vec3(hue, sat, lightness));

        gl_FragColor = vec4(tinted, 1.0);
      }
    `;
    function compile(type, src){
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if(!gl.getShaderParameter(sh, gl.COMPILE_STATUS)){
        console.warn("Refract shader compile error:", gl.getShaderInfoLog(sh));
        return null;
      }
      return sh;
    }
    const vs = compile(gl.VERTEX_SHADER, vsSrc);
    const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
    if(!vs || !fs) { refractGLAvailable = false; return false; }

    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if(!gl.getProgramParameter(prog, gl.LINK_STATUS)){
      console.warn("Refract shader link error:", gl.getProgramInfoLog(prog));
      refractGLAvailable = false;
      return false;
    }
    refractGLProgram = prog;

    refractGLBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, refractGLBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, 1,1]), gl.STATIC_DRAW);

    // Video frames upload top-row-first, but WebGL's texture V axis is
    // bottom-up — without this the refract texture renders upside down.
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);

    refractGLTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, refractGLTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    refractGLUniforms = {
      uVideo: gl.getUniformLocation(prog, "uVideo"),
      uCropOffset: gl.getUniformLocation(prog, "uCropOffset"),
      uCropScale: gl.getUniformLocation(prog, "uCropScale"),
      uColor: gl.getUniformLocation(prog, "uColor"),
      uColor2: gl.getUniformLocation(prog, "uColor2"),
      uAberration: gl.getUniformLocation(prog, "uAberration"),
      uGradT0: gl.getUniformLocation(prog, "uGradT0"),
      uGradT1: gl.getUniformLocation(prog, "uGradT1"),
    };
    refractGLAvailable = true;
    return true;
  } catch(e){
    console.warn("WebGL refract init failed:", e);
    refractGLAvailable = false;
    return false;
  }
}
// Uploads the current video frame to the GL texture — at most once per
// rendered frame no matter how many notes/keys use the texture that frame,
// tagged by `frameStamp` (drawWaterfall() bumps a counter each call).
function uploadRefractVideoFrame(frameStamp){
  if(refractGLFrameStamp === frameStamp) return;
  refractGLFrameStamp = frameStamp;
  const gl = refractGL;
  gl.bindTexture(gl.TEXTURE_2D, refractGLTex);
  try{
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, refractVideo);
  } catch(e) { /* video not ready this frame — keep last uploaded frame */ }
}
// Tiny 1x1-canvas trick to turn ANY CSS color string (hex, hsl(), rgba(),
// named colors — rainbow mode uses hsl()) into 0..1 floats for the shader.
//
// getImageData() forces the browser to stall and sync the GPU->CPU, which
// is one of the most expensive things you can do on a canvas. With the
// refract note texture this ran twice per visible note, every frame — for
// a screen full of falling notes that's dozens of forced GPU syncs per
// frame, and is the main reason "refract" felt heavy. Colors repeat a lot
// (same track = same color for many notes/frames), so a small cache turns
// almost all of those calls into a plain object lookup instead.
let refractColorProbe = null;
const refractColorCache = new Map();
const REFRACT_COLOR_CACHE_MAX = 256; // plenty for rainbow mode's slowly-rotating hues; keeps memory bounded
function colorToFloatRgb(color){
  const cached = refractColorCache.get(color);
  if (cached) return cached;

  if(!refractColorProbe){
    refractColorProbe = document.createElement("canvas");
    refractColorProbe.width = 1; refractColorProbe.height = 1;
  }
  const pc = refractColorProbe.getContext("2d", { willReadFrequently: true });
  pc.fillStyle = color;
  pc.fillRect(0,0,1,1);
  const d = pc.getImageData(0,0,1,1).data;
  const rgb = [d[0]/255, d[1]/255, d[2]/255];

  if (refractColorCache.size >= REFRACT_COLOR_CACHE_MAX) refractColorCache.clear();
  refractColorCache.set(color, rgb);
  return rgb;
}
// Runs the shader pass for one note/key and draws the tiny GL canvas onto
// the main 2D canvas, clipped to a rounded rect. Returns false (caller
// should fall back to the plain fill) if WebGL or the video isn't ready.
function drawRefractGL(ctx2d, x, y, w, h, r, color, color2, alpha, seed, frameStamp, gradT0=0, gradT1=1, shaped=false){
  if(!initRefractGL()) return false;
  if(!refractVideoOk()) return false;
  uploadRefractVideoFrame(frameStamp);

  const gl = refractGL;
  const zoom = Math.max(1, refractZoom);
  const vw = refractVideo.videoWidth, vh = refractVideo.videoHeight;
  // Crop window matches the note/key's own aspect ratio so the video isn't distorted when drawn back onto the box.
  const boxAspect = w / h;
  const videoAspect = vw / vh;
  let cropW, cropH; // in source video pixels, before zoom
  if(boxAspect > videoAspect){
    cropW = vw;
    cropH = vw / boxAspect;
  } else {
    cropH = vh;
    cropW = vh * boxAspect;
  }
  const cropFracX = Math.min(1, cropW / vw / zoom);
  const cropFracY = Math.min(1, cropH / vh / zoom);
  const marginFracX = Math.max(0, 1 - cropFracX);
  const marginFracY = Math.max(0, 1 - cropFracY);
  const offX = refractSeedFrac(seed, 0.6180339887) * marginFracX;
  const offY = refractSeedFrac(seed, 0.3819660113) * marginFracY;
  const [cr, cg, cb] = colorToFloatRgb(color);
  const [cr2, cg2, cb2] = colorToFloatRgb(color2 || color);

  gl.viewport(0, 0, REFRACT_GL_SIZE, REFRACT_GL_SIZE);
  gl.useProgram(refractGLProgram);
  gl.bindBuffer(gl.ARRAY_BUFFER, refractGLBuf);
  const aPos = gl.getAttribLocation(refractGLProgram, "aPos");
  gl.enableVertexAttribArray(aPos);
  gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, refractGLTex);
  gl.uniform1i(refractGLUniforms.uVideo, 0);
  gl.uniform2f(refractGLUniforms.uCropOffset, offX, offY);
  gl.uniform2f(refractGLUniforms.uCropScale, cropFracX, cropFracY);
  gl.uniform3f(refractGLUniforms.uColor, cr, cg, cb);
  gl.uniform3f(refractGLUniforms.uColor2, cr2, cg2, cb2);
  gl.uniform1f(refractGLUniforms.uAberration, refractStrength);
  gl.uniform1f(refractGLUniforms.uGradT0, gradT0);
  gl.uniform1f(refractGLUniforms.uGradT1, gradT1);

  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

  ctx2d.save();
  if (shaped) {
    // Clip to the note's own noteShapeStyle (diamond, capsule, hexagon,
    // etc.) instead of always a plain rounded rect, so the visible refract
    // content matches the shape the outline is drawn in.
    traceNoteShapePath(ctx2d, x, y, w, h, r);
  } else {
    ctx2d.beginPath();
    ctx2d.moveTo(x + r, y);
    ctx2d.lineTo(x + w - r, y);
    ctx2d.arcTo(x + w, y, x + w, y + r, r);
    ctx2d.lineTo(x + w, y + h - r);
    ctx2d.arcTo(x + w, y + h, x + w - r, y + h, r);
    ctx2d.lineTo(x + r, y + h);
    ctx2d.arcTo(x, y + h, x, y + h - r, r);
    ctx2d.lineTo(x, y + r);
    ctx2d.arcTo(x, y, x + r, y, r);
    ctx2d.closePath();
  }
  ctx2d.clip();
  ctx2d.globalAlpha = alpha;
  ctx2d.drawImage(refractGLCanvasEl, x, y, w, h);
  ctx2d.restore();
  return true;
}
// 2D-canvas fallback (used only if WebGL is unavailable in this browser).
// Black / white / grey tint for the 2D fallback: the "hue"/"color" blend modes have no hue to apply for such a
// colour, so the video stayed multicoloured / mid-grey. Darken or lighten it towards the colour instead.
function applyGreyTint(ctx, x, y, w, h, color, color2, alpha){
  const a = colorToFloatRgb(color), b = colorToFloatRgb(color2 || color);
  const chroma = (c) => Math.max(c[0], c[1], c[2]) - Math.min(c[0], c[1], c[2]);
  if (chroma(a) > 0.1 || chroma(b) > 0.1) return;
  const l = (a[0] + a[1] + a[2] + b[0] + b[1] + b[2]) / 6;
  ctx.globalCompositeOperation = "source-over";
  ctx.globalAlpha = alpha * Math.min(0.9, 0.1 + Math.abs(l - 0.5) * 1.8);
  ctx.fillStyle = l < 0.5 ? "#000" : "#fff";
  ctx.fillRect(x, y, w, h);
}
function drawRefractNoteTextureFallback2D(ctx, x, y, w, h, r, color, color2, alpha, seed=0){
  if(!refractVideoLoadAttempted) initRefractVideo();
  if(!refractVideoOk()) return false;

  const vw = refractVideo.videoWidth, vh = refractVideo.videoHeight;
  const scale = Math.max(w / vw, h / vh) * Math.max(1, refractZoom);
  const sw = Math.min(vw, w / scale), sh = Math.min(vh, h / scale);
  const marginX = Math.max(0, vw - sw), marginY = Math.max(0, vh - sh);
  const sx = marginX > 0 ? refractSeedFrac(seed, 0.6180339887) * marginX : 0;
  const sy = marginY > 0 ? refractSeedFrac(seed, 0.3819660113) * marginY : 0;

  ctx.save();
  // Clip to the note's own noteShapeStyle (diamond, capsule, hexagon, etc.)
  // instead of always a plain rounded rect, so the visible refract content
  // matches the shape the outline is drawn in.
  traceNoteShapePath(ctx, x, y, w, h, r);
  ctx.clip();

  ctx.globalAlpha = alpha;
  ctx.filter = "saturate(1.9) brightness(1.2) contrast(1.15)";
  ctx.drawImage(refractVideo, sx, sy, sw, sh, x, y, w, h);
  ctx.filter = "none";

  const tintStyle = (color2 && color2 !== color)
    ? buildTwoColorGradient(ctx, x, color, color2, 0, pianoY)
    : color;
  ctx.globalCompositeOperation = "hue";
  ctx.fillStyle = tintStyle;
  ctx.fillRect(x, y, w, h);
  ctx.globalCompositeOperation = "color";
  ctx.globalAlpha = alpha;
  ctx.fillRect(x, y, w, h);
  applyGreyTint(ctx, x, y, w, h, color, color2, alpha);

  ctx.restore();
  return true;
}
// Draws the refract texture on a note (WebGL shader, or 2D tint fallback). `seed` (MIDI number) offsets the sampled video region.
function drawRefractNoteTexture(ctx, x, y, w, h, r, color, alpha, seed=0, color2=null){
  if(!refractVideoLoadAttempted) initRefractVideo();
  if(!refractVideoOk()) return false;
  // Where this note's top/bottom edges sit within the whole falling-note
  // play field (0 = top of screen, 1 = the keybed) — used so the note's
  // color reflects how far it has fallen, not its own height.
  const gradT0 = pianoY > 0 ? Math.max(0, Math.min(1, y / pianoY)) : 0;
  const gradT1 = pianoY > 0 ? Math.max(0, Math.min(1, (y + h) / pianoY)) : 1;
  // shaped=true: clip the refract content to noteShapeStyle, same as the note's own fill/outline.
  if(drawRefractGL(ctx, x, y, w, h, r, color, color2, alpha, seed, refractFrameCounter, gradT0, gradT1, true)) return true;
  return drawRefractNoteTextureFallback2D(ctx, x, y, w, h, r, color, color2, alpha, seed);
}
// Same idea, used for a currently-pressed piano key (drawn each frame on
// top of the cached idle keyboard — idle/unpressed keys never get this
// texture, only keys actively sounding a note do).
function drawRefractKeyTexture(ctx, x, y, w, h, r, color, alpha, seed=0, color2=null){
  if(!refractVideoLoadAttempted) initRefractVideo();
  if(!refractVideoOk()) return false;
  if(drawRefractGL(ctx, x, y, w, h, r, color, color2, alpha, seed, refractFrameCounter)) return true;
  return drawRefractKeyTextureFallback2D(ctx, x, y, w, h, r, color, color2, alpha, seed);
}
// 2D-canvas fallback for keys (used only if WebGL is unavailable).
function drawRefractKeyTextureFallback2D(ctx, x, y, w, h, r, color, color2, alpha, seed=0){
  if(!refractVideoLoadAttempted) initRefractVideo();
  if(!refractVideoOk()) return false;

  const vw = refractVideo.videoWidth, vh = refractVideo.videoHeight;
  const scale = Math.max(w / vw, h / vh) * Math.max(1, refractZoom);
  const sw = Math.min(vw, w / scale), sh = Math.min(vh, h / scale);
  const marginX = Math.max(0, vw - sw), marginY = Math.max(0, vh - sh);
  const sx = marginX > 0 ? refractSeedFrac(seed, 0.6180339887) * marginX : 0;
  const sy = marginY > 0 ? refractSeedFrac(seed, 0.3819660113) * marginY : 0;

  ctx.save();
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + h - r);
  ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.lineTo(x + r, y + h);
  ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
  ctx.clip();

  ctx.globalAlpha = alpha;
  ctx.shadowColor = color;
  ctx.shadowBlur = 16;
  ctx.filter = "saturate(1.9) brightness(1.25) contrast(1.15)";
  ctx.drawImage(refractVideo, sx, sy, sw, sh, x, y, w, h);
  ctx.filter = "none";
  ctx.shadowBlur = 0;

  const keyTintStyle = (color2 && color2 !== color)
    ? buildTwoColorGradient(ctx, x, color, color2, y, y + h)
    : color;
  ctx.globalCompositeOperation = "hue";
  ctx.fillStyle = keyTintStyle;
  ctx.fillRect(x, y, w, h);
  ctx.globalCompositeOperation = "color";
  ctx.globalAlpha = alpha;
  ctx.fillRect(x, y, w, h);
  applyGreyTint(ctx, x, y, w, h, color, color2, alpha);

  ctx.restore();
  return true;
}

// ---- Key textures ----
// Same idea as note textures, but tiled a bit larger since keys are bigger.
const keyTexturePatternCache = {};
function paintKeyTexture(style, c, g){
  g.clearRect(0,0,c.width,c.height);
  if(style === "none") return;

  if(style === "ivory"){
    for(let i=0;i<140;i++){
      const x = Math.random()*c.width, y = Math.random()*c.height;
      g.strokeStyle = `rgba(120,110,90,${0.05 + Math.random()*0.08})`;
      g.lineWidth = 0.6;
      g.beginPath();
      g.moveTo(x, y);
      g.lineTo(x + (Math.random()*10-5), y + (Math.random()*18+4));
      g.stroke();
    }
  } else if(style === "wood"){
    g.fillStyle = "rgba(120,74,38,0.10)";
    g.fillRect(0,0,c.width,c.height);
    for(let y=0; y<c.height; y+=5){
      g.strokeStyle = `rgba(80,45,20,${0.10 + (y%15===0?0.10:0)})`;
      g.lineWidth = 1.1;
      g.beginPath();
      let yy = y;
      for(let x=0;x<=c.width;x+=8){
        yy += Math.sin(x*0.3+y)*0.6;
        g.lineTo(x, yy);
      }
      g.stroke();
    }
  } else if(style === "marble"){
    g.fillStyle = "rgba(0,0,0,0.03)";
    g.fillRect(0,0,c.width,c.height);
    for(let i=0;i<6;i++){
      g.strokeStyle = `rgba(90,90,100,${0.10 + Math.random()*0.10})`;
      g.lineWidth = 0.8 + Math.random()*1.2;
      g.beginPath();
      let x = Math.random()*c.width, y = 0;
      g.moveTo(x,y);
      for(let s=0; s<6; s++){
        x += (Math.random()*40-20);
        y += c.height/6;
        g.quadraticCurveTo(x + (Math.random()*20-10), y - c.height/12, x, y);
      }
      g.stroke();
    }
  } else if(style === "carbon"){
    const cell = 6;
    for(let y=0; y<c.height; y+=cell){
      for(let x=0; x<c.width; x+=cell){
        const alt = ((x/cell) + (y/cell)) % 2 === 0;
        g.fillStyle = alt ? "rgba(255,255,255,0.05)" : "rgba(0,0,0,0.12)";
        g.fillRect(x, y, cell, cell);
      }
    }
  } else if(style === "brushed"){
    for(let y=0; y<c.height; y+=1){
      g.strokeStyle = `rgba(255,255,255,${0.03 + Math.random()*0.05})`;
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(0,y);
      g.lineTo(c.width,y);
      g.stroke();
    }
  } else if(style === "vfx"){
    // Same bold glowing beams as the note VFX texture, tiled larger with
    // more beams/specks to suit the bigger key surface.
    g.fillStyle = "rgba(90,220,255,0.08)";
    g.fillRect(0,0,c.width,c.height);
    const beamXs = [8, 24, 40, 56];
    for(const bx of beamXs){
      const beamGrad = g.createLinearGradient(bx-5, 0, bx+5, 0);
      beamGrad.addColorStop(0, "rgba(150,240,255,0)");
      beamGrad.addColorStop(0.5, "rgba(225,252,255,0.9)");
      beamGrad.addColorStop(1, "rgba(150,240,255,0)");
      g.fillStyle = beamGrad;
      g.fillRect(bx-5, 0, 10, c.height);
    }
    g.fillStyle = "rgba(255,255,255,0.05)";
    for(let y=0; y<c.height; y+=2){
      g.fillRect(0, y, c.width, 1);
    }
    g.fillStyle = "rgba(255,255,255,0.8)";
    for(let i=0;i<40;i++){
      const x = Math.random()*c.width, y = Math.random()*c.height;
      g.fillRect(x, y, 1.5, Math.random()*4+1);
    }
  }
}
function getKeyTexturePattern(style){
  if(style === "none" || style === "refract") return null;
  if(keyTexturePatternCache[style]) return keyTexturePatternCache[style];
  const c = document.createElement('canvas');
  c.width = 64; c.height = 64;
  const g = c.getContext('2d');
  paintKeyTexture(style, c, g);
  const pat = ctx.createPattern(c, "repeat");
  keyTexturePatternCache[style] = pat;
  return pat;
}

document.getElementById('particleType').onchange = e => particleType = e.target.value;
document.getElementById('particleAmount').oninput = e => { particleAmount = clampNum(e.target.value, 0, 500, particleAmount); notifyManualPerfOverride(); };
document.getElementById('particleSize').oninput = e => particleSize = clampNum(e.target.value, 0, 16, particleSize);
document.getElementById('particleSizeRandom').oninput = e => particleSizeRandom = clampNum(e.target.value, 0, 100, particleSizeRandom);
document.getElementById('particleSpeed').oninput = e => particleSpeed = clampNum(e.target.value, 0, 3, particleSpeed);
document.getElementById('particleVelocityRandom').oninput = e => particleVelocityRandom = clampNum(e.target.value, 0, 100, particleVelocityRandom);
document.getElementById('particleVelocitySpread').oninput = e => particleVelocitySpread = clampNum(e.target.value, 0, 100, particleVelocitySpread);
document.getElementById('particleVelocityResponse').oninput = e => particleVelocityResponse = clampNum(e.target.value, 0, 100, particleVelocityResponse);
document.getElementById('particleEmitterSize').oninput = e => particleEmitterSize = clampNum(e.target.value, 0, 100, particleEmitterSize);
document.getElementById('particleAlpha').oninput = e => particleAlpha = clampNum(e.target.value, 0, 1, particleAlpha);
document.getElementById('particleLifetime').oninput = e => particleLifetime = clampNum(e.target.value, 20, 80, particleLifetime);
document.getElementById('particleLifeRandom').oninput = e => particleLifeRandom = clampNum(e.target.value, 0, 100, particleLifeRandom);
document.getElementById('particleHelix').oninput = e => particleHelixAmount = clampNum(e.target.value, 0, 3, particleHelixAmount);
document.getElementById('particleSpiralSpeed').oninput = e => particleSpiralSpeed = clampNum(e.target.value, 0, 300, particleSpiralSpeed);
document.getElementById('helixEnabled').onchange = e => {
  helixEnabled = !!e.target.checked;
  if (helixEnabled && particleHelixAmount <= 0) {
    particleHelixAmount = 1.2;
    const slider = document.getElementById('particleHelix');
    if (slider) slider.value = particleHelixAmount;
  }
};
document.getElementById('particleSideways').oninput = e => particleSideways = clampNum(e.target.value, 0, 3, particleSideways);
document.getElementById('disableParticles').onchange = e => disableParticles = !!e.target.checked;
document.getElementById('resetParticles').onclick = () => particles = [];
document.getElementById('particleBlur').onchange = e => { particleBlur = !!e.target.checked; notifyManualPerfOverride(); };
document.getElementById('particleGlow').oninput = e => particleGlow = clampNum(e.target.value, 0, 20, particleGlow);
document.getElementById('pianoAlpha').oninput = e => pianoAlpha = clampNum(e.target.value, 0, 1, pianoAlpha);
{ const el = document.getElementById('keyLight'); if (el) el.oninput = e => keyLightAmt = clampNum(e.target.value, 0, 1, keyLightAmt); }
document.getElementById('nightMode').onchange = e => { nightMode = !!e.target.checked; markPianoBaseDirty(); };
document.getElementById('tempo').oninput = e => tempoValue = clampNum(e.target.value, 30, 220, tempoValue);
document.getElementById('clearMidi').onclick = () => {notes = []; midiLoaded = false; handTracks = []; particles = []; stopWaterfall();};
document.getElementById('autoplay').onchange = e => autoplay = !!e.target.checked;
document.getElementById('noteTextureStyle').onchange = e => {
  noteTextureStyle = e.target.value;
  // Picking the video note texture automatically switches the piano keys
  // to the same live video texture too, so you don't have to set both
  // dropdowns by hand — it can still be changed back manually afterwards.
  if(noteTextureStyle === "refract"){
    keyTextureStyle = "refract";
    const keySel = document.getElementById('keyTextureStyle');
    if(keySel) keySel.value = "refract";
    markPianoBaseDirty();
  }
};

// ---- "Custom PNG" note texture: your own image on every note, breathing slowly (ambient pulse). ----
// The image is shrunk once to <=256px so drawing it on hundreds of notes per frame stays cheap.
// It is not saved in presets (a file can't be stored there); re-pick it after a restart.
const customTex = { canvas: null, pattern: null, opacity: 0.7, pulse: 0.5, speed: 0.35, wave: 0.3, tile: 1, mode: "stretch", scrollX: 0, scrollY: 0.2 };

function drawCustomNoteTexture(c, x, y, w, h, rad, seed){
  const img = customTex.canvas;
  if(!img) return;
  // 0..1 sine; "wave" shifts the phase per note (by pitch) so the notes shimmer in a ripple instead of in unison
  const t = performance.now() / 1000;
  const k = 0.5 + 0.5 * Math.sin(2 * Math.PI * (customTex.speed * t + customTex.wave * (seed || 0) * 0.173));
  const a = customTex.opacity * (1 - customTex.pulse * (1 - k));
  if(a <= 0.003) return;
  const iw = img.width, ih = img.height;
  if(!iw || !ih) return;
  const size = Math.max(0.05, customTex.tile);   // the "Size" slider
  c.save();
  c.globalAlpha = Math.min(1, a);
  traceNoteShapePath(c, x, y, w, h, rad);   // the note's OWN outline (hexagon, diamond, capsule...), not a rectangle
  const scrolling = Math.abs(customTex.scrollX) + Math.abs(customTex.scrollY) > 0.001;
  if(customTex.mode === "tile" || scrolling){
    // (scrolling needs a repeating picture, so a moving texture always uses this branch)
    // Repeated, never distorted: ONE uniform scale for both axes (size 1 = the picture is as wide as the note), and the
    // pattern is anchored to the note's own top-left corner, so the texture travels with the note instead of the note
    // sliding over a fixed wallpaper.
    if(!customTex.pattern) customTex.pattern = c.createPattern(img, "repeat");
    if(customTex.pattern){
      const sc = size * w / iw;
      // scroll speeds are in "pictures per second" (1 = one whole picture per second); the fractional part keeps the numbers small
      const ox = ((t * customTex.scrollX) % 1) * iw * sc, oy = ((t * customTex.scrollY) % 1) * ih * sc;
      if(customTex.pattern.setTransform) customTex.pattern.setTransform(new DOMMatrix().translate(x + ox, y + oy).scale(sc));
      c.fillStyle = customTex.pattern;
      c.fill();
    }
  } else {
    // "Stretch" no longer squashes the picture to the note's width x length (that is what warped it): it is scaled
    // uniformly until it COVERS the note and the overflow is cropped. Size >= 1 zooms in further.
    c.clip();
    const sc = Math.max(w / iw, h / ih) * Math.max(1, size), dw = iw * sc, dh = ih * sc;
    c.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
  }
  c.restore();
}

(function wireKeyLamps(){
  const $ = id => document.getElementById(id);
  const cfg = window.KEYLAMP = { on: true, intensity: 0.8, range: 3.5, height: 0.7 };
  try { Object.assign(cfg, JSON.parse(localStorage.getItem("bp_keylamp") || "{}")); } catch (err) {}
  const save = () => { try { localStorage.setItem("bp_keylamp", JSON.stringify(cfg)); } catch (err) {} };
  const sliders = [["keyLampIntensity", "intensity"], ["keyLampRange", "range"], ["keyLampHeight", "height"]];
  if($("keyLampOn")){ $("keyLampOn").checked = !!cfg.on; $("keyLampOn").onchange = ev => { cfg.on = !!ev.target.checked; save(); }; }
  for(const [id, key] of sliders){
    const el = $(id); if(!el) continue;
    el.value = cfg[key];
    el.oninput = () => { const v = parseFloat(el.value); if(isFinite(v)){ cfg[key] = v; save(); } };
  }
})();

(function wireKeyLook(){
  const $ = id => document.getElementById(id);
  const LOOK_DEFAULTS = { gloss: 0.5, shine: 0.5, warm: 0.25, round: 0.5, taper: 0.5,
    blackWidth: 1, blackLength: 0.62, stagger: 1, blackRaise: 1, keyThickness: 1, keyTravel: 1, flatTop: 1 };
  const look = window.KEYLOOK = Object.assign({}, LOOK_DEFAULTS);
  try { Object.assign(look, JSON.parse(localStorage.getItem("bp_keylook") || "{}")); } catch (err) {}
  window.HANDS_DIM = 0.6;
  try { const v = parseFloat(localStorage.getItem("bp_handsdim")); if(isFinite(v)) window.HANDS_DIM = Math.min(1, Math.max(0, v)); } catch (err) {}
  // keys whose change alters the keyboard LAYOUT (blackW / blackH / shifts are cached in recomputeVisibleKeyLists)
  const LAYOUT_KEYS = new Set(["blackWidth", "blackLength", "stagger", "blackRaise", "keyThickness", "keyTravel", "flatTop"]);
  const LOOK_SLIDERS = [["keyLookGloss", "gloss"], ["keyLookShine", "shine"], ["keyLookWarm", "warm"], ["keyLookRound", "round"], ["keyLookTaper", "taper"],
    ["keyLookBlackWidth", "blackWidth"], ["keyLookBlackLength", "blackLength"], ["keyLookStagger", "stagger"], ["keyLookBlackRaise", "blackRaise"],
    ["keyLookFlat", "flatTop"], ["keyLookThickness", "keyThickness"], ["keyLookTravel", "keyTravel"]];
  const saveLook = () => { try { localStorage.setItem("bp_keylook", JSON.stringify(look)); } catch (err) {} };
  const showVal = (id, key) => { const d = $(id + "Display"); if(d) d.textContent = (key === "blackLength") ? Math.round(look[key] * 100) + "%" : look[key].toFixed(2); };
  const relayout = () => { if(typeof recomputeVisibleKeyLists === "function"){ recomputeVisibleKeyLists(); if(typeof drawWaterfall === "function") drawWaterfall(0); } };
  for(const [id, key] of LOOK_SLIDERS){
    const el = $(id); if(!el) continue;
    el.value = look[key];
    showVal(id, key);
    el.oninput = () => {
      const v = parseFloat(el.value);
      if(!isFinite(v)) return;
      look[key] = v; saveLook(); showVal(id, key);
      if(LAYOUT_KEYS.has(key)) relayout();
    };
  }
  const resetShape = $("keyLookResetShape");
  if(resetShape) resetShape.onclick = () => {
    for(const [id, key] of LOOK_SLIDERS){
      if(!(key in LOOK_DEFAULTS) || ["gloss", "shine", "warm", "round", "taper"].includes(key)) continue;
      look[key] = LOOK_DEFAULTS[key];
      const el = $(id); if(el) el.value = look[key];
      showVal(id, key);
    }
    saveLook(); relayout();
  };
  // a saved layout option must take effect right after load (the first layout pass ran before KEYLOOK was read)
  setTimeout(() => { try { relayout(); } catch (err) {} }, 0);
  const hd = $("handsDim");
  if(hd){
    hd.value = window.HANDS_DIM;
    hd.oninput = () => { const v = parseFloat(hd.value); if(isFinite(v)){ window.HANDS_DIM = v; try { localStorage.setItem("bp_handsdim", String(v)); } catch (err) {} } };
  }
})();

(function wireCustomTexture(){
  const $ = id => document.getElementById(id);
  const num = (el, fallback) => { const v = parseFloat(el && el.value); return isFinite(v) ? v : fallback; };
  const clearTex = () => { customTex.canvas = null; customTex.pattern = null; };
  if($('customTexFile')) $('customTexFile').onchange = ev => {
    const file = ev.target.files && ev.target.files[0];
    if(!file) return;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const m = Math.min(1, 512 / Math.max(img.naturalWidth, img.naturalHeight));   // 512 px: still cheap, but sharp when the Size slider enlarges it
      const cv = document.createElement('canvas');
      cv.width = Math.max(1, Math.round(img.naturalWidth * m));
      cv.height = Math.max(1, Math.round(img.naturalHeight * m));
      cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
      URL.revokeObjectURL(url);
      customTex.canvas = cv;
      customTex.pattern = null;
      noteTextureStyle = "custom";               // picking a file switches the texture on
      if($('noteTextureStyle')) $('noteTextureStyle').value = "custom";
    };
    img.onerror = () => URL.revokeObjectURL(url);
    img.src = url;
  };
  if($('customTexMode')) $('customTexMode').onchange = ev => { customTex.mode = ev.target.value === "tile" ? "tile" : "stretch"; };
  const bind = (id, key, lo, hi) => { const el = $(id); if(el){ customTex[key] = num(el, customTex[key]); el.oninput = () => { customTex[key] = Math.min(hi, Math.max(lo, num(el, customTex[key]))); }; } };
  bind('customTexOpacity', 'opacity', 0.05, 1);
  bind('customTexPulse', 'pulse', 0, 1);
  bind('customTexSpeed', 'speed', 0.05, 2);
  bind('customTexWave', 'wave', 0, 1);
  bind('customTexTile', 'tile', 0.1, 6);
  // texture scrolling: speed in pictures/second, X and Y (negative = the other way); 0 / 0 = the texture stands still on the note
  try { const sv = JSON.parse(localStorage.getItem("bp_customtex_scroll") || "{}"); if(isFinite(sv.x)) customTex.scrollX = sv.x; if(isFinite(sv.y)) customTex.scrollY = sv.y; } catch(err){}
  const saveScroll = () => { try { localStorage.setItem("bp_customtex_scroll", JSON.stringify({ x: customTex.scrollX, y: customTex.scrollY })); } catch(err){} };
  const addScroll = (id, key, label) => {
    let el = $(id);
    if(!el){
      const anchor = $('customTexTile'); if(!anchor) return;
      const row = document.createElement('label'); row.style.cssText = "display:flex;align-items:center;gap:8px;justify-content:space-between;";
      const t = document.createElement('span'); t.textContent = label;
      el = document.createElement('input'); el.type = 'range'; el.id = id; el.min = -1.5; el.max = 1.5; el.step = 0.01; el.style.flex = '1';
      row.appendChild(t); row.appendChild(el);
      const at = anchor.closest('label') || anchor.parentNode; at.parentNode.insertBefore(row, at.nextSibling);
    }
    el.value = customTex[key];
    el.oninput = () => { customTex[key] = Math.min(3, Math.max(-3, num(el, customTex[key]))); saveScroll(); };
  };
  addScroll('customTexScrollY', 'scrollY', 'Texture scroll Y:');
  addScroll('customTexScrollX', 'scrollX', 'Texture scroll X:');
  if($('clearCustomTex')) $('clearCustomTex').onclick = () => {
    clearTex();
    if($('customTexFile')) $('customTexFile').value = "";
    if(noteTextureStyle === "custom"){ noteTextureStyle = "none"; if($('noteTextureStyle')) $('noteTextureStyle').value = "none"; }
  };
})();
document.getElementById('noteShapeStyle').onchange = e => {
  noteShapeStyle = e.target.value;
  scheduleSettingsSave();
};
document.getElementById('note3DEnabled').onchange = e => {
  note3DEnabled = !!e.target.checked;
  scheduleSettingsSave();
  if (!playing) drawWaterfall(0);
};
document.getElementById('noteGlowShadowEnabled').onchange = e => {
  noteGlowShadowEnabled = !!e.target.checked;
  scheduleSettingsSave();
  if (!playing) drawWaterfall(0);
};
document.getElementById('noteGlowShadowDepth').oninput = e => {
  noteGlowShadowDepth = clampNum(e.target.value, 0, 30, noteGlowShadowDepth);
  const disp = document.getElementById('noteGlowShadowDepthDisplay');
  if (disp) disp.textContent = noteGlowShadowDepth + 'px';
  scheduleSettingsSave();
  if (!playing) drawWaterfall(0);
};
document.getElementById('noteGlowShadowBlur').oninput = e => {
  noteGlowShadowBlur = clampNum(e.target.value, 0, 60, noteGlowShadowBlur);
  const disp = document.getElementById('noteGlowShadowBlurDisplay');
  if (disp) disp.textContent = noteGlowShadowBlur + 'px';
  scheduleSettingsSave();
  if (!playing) drawWaterfall(0);
};
document.getElementById('noteGlowShadowOpacity').oninput = e => {
  noteGlowShadowOpacity = clampNum(e.target.value, 0, 1, noteGlowShadowOpacity);
  const disp = document.getElementById('noteGlowShadowOpacityDisplay');
  if (disp) disp.textContent = noteGlowShadowOpacity.toFixed(2);
  scheduleSettingsSave();
  if (!playing) drawWaterfall(0);
};
const noteGlowShadowStyleEl = document.getElementById('noteGlowShadowStyle');
if (noteGlowShadowStyleEl) noteGlowShadowStyleEl.onchange = e => {
  noteGlowShadowStyle = e.target.value;
  scheduleSettingsSave();
  if (!playing) drawWaterfall(0);
};
const noteGlowShadowUseAccentEl = document.getElementById('noteGlowShadowUseAccent');
if (noteGlowShadowUseAccentEl) noteGlowShadowUseAccentEl.onchange = e => {
  noteGlowShadowUseAccent = !!e.target.checked;
  const row = document.getElementById('noteGlowShadowColorRow');
  if (row) row.style.display = noteGlowShadowUseAccent ? "none" : "";
  scheduleSettingsSave();
  if (!playing) drawWaterfall(0);
};
const noteGlowShadowColorEl = document.getElementById('noteGlowShadowColor');
if (noteGlowShadowColorEl) noteGlowShadowColorEl.oninput = e => {
  noteGlowShadowColor = e.target.value;
  scheduleSettingsSave();
  if (!playing) drawWaterfall(0);
};
const noteGlowShadowAutoAngleEl = document.getElementById('noteGlowShadowAutoAngle');
if (noteGlowShadowAutoAngleEl) noteGlowShadowAutoAngleEl.onchange = e => {
  noteGlowShadowAutoAngle = !!e.target.checked;
  const row = document.getElementById('noteGlowShadowAngleRow');
  if (row) row.style.display = noteGlowShadowAutoAngle ? "none" : "";
  scheduleSettingsSave();
  if (!playing) drawWaterfall(0);
};
const noteGlowShadowAngleEl = document.getElementById('noteGlowShadowAngle');
if (noteGlowShadowAngleEl) noteGlowShadowAngleEl.oninput = e => {
  noteGlowShadowAngle = clampNum(e.target.value, -60, 60, noteGlowShadowAngle);
  const disp = document.getElementById('noteGlowShadowAngleDisplay');
  if (disp) disp.textContent = Math.round(noteGlowShadowAngle) + '°';
  scheduleSettingsSave();
  if (!playing) drawWaterfall(0);
};
const sceneGlowStrengthEl = document.getElementById('sceneGlowStrength');
if (sceneGlowStrengthEl) sceneGlowStrengthEl.oninput = e => {
  sceneGlowStrength = clampNum(e.target.value, 0, 2, sceneGlowStrength);
  const disp = document.getElementById('sceneGlowStrengthDisplay');
  if (disp) disp.textContent = sceneGlowStrength.toFixed(1) + 'x';
  scheduleSettingsSave();
  if (!playing) drawWaterfall(0);
};
const vignetteEnabledEl = document.getElementById('vignetteEnabled');
if (vignetteEnabledEl) vignetteEnabledEl.onchange = e => {
  vignetteEnabled = !!e.target.checked;
  const row = document.getElementById('vignetteStrengthRow');
  if (row) row.style.display = vignetteEnabled ? "" : "none";
  scheduleSettingsSave();
  if (!playing) drawWaterfall(0);
};
const vignetteStrengthEl = document.getElementById('vignetteStrength');
if (vignetteStrengthEl) vignetteStrengthEl.oninput = e => {
  vignetteStrength = clampNum(e.target.value, 0, 1, vignetteStrength);
  const disp = document.getElementById('vignetteStrengthDisplay');
  if (disp) disp.textContent = vignetteStrength.toFixed(2);
  scheduleSettingsSave();
  if (!playing) drawWaterfall(0);
};
const bloomEnabledEl = document.getElementById('bloomEnabled');
if (bloomEnabledEl) bloomEnabledEl.onchange = e => {
  bloomEnabled = !!e.target.checked;
  const row = document.getElementById('bloomStrengthRow');
  if (row) row.style.display = bloomEnabled ? "" : "none";
  scheduleSettingsSave();
  if (!playing) drawWaterfall(0);
};
const bloomStrengthEl = document.getElementById('bloomStrength');
if (bloomStrengthEl) bloomStrengthEl.oninput = e => {
  bloomStrength = clampNum(e.target.value, 0, 1, bloomStrength);
  const disp = document.getElementById('bloomStrengthDisplay');
  if (disp) disp.textContent = bloomStrength.toFixed(2);
  scheduleSettingsSave();
  if (!playing) drawWaterfall(0);
};
document.getElementById('refractZoom').oninput = e => {
  refractZoom = clampNum(e.target.value, 1, 5, refractZoom);
  const disp = document.getElementById('refractZoomDisplay');
  if(disp) disp.textContent = refractZoom.toFixed(1) + "x";
  markPianoBaseDirty();
};
document.getElementById('refractStrength').oninput = e => {
  refractStrength = clampNum(e.target.value, 0, 0.15, refractStrength);
  const disp = document.getElementById('refractStrengthDisplay');
  if(disp) disp.textContent = refractStrength.toFixed(3);
  markPianoBaseDirty();
};
{ const fadeEl = document.getElementById('refractFadeRate');
  if (fadeEl) fadeEl.oninput = e => {
    refractFadeRate = clampNum(e.target.value, 3, 60, refractFadeRate);
    const disp = document.getElementById('refractFadeRateDisplay');
    if(disp) disp.textContent = String(Math.round(refractFadeRate));
    scheduleSettingsSave();
  }; }
document.getElementById('keyTextureStyle').onchange = e => { keyTextureStyle = e.target.value; markPianoBaseDirty(); if (view3DActive() && !playing) drawWaterfall(0); };
document.getElementById('pianoStyle').onchange = e => { pianoStyle = e.target.value; markPianoBaseDirty(); };
document.getElementById('keyGlowStyle').onchange = e => keyGlowStyle = e.target.value;
document.getElementById('saberEnabled').onchange = e => saberEnabled = !!e.target.checked;
document.getElementById('saberThickness').oninput = e => saberThickness = clampNum(e.target.value, 0.4, 2.5, saberThickness);
document.getElementById('saberGlow').oninput = e => saberGlow = clampNum(e.target.value, 0, 2, saberGlow);
document.getElementById('saberColor').oninput = e => saberColor = e.target.value;
document.getElementById('saberPianoGlow').oninput = e => saberPianoGlow = clampNum(e.target.value, 0, 2, saberPianoGlow);
document.getElementById('saberFlickerSpeed').oninput = e => { saberFlickerSpeed = clampNum(e.target.value, 0.1, 3, saberFlickerSpeed); scheduleSettingsSave(); };
document.getElementById('saberWaveAmount').oninput = e => { saberWaveAmount = clampNum(e.target.value, 0, 3, saberWaveAmount); scheduleSettingsSave(); };
document.getElementById('saberYOffset').oninput = e => { saberYOffset = clampNum(e.target.value, -60, 60, saberYOffset); scheduleSettingsSave(); };
document.getElementById('saberEmbersEnabled').onchange = e => { saberEmbersEnabled = !!e.target.checked; scheduleSettingsSave(); };
document.getElementById('saberEmbersAmount').oninput = e => { saberEmbersAmount = clampNum(e.target.value, 0, 3, saberEmbersAmount); scheduleSettingsSave(); };
document.getElementById('saberAdditiveBlend').onchange = e => { saberAdditiveBlend = !!e.target.checked; scheduleSettingsSave(); };
document.getElementById('noteRoundness').oninput = e => {
  waterfallRadius = parseInt(e.target.value);
  if (!playing) drawWaterfall(0);
};
document.getElementById('noteOutlineWidth').oninput = e => {
  noteOutlineWidth = clampNum(e.target.value, 0, 10, noteOutlineWidth);
  document.getElementById('noteOutlineDisplay').textContent = noteOutlineWidth + 'px';
  if (!playing) drawWaterfall(0);
};
document.getElementById('shadowDepth').oninput = e => shadowDepth = parseInt(e.target.value);
document.getElementById('saberStyle').onchange = e => saberStyle = e.target.value;
document.getElementById('rainbowMode').onchange = e => rainbowMode = !!e.target.checked;
document.getElementById('bounceParticles').onchange = e => bounceParticles = !!e.target.checked;
document.getElementById('ghostNotes').onchange = e => ghostNotes = !!e.target.checked;
document.getElementById('gravity').oninput = e => gravity = clampNum(e.target.value, -0.5, 0.5, gravity);
document.getElementById('particleDrag').oninput = e => particleDrag = clampNum(e.target.value, 0, 100, particleDrag);
document.getElementById('turbulence').oninput = e => turbulenceAmount = clampNum(e.target.value, 0, 100, turbulenceAmount);
document.getElementById('vectorFieldScale').oninput = e => vectorFieldScale = clampNum(e.target.value, 10, 300, vectorFieldScale);
document.getElementById('vectorFieldEvolutionSpeed').oninput = e => vectorFieldEvolutionSpeed = clampNum(e.target.value, 0, 300, vectorFieldEvolutionSpeed);
document.getElementById('particlePhysicsTimeFactor').oninput = e => particlePhysicsTimeFactor = clampNum(e.target.value, 10, 300, particlePhysicsTimeFactor);
document.getElementById('particlesUp').onchange = e => particlesUp = !!e.target.checked;
document.getElementById('keySpikeEnabled').onchange = e => keySpikeEnabled = !!e.target.checked;
document.getElementById('keySpikeStyle').onchange = e => {
  keySpikeStyle = e.target.value;
  updateKeySpikeStyleRows();
};
function updateKeySpikeStyleRows(){
  const isFire = keySpikeStyle === "fire";
  ['keySpikeFireHeightRow','keySpikeFireCoreSizeRow','keySpikeFireEmbersRow'].forEach(id => {
    const row = document.getElementById(id);
    if (row) row.style.display = isFire ? "" : "none";
  });
  ['keySpikeClassicRayLengthRow','keySpikeClassicCoreSizeRow','keySpikeClassicHaloSizeRow'].forEach(id => {
    const row = document.getElementById(id);
    if (row) row.style.display = isFire ? "none" : "";
  });
}
updateKeySpikeStyleRows();
document.getElementById('keySpikeScale').oninput = e => {
  keySpikeScale = clampNum(e.target.value, 0.4, 2, keySpikeScale);
  document.getElementById('keySpikeScaleDisplay').textContent = keySpikeScale.toFixed(2) + 'x';
};
document.getElementById('keySpikeSway').oninput = e => {
  keySpikeSway = clampNum(e.target.value, 0, 2, keySpikeSway);
  document.getElementById('keySpikeSwayDisplay').textContent = keySpikeSway.toFixed(2) + 'x';
};
document.getElementById('keySpikeIntensity').oninput = e => {
  keySpikeIntensity = clampNum(e.target.value, 0.2, 2, keySpikeIntensity);
  document.getElementById('keySpikeIntensityDisplay').textContent = keySpikeIntensity.toFixed(2) + 'x';
};
document.getElementById('keySpikeFadeDuration').oninput = e => {
  keySpikeFadeDuration = clampNum(e.target.value, 0.05, 1.5, keySpikeFadeDuration);
  document.getElementById('keySpikeFadeDurationDisplay').textContent = keySpikeFadeDuration.toFixed(2) + 's';
};
document.getElementById('keySpikeFlickerSpeed').oninput = e => {
  keySpikeFlickerSpeed = clampNum(e.target.value, 0.2, 3, keySpikeFlickerSpeed);
  document.getElementById('keySpikeFlickerSpeedDisplay').textContent = keySpikeFlickerSpeed.toFixed(2) + 'x';
};
document.getElementById('keySpikeGlow').oninput = e => {
  keySpikeGlow = clampNum(e.target.value, 0, 2.5, keySpikeGlow);
  document.getElementById('keySpikeGlowDisplay').textContent = keySpikeGlow.toFixed(2) + 'x';
};
document.getElementById('keySpikeColorMix').oninput = e => {
  keySpikeColorMix = clampNum(e.target.value, 0, 2, keySpikeColorMix);
  document.getElementById('keySpikeColorMixDisplay').textContent = keySpikeColorMix.toFixed(2) + 'x';
};
document.getElementById('keySpikeFireHeight').oninput = e => {
  keySpikeFireHeight = clampNum(e.target.value, 1, 3.5, keySpikeFireHeight);
  document.getElementById('keySpikeFireHeightDisplay').textContent = keySpikeFireHeight.toFixed(2) + 'x';
};
document.getElementById('keySpikeFireCoreSize').oninput = e => {
  keySpikeFireCoreSize = clampNum(e.target.value, 0.3, 0.9, keySpikeFireCoreSize);
  document.getElementById('keySpikeFireCoreSizeDisplay').textContent = keySpikeFireCoreSize.toFixed(2) + 'x';
};
document.getElementById('keySpikeFireEmbers').oninput = e => {
  keySpikeFireEmbers = Math.round(clampNum(e.target.value, 0, 8, keySpikeFireEmbers));
  document.getElementById('keySpikeFireEmbersDisplay').textContent = keySpikeFireEmbers;
};
document.getElementById('keySpikeClassicRayLength').oninput = e => {
  keySpikeClassicRayLength = clampNum(e.target.value, 0.5, 2, keySpikeClassicRayLength);
  document.getElementById('keySpikeClassicRayLengthDisplay').textContent = keySpikeClassicRayLength.toFixed(2) + 'x';
};
document.getElementById('keySpikeClassicCoreSize').oninput = e => {
  keySpikeClassicCoreSize = clampNum(e.target.value, 0.5, 2, keySpikeClassicCoreSize);
  document.getElementById('keySpikeClassicCoreSizeDisplay').textContent = keySpikeClassicCoreSize.toFixed(2) + 'x';
};
document.getElementById('keySpikeClassicHaloSize').oninput = e => {
  keySpikeClassicHaloSize = clampNum(e.target.value, 0.5, 2, keySpikeClassicHaloSize);
  document.getElementById('keySpikeClassicHaloSizeDisplay').textContent = keySpikeClassicHaloSize.toFixed(2) + 'x';
};
document.getElementById('windStrength').oninput = e => { windStrength = clampNum(e.target.value, 0, 2, windStrength); notifyManualPerfOverride(); };
document.getElementById('windAngle').oninput = e => windAngle = clampNum(e.target.value, 0, 360, windAngle);
document.getElementById('windGust').onchange = e => windGust = !!e.target.checked;
document.getElementById('magnetStrength').oninput = e => magnetStrength = clampNum(e.target.value, -2, 2, magnetStrength);
document.getElementById('magnetSource').onchange = e => magnetSource = e.target.value;
document.getElementById('wallBounce').onchange = e => wallBounceEnabled = !!e.target.checked;
document.getElementById('particleCollisions').onchange = e => { particleCollisionsEnabled = !!e.target.checked; notifyManualPerfOverride(); };
document.getElementById('pauseBtn').onclick = () => { paused = !paused; document.getElementById('pauseBtn').textContent = paused ? '▶️ Resume' : '⏸️ Pause'; };
document.getElementById('noteDelay').oninput = e => { noteDelay = clampNum(e.target.value, 0, 10, noteDelay); };
{
  const sel = document.getElementById('noteDirection');
  if (sel) {
    try { const v = localStorage.getItem('bp_noteDirection'); if (v === 'up' || v === 'down') sel.value = v; } catch (e) {}
    notesUp = sel.value === 'up';
    sel.onchange = () => {
      notesUp = sel.value === 'up';
      try { localStorage.setItem('bp_noteDirection', sel.value); } catch (e) {}
    };
  }
}
document.getElementById('markKeysNotes').onchange = e => { markKeysNotes = !!e.target.checked; markPianoBaseDirty(); };
document.getElementById('lagDisabler').onchange = e => { lagDisablerEnabled = e.target.checked; notifyManualPerfOverride(); };
document.getElementById('noteSpeed').oninput = e => { noteSpeed = clampNum(e.target.value, 0.3, 100, noteSpeed); };

const sheetMusicModeEl = document.getElementById('sheetMusicMode');
if (sheetMusicModeEl) {
  sheetMusicModeEl.onchange = e => {
    sheetMusicMode = !!e.target.checked;
    drawWaterfall(playing ? (performance.now()/1000 - startTime) : 0);
  };
}

const practiceModeEl = document.getElementById('practiceMode');
if (practiceModeEl) {
  practiceMode = !!practiceModeEl.checked;
  practiceModeEl.onchange = e => {
    practiceMode = !!e.target.checked;
    resetPracticeCursor(); // also resets stats/speed and refreshes the stats display
    const statusEl = document.getElementById('practiceStatus');
    if (statusEl && !practiceMode) statusEl.textContent = "";
  };
}

const practiceMistakeFlashEl = document.getElementById('practiceMistakeFlash');
if (practiceMistakeFlashEl) {
  practiceMistakeFlash = !!practiceMistakeFlashEl.checked;
  practiceMistakeFlashEl.onchange = e => { practiceMistakeFlash = !!e.target.checked; };
}

const practiceRewindEnabledEl = document.getElementById('practiceRewindEnabled');
const practiceRewindStepsRowEl = document.getElementById('practiceRewindStepsRow');
function updatePracticeRewindRowVisibility(){
  if (practiceRewindStepsRowEl) practiceRewindStepsRowEl.style.display = practiceRewindEnabled ? "" : "none";
}
if (practiceRewindEnabledEl) {
  practiceRewindEnabled = !!practiceRewindEnabledEl.checked;
  updatePracticeRewindRowVisibility();
  practiceRewindEnabledEl.onchange = e => {
    practiceRewindEnabled = !!e.target.checked;
    updatePracticeRewindRowVisibility();
  };
}
const practiceRewindStepsEl = document.getElementById('practiceRewindSteps');
if (practiceRewindStepsEl) {
  practiceRewindSteps = clampNum(practiceRewindStepsEl.value, 1, 8, practiceRewindSteps);
  practiceRewindStepsEl.oninput = e => {
    practiceRewindSteps = clampNum(e.target.value, 1, 8, practiceRewindSteps);
    const disp = document.getElementById('practiceRewindStepsDisplay');
    if (disp) disp.textContent = String(practiceRewindSteps);
  };
}

const practiceRampEnabledEl = document.getElementById('practiceRampEnabled');
const practiceRampRowEls = ['practiceStartSpeedRow', 'practiceRampStepRow', 'practiceMaxSpeedRow'].map(id => document.getElementById(id));
function updatePracticeRampRowsVisibility(){
  practiceRampRowEls.forEach(el => { if (el) el.style.display = practiceRampEnabled ? "" : "none"; });
}
if (practiceRampEnabledEl) {
  practiceRampEnabled = !!practiceRampEnabledEl.checked;
  updatePracticeRampRowsVisibility();
  practiceRampEnabledEl.onchange = e => {
    practiceRampEnabled = !!e.target.checked;
    updatePracticeRampRowsVisibility();
    practiceSpeed = practiceRampEnabled ? practiceStartSpeedPct / 100 : 1;
    updatePracticeStatsDisplay();
  };
}
const practiceStartSpeedEl = document.getElementById('practiceStartSpeed');
if (practiceStartSpeedEl) {
  practiceStartSpeedPct = clampNum(practiceStartSpeedEl.value, 30, 100, practiceStartSpeedPct);
  practiceStartSpeedEl.oninput = e => {
    practiceStartSpeedPct = clampNum(e.target.value, 30, 100, practiceStartSpeedPct);
    const disp = document.getElementById('practiceStartSpeedDisplay');
    if (disp) disp.textContent = practiceStartSpeedPct + '%';
  };
}
const practiceRampStepEl = document.getElementById('practiceRampStep');
if (practiceRampStepEl) {
  practiceRampStepPct = clampNum(practiceRampStepEl.value, 0.5, 10, practiceRampStepPct);
  practiceRampStepEl.oninput = e => {
    practiceRampStepPct = clampNum(e.target.value, 0.5, 10, practiceRampStepPct);
    const disp = document.getElementById('practiceRampStepDisplay');
    if (disp) disp.textContent = practiceRampStepPct + '%';
  };
}
const practiceMaxSpeedEl = document.getElementById('practiceMaxSpeed');
if (practiceMaxSpeedEl) {
  practiceMaxSpeedPct = clampNum(practiceMaxSpeedEl.value, 50, 150, practiceMaxSpeedPct);
  practiceMaxSpeedEl.oninput = e => {
    practiceMaxSpeedPct = clampNum(e.target.value, 50, 150, practiceMaxSpeedPct);
    const disp = document.getElementById('practiceMaxSpeedDisplay');
    if (disp) disp.textContent = practiceMaxSpeedPct + '%';
  };
}

// ---- Section loop UI ----
function practiceFormatMMSS(seconds){
  if (!isFinite(seconds) || seconds < 0) seconds = 0;
  seconds = Math.round(seconds);
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m + ':' + String(s).padStart(2, '0');
}
const practiceLoopEnabledEl = document.getElementById('practiceLoopEnabled');
const practiceLoopRangeEls = ['practiceLoopStartRow', 'practiceLoopEndRow', 'practiceLoopSetRow'].map(id => document.getElementById(id));
function updatePracticeLoopRowsVisibility(){
  practiceLoopRangeEls.forEach(el => { if (el) el.style.display = practiceLoopEnabled ? "" : "none"; });
}
if (practiceLoopEnabledEl) {
  practiceLoopEnabled = !!practiceLoopEnabledEl.checked;
  updatePracticeLoopRowsVisibility();
  practiceLoopEnabledEl.onchange = e => {
    practiceLoopEnabled = !!e.target.checked;
    updatePracticeLoopRowsVisibility();
  };
}
const practiceLoopStartEl = document.getElementById('practiceLoopStart');
const practiceLoopEndEl = document.getElementById('practiceLoopEnd');
if (practiceLoopStartEl) {
  practiceLoopStartEl.oninput = e => {
    practiceLoopStart = clampNum(e.target.value, 0, midiDuration || 1, practiceLoopStart);
    if (practiceLoopStart > practiceLoopEnd) practiceLoopEnd = practiceLoopStart;
    if (practiceLoopEndEl) practiceLoopEndEl.value = practiceLoopEnd;
    const disp = document.getElementById('practiceLoopStartDisplay');
    if (disp) disp.textContent = practiceFormatMMSS(practiceLoopStart);
    const dispEnd = document.getElementById('practiceLoopEndDisplay');
    if (dispEnd) dispEnd.textContent = practiceFormatMMSS(practiceLoopEnd);
  };
}
if (practiceLoopEndEl) {
  practiceLoopEndEl.oninput = e => {
    practiceLoopEnd = clampNum(e.target.value, 0, midiDuration || 1, practiceLoopEnd);
    if (practiceLoopEnd < practiceLoopStart) practiceLoopStart = practiceLoopEnd;
    if (practiceLoopStartEl) practiceLoopStartEl.value = practiceLoopStart;
    const disp = document.getElementById('practiceLoopEndDisplay');
    if (disp) disp.textContent = practiceFormatMMSS(practiceLoopEnd);
    const dispStart = document.getElementById('practiceLoopStartDisplay');
    if (dispStart) dispStart.textContent = practiceFormatMMSS(practiceLoopStart);
  };
}
const practiceLoopSetStartBtn = document.getElementById('practiceLoopSetStart');
if (practiceLoopSetStartBtn) {
  practiceLoopSetStartBtn.onclick = () => {
    const t = playing ? (performance.now() / 1000 - startTime) : 0;
    practiceLoopStart = clampNum(t, 0, midiDuration || 1, practiceLoopStart);
    if (practiceLoopStart > practiceLoopEnd) practiceLoopEnd = practiceLoopStart;
    if (practiceLoopStartEl) practiceLoopStartEl.value = practiceLoopStart;
    if (practiceLoopEndEl) practiceLoopEndEl.value = practiceLoopEnd;
    const disp = document.getElementById('practiceLoopStartDisplay');
    if (disp) disp.textContent = practiceFormatMMSS(practiceLoopStart);
    const dispEnd = document.getElementById('practiceLoopEndDisplay');
    if (dispEnd) dispEnd.textContent = practiceFormatMMSS(practiceLoopEnd);
  };
}
const practiceLoopSetEndBtn = document.getElementById('practiceLoopSetEnd');
if (practiceLoopSetEndBtn) {
  practiceLoopSetEndBtn.onclick = () => {
    const t = playing ? (performance.now() / 1000 - startTime) : 0;
    practiceLoopEnd = clampNum(t, 0, midiDuration || 1, practiceLoopEnd);
    if (practiceLoopEnd < practiceLoopStart) practiceLoopStart = practiceLoopEnd;
    if (practiceLoopStartEl) practiceLoopStartEl.value = practiceLoopStart;
    if (practiceLoopEndEl) practiceLoopEndEl.value = practiceLoopEnd;
    const disp = document.getElementById('practiceLoopEndDisplay');
    if (disp) disp.textContent = practiceFormatMMSS(practiceLoopEnd);
    const dispStart = document.getElementById('practiceLoopStartDisplay');
    if (dispStart) dispStart.textContent = practiceFormatMMSS(practiceLoopStart);
  };
}

const practiceResetStatsBtn = document.getElementById('practiceResetStats');
if (practiceResetStatsBtn) {
  practiceResetStatsBtn.onclick = () => {
    practiceStats = { correct: 0, mistakes: 0 };
    updatePracticeStatsDisplay();
  };
}

// ---- Optional backing-track audio (native <audio> element) ----
let audioLoaded = false;
let audioOffset = 0;
const audioElement = new Audio();
audioElement.preload = "auto";

const audioFileEl = document.getElementById('audioFile');
if (audioFileEl) {
  audioFileEl.onchange = e => {
    const file = e.target.files && e.target.files[0];
    if (!file) { audioLoaded = false; return; }
    if (audioElement.src) URL.revokeObjectURL(audioElement.src);
    audioElement.src = URL.createObjectURL(file);
    audioLoaded = true;
  };
}

const audioOffsetEl = document.getElementById('audioOffset');
if (audioOffsetEl) {
  audioOffset = parseFloat(audioOffsetEl.value) || 0;
  audioOffsetEl.oninput = e => { audioOffset = parseFloat(e.target.value) || 0; };
}

let sharedAudioCtx = null;

// One shared AudioContext; a second independently-created context could stay suspended even after user interaction.
function ensureSharedAudioCtx() {
  if (sharedAudioCtx) return sharedAudioCtx;
  sharedAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
  warmUpAudioCtx(sharedAudioCtx);
  return sharedAudioCtx;
}

// A fresh/resumed AudioContext can drop its first sound before output actually starts. Play one silent buffer immediately to force it awake.
function warmUpAudioCtx(ctx) {
  try {
    const buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    src.start(0);
  } catch (e) {}
}

function unlockAudioContext() {
  if (sharedAudioCtx && sharedAudioCtx.state === 'suspended') {
    sharedAudioCtx.resume();
  }
}

let noteTriggerCursor = 0;
let pedalTriggerCursor = 0;

function resetNotePlaybackFlags() {
  for (const n of notes) n._played = false;
  noteTriggerCursor = 0;
  pedalTriggerCursor = 0;
  stopAllSoundFontNotes();
}

// Drives on-screen pedals from the MIDI file's CC64/66/67 data, offset by noteDelay to match the notes.
function updatePedalsFromMidi(curT) {
  if (!autoPedalFromMidi) return;
  while (pedalTriggerCursor < pedalEvents.length) {
    const ev = pedalEvents[pedalTriggerCursor];
    if (curT < ev.t + noteDelay) break;
    if (ev.type === "sustain") setSustainPedal(ev.on);
    else if (ev.type === "sostenuto") setSostenutoPedal(ev.on);
    else if (ev.type === "soft") setSoftPedal(ev.on);
    pedalTriggerCursor++;
  }
}

// ---- SoundFont persistence (IndexedDB) — SF2/SF3/DLS files run tens of MB, past localStorage's limit. ----
const SF_DB_NAME = "betterPianoSoundFontDB";
const SF_DB_STORE = "soundfonts";
const SF_DB_KEY = "current";

function openSfDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(SF_DB_NAME, 1);
    req.onupgradeneeded = () => { req.result.createObjectStore(SF_DB_STORE); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveSoundFontToDb(name, arrayBuffer) {
  try {
    const db = await openSfDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(SF_DB_STORE, "readwrite");
      tx.objectStore(SF_DB_STORE).put({ name, data: arrayBuffer }, SF_DB_KEY);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch (err) {
    console.warn("Could not save SoundFont for next time:", err);
  }
}

async function loadSavedSoundFontFromDb() {
  try {
    const db = await openSfDb();
    const record = await new Promise((resolve, reject) => {
      const tx = db.transaction(SF_DB_STORE, "readonly");
      const req = tx.objectStore(SF_DB_STORE).get(SF_DB_KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return record;
  } catch (err) {
    console.warn("Could not read saved SoundFont:", err);
    return null;
  }
}

async function clearSavedSoundFontFromDb() {
  try {
    const db = await openSfDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(SF_DB_STORE, "readwrite");
      tx.objectStore(SF_DB_STORE).delete(SF_DB_KEY);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch (err) {  }
}

// ---- Optional SoundFont2/SF3/DLS instrument via spessasynth_lib ----
// Dynamically imported so the ~1.2MB engine only loads if enabled. Runs via AudioWorklet on the shared AudioContext.
let useSoundFont = false;
let soundFontVolume = 0.85;
const sfEngine = {
  synth: null,
  volumeGain: null,
  workletReady: false,
  ready: false,
  loading: false,
  activeNotes: [] // { midi, offTime } — for scheduling noteOff at the right time
};

function updateSoundFontStatus(text) {
  const el = document.getElementById('soundFontStatus');
  if (el) el.textContent = text;
}

// Try the local ./lib/ copy first; fall back to jsDelivr CDN if missing.
const SPESSA_CDN_VERSION = '4.3.12';
const SPESSA_LIB_LOCAL = './lib/spessasynth_lib.js';
const SPESSA_LIB_CDN = `https://cdn.jsdelivr.net/npm/spessasynth_lib@${SPESSA_CDN_VERSION}/dist/index.js`;
const SPESSA_PROCESSOR_LOCAL = './lib/spessasynth_processor.min.js';
const SPESSA_PROCESSOR_CDN = `https://cdn.jsdelivr.net/npm/spessasynth_lib@${SPESSA_CDN_VERSION}/dist/spessasynth_processor.min.js`;

let spessaLibModulePromise = null;
let spessaUsingCdn = false;
function loadSpessaSynthLib() {
  if (!spessaLibModulePromise) {
    spessaLibModulePromise = import(/* webpackIgnore: true */ SPESSA_LIB_LOCAL).catch((err) => {
      console.warn('Local spessasynth_lib not found, falling back to CDN:', err);
      spessaUsingCdn = true;
      return import(/* webpackIgnore: true */ SPESSA_LIB_CDN);
    });
  }
  return spessaLibModulePromise;
}

async function addSpessaWorkletModule(ctx) {
  if (!spessaUsingCdn) {
    try {
      await ctx.audioWorklet.addModule(SPESSA_PROCESSOR_LOCAL);
      return;
    } catch (err) {
      console.warn('Local spessasynth_processor not found, falling back to CDN:', err);
      spessaUsingCdn = true;
    }
  }
  await ctx.audioWorklet.addModule(SPESSA_PROCESSOR_CDN);
}

// Reuses spessasynth_lib's "spessasynth_core" import-map specifier for BasicMIDI.
let spessaCoreModulePromise = null;
function loadSpessaCoreLib() {
  if (!spessaCoreModulePromise) {
    spessaCoreModulePromise = import(/* webpackIgnore: true */ "spessasynth_core");
  }
  return spessaCoreModulePromise;
}

// arrayBuffer gets detached by the worklet transfer, so a copy is split off for sfEngine.rawBuffer and another for IndexedDB.
async function loadSoundFontBuffer(name, arrayBuffer, { persist = true } = {}) {
  if (sfEngine.loading) return;
  sfEngine.loading = true;
  sfEngine.ready = false;
  updateSoundFontStatus('Loading SpessaSynth engine…');
  const keepBuffer = arrayBuffer.slice(0);
  try {
    const mod = await loadSpessaSynthLib();
    ensureSharedAudioCtx();
    const ctx = sharedAudioCtx;
    if (!sfEngine.workletReady) {
      await addSpessaWorkletModule(ctx);
      sfEngine.workletReady = true;
    }
    if (sfEngine.synth) {
      try { sfEngine.synth.destroy(); } catch (e) {}
      sfEngine.synth = null;
    }
    const synth = new mod.WorkletSynthesizer(ctx);
    if (!sfEngine.volumeGain) {
      sfEngine.volumeGain = ctx.createGain();
      sfEngine.volumeGain.gain.value = soundFontVolume;
      sfEngine.volumeGain.connect(ctx.destination);
    }
    synth.connect(sfEngine.volumeGain);

    updateSoundFontStatus(`Loading "${name}"…`);
    await synth.soundBankManager.addSoundBank(arrayBuffer, 'main');
    await synth.isReady;
    synth.programChange(0, 0); // acoustic grand piano by default

    sfEngine.synth = synth;
    sfEngine.activeNotes = [];
    sfEngine.ready = true;
    sfEngine.rawBuffer = keepBuffer;
    sfEngine.fileName = name;
    updateSoundFontStatus(`SoundFont loaded: ${name} ✓ (saved — it'll load automatically next time)`);
    updateSoundFontFileLabel();

    if (persist) {
      saveSoundFontToDb(name, keepBuffer.slice(0)).catch(() => {});
    }
  } catch (err) {
    console.error("Could not load SoundFont:", err);
    sfEngine.ready = false;
    updateSoundFontStatus('⚠️ Could not load that SoundFont file (' + (err && err.message ? err.message : err) + ').');
  } finally {
    sfEngine.loading = false;
  }
}

function updateSoundFontFileLabel() {
  const el = document.getElementById('soundFontSavedLabel');
  if (!el) return;
  el.textContent = sfEngine.fileName ? `Saved: ${sfEngine.fileName}` : '';
}

async function restoreSavedSoundFont() {
  const record = await loadSavedSoundFontFromDb();
  if (!record || !record.data) return;
  useSoundFont = true;
  if (useSoundFontEl) useSoundFontEl.checked = true;
  await loadSoundFontBuffer(record.name, record.data, { persist: false });
}

function triggerSoundFontNoteOn(midi, velocity, offTime) {
  if (!useSoundFont || !sfEngine.ready || !sfEngine.synth) return;
  const vel = Math.max(1, Math.min(127, Math.round(velocity * 127)));
  sfEngine.synth.noteOn(0, midi, vel);
  sfEngine.activeNotes.push({ midi, offTime });
}

// Called every frame: fires noteOff for any soundfont note whose duration
// has elapsed. Kept separate from the sample-trigger cursor below since it
// needs to look at notes that are currently SOUNDING, not upcoming ones.
function flushSoundFontNoteOffs(curT) {
  if (!sfEngine.synth || sfEngine.activeNotes.length === 0) return;
  for (let i = sfEngine.activeNotes.length - 1; i >= 0; i--) {
    const n = sfEngine.activeNotes[i];
    if (curT >= n.offTime) {
      sfEngine.synth.noteOff(0, n.midi);
      sfEngine.activeNotes.splice(i, 1);
    }
  }
}

function stopAllSoundFontNotes() {
  if (sfEngine.synth) {
    try { sfEngine.synth.stopAll(true); } catch (e) {}
  }
  sfEngine.activeNotes = [];
}

// ---- Wire up SoundFont UI (checkbox / file picker / volume) to the engine above. ----
const useSoundFontEl = document.getElementById('useSoundFont');
if (useSoundFontEl) {
  useSoundFont = useSoundFontEl.checked;
  useSoundFontEl.onchange = e => {
    useSoundFont = e.target.checked;
    unlockAudioContext();
    if (!useSoundFont) stopAllSoundFontNotes();
    if (useSoundFont && !sfEngine.ready && !sfEngine.loading) {
      updateSoundFontStatus('Pick a SoundFont file (.sf2/.sf3/.dls) to load.');
    }
  };
}

// iOS/iPadOS doesn't recognize .sf2/.sf3/.dls, and its accept filter can hide matching files.
// Drop the filter on iOS and validate the extension after picking instead.
function isIOSDevice() {
  const ua = navigator.userAgent || "";
  const isIPhoneOrIPad = /iPad|iPhone|iPod/.test(ua);
  // iPadOS 13+ reports as "Macintosh" but exposes multi-touch, unlike a real Mac.
  const isIPadOS13Plus = navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
  return isIPhoneOrIPad || isIPadOS13Plus;
}

const soundFontFileEl = document.getElementById('soundFontFile');
if (soundFontFileEl) {
  if (isIOSDevice()) soundFontFileEl.removeAttribute('accept');

  soundFontFileEl.onchange = async e => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    if (!['sf2', 'sf3', 'dls'].includes(ext)) {
      updateSoundFontStatus('⚠️ "' + file.name + '" doesn\'t look like a SoundFont (.sf2/.sf3/.dls). Pick a file with one of those extensions.');
      e.target.value = '';
      return;
    }
    unlockAudioContext();
    const buf = await file.arrayBuffer();
    loadSoundFontBuffer(file.name, buf);
  };
}

const soundFontVolumeEl = document.getElementById('soundFontVolume');
if (soundFontVolumeEl) {
  soundFontVolume = parseFloat(soundFontVolumeEl.value) || 0.85;
  soundFontVolumeEl.oninput = e => {
    soundFontVolume = parseFloat(e.target.value) || 0;
    if (sfEngine.volumeGain) sfEngine.volumeGain.gain.value = soundFontVolume;
  };
}

const clearSoundFontEl = document.getElementById('clearSoundFontBtn');
if (clearSoundFontEl) {
  clearSoundFontEl.onclick = async () => {
    await clearSavedSoundFontFromDb();
    sfEngine.rawBuffer = null;
    sfEngine.fileName = null;
    sfEngine.ready = false;
    if (sfEngine.synth) { try { sfEngine.synth.destroy(); } catch (e) {} sfEngine.synth = null; }
    useSoundFont = false;
    if (useSoundFontEl) useSoundFontEl.checked = false;
    updateSoundFontFileLabel();
    updateSoundFontStatus('Saved SoundFont removed. Pick a file (.sf2/.sf3/.dls) to load a new one.');
  };
}

// Restore whatever SoundFont was saved last time, so it's there automatically
// without having to re-upload it every visit.
restoreSavedSoundFont();

// Runs every frame regardless of view. `notes` is sorted by t0, so we resume scanning from the last position instead of rescanning everything (needed for perf on large files).
function triggerNotesForTime(curT) {
  flushSoundFontNoteOffs(curT);
  if (!useSoundFont) return;
  while (noteTriggerCursor < notes.length) {
    const n = notes[noteTriggerCursor];
    const noteStart = n.t0 + noteDelay;
    if (curT < noteStart) break; // this note (and every later one) hasn't arrived yet
    const noteEnd = noteStart + n.dur;
    if (!n._played) {
      n._played = true;
      if (curT <= noteEnd) {
        triggerSoundFontNoteOn(n.midi, n.velocity, noteEnd);
      }
      // else: playhead skipped past this note (e.g. a dropped frame) —
      // it's already marked played so it won't fire late.
    }
    noteTriggerCursor++;
  }
}

const unlockOnFirstGesture = () => {
  // Create the AudioContext synchronously inside this gesture — the only reliable trigger under autoplay policies.
  const ctx = ensureSharedAudioCtx();
  if (ctx.state === 'suspended') ctx.resume();
  document.removeEventListener('click', unlockOnFirstGesture);
  document.removeEventListener('keydown', unlockOnFirstGesture);
};
document.addEventListener('click', unlockOnFirstGesture, { once: true });
document.addEventListener('keydown', unlockOnFirstGesture, { once: true });

function renderColorPickers(tracks){
  const colorsDiv = document.getElementById('colors');
  colorsDiv.innerHTML = '<div class="panel-title" style="margin-bottom:8px;">🎨 Track Colors</div>';
  trackColors.length = tracks;
  trackGradientEnabled.length = tracks;
  trackGradientColor2.length = tracks;
  for(let i=0;i<tracks;i++){
    trackColors[i] = trackColors[i] || defaultTrackColors[i%defaultTrackColors.length];
    trackGradientEnabled[i] = !!trackGradientEnabled[i];
    trackGradientColor2[i] = trackGradientColor2[i] || "#ffffff";

    const label = document.createElement('label');
    label.className = "label";
    label.innerHTML = `Track ${i+1}: `;

    const input = document.createElement('input');
    input.type = "color";
    input.value = trackColors[i];
    input.dataset.track = i;
    input.style.width = "40px";
    input.oninput = function() {
      trackColors[parseInt(this.dataset.track)] = this.value;
    };
    label.appendChild(input);

    // Second color, only shown/used once "Gradient" is checked for this track.
    const color2Input = document.createElement('input');
    color2Input.type = "color";
    color2Input.value = trackGradientColor2[i];
    color2Input.dataset.track = i;
    color2Input.style.width = "40px";
    color2Input.style.marginLeft = "4px";
    color2Input.style.display = trackGradientEnabled[i] ? "inline-block" : "none";
    color2Input.title = "Second gradient color";
    color2Input.oninput = function() {
      trackGradientColor2[parseInt(this.dataset.track)] = this.value;
    };

    const gradCheckbox = document.createElement('input');
    gradCheckbox.type = "checkbox";
    gradCheckbox.checked = trackGradientEnabled[i];
    gradCheckbox.dataset.track = i;
    gradCheckbox.style.marginLeft = "8px";
    gradCheckbox.title = "Gradient (blend two colors)";
    gradCheckbox.onchange = function() {
      const idx = parseInt(this.dataset.track);
      trackGradientEnabled[idx] = this.checked;
      color2Input.style.display = this.checked ? "inline-block" : "none";
    };

    const gradLabel = document.createElement('span');
    gradLabel.textContent = "Gradient";
    gradLabel.style.fontSize = "11px";
    gradLabel.style.marginLeft = "3px";
    gradLabel.style.color = "var(--text-dim)";

    label.appendChild(gradCheckbox);
    label.appendChild(gradLabel);
    label.appendChild(color2Input);
    colorsDiv.appendChild(label);
  }
}
function loadMidiFile(arrayBuffer){
  rawMidiBuffer = arrayBuffer.slice(0);
  const midi = new Midi(arrayBuffer);
  notes = [];
  midiDuration = midi.duration;
  trackCount = midi.tracks.length;
  renderColorPickers(trackCount);

  const startMidi = firstMidi + keyOffset;
  const endMidi = startMidi + visibleKeysCount - 1;

  pedalEvents = [];
  midi.tracks.forEach((track, trackIdx) => {
    track.notes.forEach(n => {
      if(n.midi<startMidi || n.midi>endMidi || n.midi>lastMidi) return;
      notes.push({midi: n.midi, t0: n.time, dur: Math.max(MIN_NOTE_DUR, n.duration),
        velocity: Math.max(0.18, n.velocity), track: trackIdx, _played: false});
    });
    // Pull the 3 pedal controllers straight from the file, if present.
    // Value is 0-1; treat >=0.5 as "down", same as most DAWs/players do
    // for a binary on/off reading of a (potentially continuous) pedal CC.
    [["sustain","sustain"],["sostenuto","sostenuto"],["softPedal","soft"]].forEach(([ccName, type]) => {
      const cc = track.controlChanges[ccName];
      if (!cc) return;
      cc.forEach(ev => pedalEvents.push({ t: ev.time, type, on: ev.value >= 0.5 }));
    });
  });
  pedalEvents.sort((a,b)=>a.t-b.t);
  notes.sort((a,b)=>a.t0-b.t0);
  handTracks = Array.from(new Set(notes.map(n => n.track))).sort((a,b)=>a-b);
  midiLoaded = true;
  resetPracticeCursor();
  practiceLoopStart = 0;
  practiceLoopEnd = midiDuration;
  const loopStartEl = document.getElementById('practiceLoopStart');
  const loopEndEl = document.getElementById('practiceLoopEnd');
  if (loopStartEl) { loopStartEl.max = midiDuration || 1; loopStartEl.value = 0; }
  if (loopEndEl) { loopEndEl.max = midiDuration || 1; loopEndEl.value = midiDuration; }
  const loopStartDisp = document.getElementById('practiceLoopStartDisplay');
  const loopEndDisp = document.getElementById('practiceLoopEndDisplay');
  if (loopStartDisp) loopStartDisp.textContent = "0:00";
  if (loopEndDisp && typeof practiceFormatMMSS === 'function') loopEndDisp.textContent = practiceFormatMMSS(midiDuration);
  if(autoplay) playWaterfall();
}
document.getElementById('midiFile').addEventListener("change",function(e){
  const file = e.target.files[0];
  if(!file) return;
  const name = file.name || "better_piano_render";
  const dot = name.lastIndexOf('.');
  midiBaseName = dot > 0 ? name.substring(0, dot) : name;
  const reader = new FileReader();
  reader.onload = (ev)=>{ loadMidiFile(ev.target.result); };
  reader.readAsArrayBuffer(file);
});

// Support opening a MIDI file straight from a link, e.g. from the library
// page: index.html?midi=/api/library/download/<id>&name=<title>
(function loadMidiFromUrlParam(){
  const params = new URLSearchParams(location.search);
  const midiUrl = params.get('midi');
  if (!midiUrl) return;
  const displayName = params.get('name');
  if (displayName) midiBaseName = displayName;
  const statusEl = document.getElementById('status');
  if (statusEl) statusEl.textContent = 'Loading track from library…';
  fetch(midiUrl)
    .then(res => {
      if (!res.ok) throw new Error('fetch failed: ' + res.status);
      return res.arrayBuffer();
    })
    .then(buf => {
      loadMidiFile(buf);
      if (statusEl) statusEl.textContent = 'Loaded track from library.';
    })
    .catch(err => {
      console.warn('Failed to load MIDI from link:', err);
      if (statusEl) statusEl.textContent = 'Failed to load track from library.';
    });
})();

// shadeColor() is a pure function (same color+percent always produces the
// same result) called several times per visible note/particle every single
// frame — for the same handful of track colors and a small set of fixed
// percent offsets (glow brightness, gradients, outlines, etc). Re-parsing
// the hex string and rebuilding it with parseInt/toString(16) that often is
// wasted work, so results are cached. Capped and cleared on overflow so
// modes that generate ever-changing colors (Rainbow) can't grow this
// unbounded — falls back to the exact same computation either way, so
// output is identical, just faster on repeat lookups.
const _shadeColorCache = new Map();
const SHADE_COLOR_CACHE_LIMIT = 4000;
// Any colour the app produces -> [r,g,b]. rainbowColor() returns "hsl(h,s%,l%)", which the old hex-only
// slice()/parseInt() code turned into NaN -> a black/garbage colour (rainbow notes, keys and glows came out wrong).
function _rgbOf(color) {
  if (color.charCodeAt(0) === 35) {                       // "#"
    if (color.length === 4) {
      return [parseInt(color[1] + color[1], 16), parseInt(color[2] + color[2], 16), parseInt(color[3] + color[3], 16)];
    }
    return [parseInt(color.slice(1,3),16), parseInt(color.slice(3,5),16), parseInt(color.slice(5,7),16)];
  }
  const m = /^hsla?\(\s*([-\d.]+)[ ,]+([\d.]+)%[ ,]+([\d.]+)%/i.exec(color);
  if (m) {
    const h = (((+m[1]) % 360) + 360) % 360, sat = +m[2] / 100, l = +m[3] / 100;
    const a = sat * Math.min(l, 1 - l);
    const f = n => { const k = (n + h / 30) % 12; return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))); };
    return [f(0), f(8), f(4)];
  }
  const rgb = /^rgba?\(\s*(\d+)[ ,]+(\d+)[ ,]+(\d+)/i.exec(color);
  if (rgb) return [+rgb[1], +rgb[2], +rgb[3]];
  return [128, 128, 128];
}
function shadeColor(color, percent) {
  const cacheable = color.charCodeAt(0) === 35;           // hsl() rainbow colours change every frame: caching only churns
  const key = cacheable ? color + '|' + percent : null;
  if (cacheable) {
    const cached = _shadeColorCache.get(key);
    if (cached !== undefined) return cached;
  }

  const rgb = _rgbOf(color);
  const R = Math.min(255,Math.max(0,rgb[0] + percent)) | 0;
  const G = Math.min(255,Math.max(0,rgb[1] + percent)) | 0;
  const B = Math.min(255,Math.max(0,rgb[2] + percent)) | 0;
  const result = '#' + ((1<<24)|(R<<16)|(G<<8)|B).toString(16).slice(1);

  if (cacheable) {
    if (_shadeColorCache.size >= SHADE_COLOR_CACHE_LIMIT) _shadeColorCache.clear();
    _shadeColorCache.set(key, result);
  }
  return result;
}
// Turns a "#rrggbb" hex color into an "rgba(r,g,b,a)" string — used for the
// saber's glow gradients where a soft, fading alpha is needed (plain hex
// strings can't carry alpha on their own).
function hexToRgba(color, alpha) {
  const [R, G, B] = _rgbOf(color);
  return `rgba(${R},${G},${B},${alpha})`;
}
// Blends two hex colors together — t=0 is pure colorA, t=1 is pure colorB.
// Used to give particles a "gradient" look as they age, matching the same
// two colors chosen for a track in the Track Colors panel.
function lerpColor(colorA, colorB, t) {
  const [Ra, Ga, Ba] = _rgbOf(colorA), [Rb, Gb, Bb] = _rgbOf(colorB);
  const R = Math.round(Ra + (Rb-Ra)*t);
  const G = Math.round(Ga + (Gb-Ga)*t);
  const B = Math.round(Ba + (Bb-Ba)*t);
  return '#' + ((1<<24)|(R<<16)|(G<<8)|B).toString(16).slice(1);
}
// A particle spawned from a track with "Gradient" enabled carries a
// p.color2 alongside its usual p.color — this blends between them as the
// particle ages, from p.color at birth to p.color2 near the end of its life.
function getParticleBaseColor(p){
  if(!p.color2) return p.color;
  const progress = p.lifeMax > 0 ? 1 - (p.life / p.lifeMax) : 0;
  return lerpColor(p.color, p.color2, Math.max(0, Math.min(1, progress)));
}
// Same color as an rgba()/hsla() string, for gradients that fade to transparent.
function colorWithAlpha(color, alpha) {
  if (color.startsWith('#')) {
    const [r, g, b] = _rgbOf(color);
    return `rgba(${r},${g},${b},${alpha})`;
  }
  if (color.startsWith('hsl(')) {
    return color.replace('hsl(', 'hsla(').replace(')', `,${alpha})`);
  }
  return color;
}
// Note-fill gradients per style, blended from the track color. "rainbow" cycles hue with time + pitch.
// Two-color gradient for tracks with "Gradient" enabled (falling notes + key glow).
// `top`/`bottom` define the coordinate space the gradient ramps across —
// callers pass the whole falling-note play field (0 -> pianoY) so a note's
// color reflects how far down the screen it currently is, not its own
// height; the ramp is never painted on its own, only ever used as a note's
// fillStyle, so the background itself stays flat.
function buildTwoColorGradient(ctxRef, x, colorA, colorB, top, bottom){
  let grad = ctxRef.createLinearGradient(x, top, x, bottom);
  grad.addColorStop(0, colorA);
  grad.addColorStop(1, colorB);
  return grad;
}
// Overrides the color a pressed key glows with, independent of the falling
// note's track color. "track" (default) keeps the original per-track color.
function getKeyGlowColor(style, trackColor, curT, midi){
  switch(style){
    case "gold": return "#ffd75e";
    case "ice": return "#67e8f9";
    case "fire": return "#ff6a1a";
    case "toxic": return "#7dff2e";
    case "rainbow": return rainbowColor(curT * 40 + (midi||0) * 10);
    case "track":
    default: return trackColor;
  }
}
// Colour of the key at the moment a file note of the given track is sounding: the same colour the falling
// note has when it reaches the keyboard (track colour, shaded for black keys / night mode, or rainbow).
function noteBaseKeyColor(n, isBlackKey, curT){
  const tr = trackColors[n.track % trackColors.length] || defaultTrackColors[n.track % defaultTrackColors.length];
  let c = isBlackKey ? shadeColor(tr, nightMode ? -42 : -22) : (nightMode ? shadeColor(tr, 15) : tr);
  if (rainbowMode) c = rainbowColor(n.midi * 12 + curT * 20 + n.track * 48);
  return c;
}
function noteKeyGradient2(n){
  return (trackGradientEnabled[n.track] && trackGradientColor2[n.track]) ? trackGradientColor2[n.track] : null;
}
// THE single place that decides the colour of a lit key (2D keyboard, 3D keyboard, spikes, refract texture).
// A gradient note arrives at the keyboard in its second colour, so the key is solid colour2; otherwise the
// "Key press glow" preset (default: the note's own colour) decides.
function resolveKeyColor(a, curT){
  const g2 = a.grad2 !== undefined ? a.grad2 : noteKeyGradient2(a);
  if (g2) return a.isBlack ? shadeColor(g2, nightMode ? -42 : -22) : (nightMode ? shadeColor(g2, 15) : g2);
  return getKeyGlowColor(keyGlowStyle, a.color, curT || 0, a.midi);
}
// A key that is held by hand (QWERTY / MIDI / mouse / touch) while no file note of that pitch is sounding:
// take the colour of the file note of that pitch that the player sees falling towards (or just leaving) the
// key, so the key never lights up in a colour that no note on the screen has. Returns null when there is none.
function findFileNoteForLiveKey(midi, curT){
  if (!notes || !notes.length) return null;
  const rng = getVisibleNoteRange(curT);
  let best = null, bestD = Infinity;
  for (let i = rng[0], e = rng[1]; i < e; i++) {
    const n = notes[i];
    if (n.midi !== midi) continue;
    if (ghostNotes && n.velocity < 0.25) continue;            // drawn as a grey bar, has no colour of its own
    const start = n.t0 + noteDelay, end = n.t0 + Math.max(n.dur, MIN_NOTE_DUR) + noteDelay;
    let d;
    if (curT < start) d = start - curT;                       // still falling
    else if (curT <= end) d = 0;                              // sounding
    else if (curT - end <= 0.3) d = curT - end;               // just finished
    else continue;
    if (d < bestD - 1e-9 || (Math.abs(d - bestD) <= 1e-9 && best && n.t0 > best.t0)) { best = n; bestD = d; }
  }
  return best;
}
function fillRoundRect(ctx, x, y, w, h, r, fillStyle, gradient=null) {
  // before the layout is ready whiteW is ~0, so w = whiteW - 2 is negative: arcTo() then throws IndexSizeError and
  // the whole frame (and a render that starts at that moment) dies
  if (!(w > 0) || !(h > 0)) return;
  if (!(r > 0)) r = 0;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + h - r);
  ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.lineTo(x + r, y + h);
  ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
  ctx.fillStyle = gradient ? gradient : fillStyle;
  ctx.fill();
  ctx.restore();
}
// Strokes the same rounded-rect path as fillRoundRect, used for the
// adjustable note outline (see noteOutlineWidth / the "Outline" slider).
function strokeRoundRect(ctx, x, y, w, h, r, strokeStyle, lineWidth) {
  if (lineWidth <= 0) return;
  if (!(w > 0) || !(h > 0)) return;
  if (!(r > 0)) r = 0;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + h - r);
  ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.lineTo(x + r, y + h);
  ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = lineWidth;
  ctx.stroke();
  ctx.restore();
}
// Diamond-shaped note path: pointed top/bottom with two straight side
// edges, so a short note reads as a lozenge and a tall one as an elongated
// gem-cut bar — companion shape to the "diamond" particle style.
function fillDiamondRect(ctx, x, y, w, h, fillStyle, gradient=null) {
  ctx.save();
  ctx.beginPath();
  const half = Math.min(w/2, h/2);
  ctx.moveTo(x + w/2, y);
  ctx.lineTo(x + w, y + half);
  ctx.lineTo(x + w, y + h - half);
  ctx.lineTo(x + w/2, y + h);
  ctx.lineTo(x, y + h - half);
  ctx.lineTo(x, y + half);
  ctx.closePath();
  ctx.fillStyle = gradient ? gradient : fillStyle;
  ctx.fill();
  ctx.restore();
}
// Strokes the same diamond path as fillDiamondRect, used for the note outline.
function strokeDiamondRect(ctx, x, y, w, h, strokeStyle, lineWidth) {
  if (lineWidth <= 0) return;
  ctx.save();
  ctx.beginPath();
  const half = Math.min(w/2, h/2);
  ctx.moveTo(x + w/2, y);
  ctx.lineTo(x + w, y + half);
  ctx.lineTo(x + w, y + h - half);
  ctx.lineTo(x + w/2, y + h);
  ctx.lineTo(x, y + h - half);
  ctx.lineTo(x, y + half);
  ctx.closePath();
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = lineWidth;
  ctx.stroke();
  ctx.restore();
}
// Capsule / "pill" shape: fully rounded semicircular caps on both ends,
// like a stadium shape — reads as softer/rounder than the diamond or the
// classic slightly-rounded rectangle.
function fillCapsuleRect(ctx, x, y, w, h, fillStyle, gradient=null) {
  ctx.save();
  ctx.beginPath();
  const rad = Math.min(w/2, h/2);
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.arc(x + w - rad, y + rad, rad, -Math.PI/2, Math.PI/2);
  ctx.lineTo(x + rad, y + h);
  ctx.arc(x + rad, y + h - rad, rad, Math.PI/2, -Math.PI/2);
  ctx.closePath();
  ctx.fillStyle = gradient ? gradient : fillStyle;
  ctx.fill();
  ctx.restore();
}
function strokeCapsuleRect(ctx, x, y, w, h, strokeStyle, lineWidth) {
  if (lineWidth <= 0) return;
  ctx.save();
  ctx.beginPath();
  const rad = Math.min(w/2, h/2);
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.arc(x + w - rad, y + rad, rad, -Math.PI/2, Math.PI/2);
  ctx.lineTo(x + rad, y + h);
  ctx.arc(x + rad, y + h - rad, rad, Math.PI/2, -Math.PI/2);
  ctx.closePath();
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = lineWidth;
  ctx.stroke();
  ctx.restore();
}

// Hexagon: rectangle with the top and bottom corners chamfered off — a
// middle ground between the plain rectangle and the pointed diamond.
function fillHexRect(ctx, x, y, w, h, fillStyle, gradient=null) {
  ctx.save();
  ctx.beginPath();
  const cut = Math.min(w * 0.32, h/2);
  ctx.moveTo(x + cut, y);
  ctx.lineTo(x + w - cut, y);
  ctx.lineTo(x + w, y + cut);
  ctx.lineTo(x + w, y + h - cut);
  ctx.lineTo(x + w - cut, y + h);
  ctx.lineTo(x + cut, y + h);
  ctx.lineTo(x, y + h - cut);
  ctx.lineTo(x, y + cut);
  ctx.closePath();
  ctx.fillStyle = gradient ? gradient : fillStyle;
  ctx.fill();
  ctx.restore();
}
function strokeHexRect(ctx, x, y, w, h, strokeStyle, lineWidth) {
  if (lineWidth <= 0) return;
  ctx.save();
  ctx.beginPath();
  const cut = Math.min(w * 0.32, h/2);
  ctx.moveTo(x + cut, y);
  ctx.lineTo(x + w - cut, y);
  ctx.lineTo(x + w, y + cut);
  ctx.lineTo(x + w, y + h - cut);
  ctx.lineTo(x + w - cut, y + h);
  ctx.lineTo(x + cut, y + h);
  ctx.lineTo(x, y + h - cut);
  ctx.lineTo(x, y + cut);
  ctx.closePath();
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = lineWidth;
  ctx.stroke();
  ctx.restore();
}

// Parallelogram: sides slanted at a fixed angle, arcade-rhythm-game style —
// the slant direction is constant (not tied to note velocity), so columns
// of notes still line up visually.
function fillParallelogramRect(ctx, x, y, w, h, fillStyle, gradient=null) {
  ctx.save();
  ctx.beginPath();
  const skew = Math.min(w * 0.4, h * 0.25);
  ctx.moveTo(x + skew, y);
  ctx.lineTo(x + w, y);
  ctx.lineTo(x + w - skew, y + h);
  ctx.lineTo(x, y + h);
  ctx.closePath();
  ctx.fillStyle = gradient ? gradient : fillStyle;
  ctx.fill();
  ctx.restore();
}
function strokeParallelogramRect(ctx, x, y, w, h, strokeStyle, lineWidth) {
  if (lineWidth <= 0) return;
  ctx.save();
  ctx.beginPath();
  const skew = Math.min(w * 0.4, h * 0.25);
  ctx.moveTo(x + skew, y);
  ctx.lineTo(x + w, y);
  ctx.lineTo(x + w - skew, y + h);
  ctx.lineTo(x, y + h);
  ctx.closePath();
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = lineWidth;
  ctx.stroke();
  ctx.restore();
}

// Arrow / banner: flat top, single point at the bottom — reads as pointing
// in the direction notes fall, toward the keys.
function fillArrowRect(ctx, x, y, w, h, fillStyle, gradient=null) {
  ctx.save();
  ctx.beginPath();
  const tip = Math.min(h * 0.35, w * 0.6);
  ctx.moveTo(x, y);
  ctx.lineTo(x + w, y);
  ctx.lineTo(x + w, y + h - tip);
  ctx.lineTo(x + w/2, y + h);
  ctx.lineTo(x, y + h - tip);
  ctx.closePath();
  ctx.fillStyle = gradient ? gradient : fillStyle;
  ctx.fill();
  ctx.restore();
}
function strokeArrowRect(ctx, x, y, w, h, strokeStyle, lineWidth) {
  if (lineWidth <= 0) return;
  ctx.save();
  ctx.beginPath();
  const tip = Math.min(h * 0.35, w * 0.6);
  ctx.moveTo(x, y);
  ctx.lineTo(x + w, y);
  ctx.lineTo(x + w, y + h - tip);
  ctx.lineTo(x + w/2, y + h);
  ctx.lineTo(x, y + h - tip);
  ctx.closePath();
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = lineWidth;
  ctx.stroke();
  ctx.restore();
}

// Chevron / ribbon-tail: flat top and sides, with a V notch cut INTO the
// bottom center — the concave counterpart to the convex "arrow" point.
function fillChevronRect(ctx, x, y, w, h, fillStyle, gradient=null) {
  ctx.save();
  ctx.beginPath();
  const notch = Math.min(h * 0.3, w * 0.5);
  ctx.moveTo(x, y);
  ctx.lineTo(x + w, y);
  ctx.lineTo(x + w, y + h);
  ctx.lineTo(x + w/2, y + h - notch);
  ctx.lineTo(x, y + h);
  ctx.closePath();
  ctx.fillStyle = gradient ? gradient : fillStyle;
  ctx.fill();
  ctx.restore();
}
function strokeChevronRect(ctx, x, y, w, h, strokeStyle, lineWidth) {
  if (lineWidth <= 0) return;
  ctx.save();
  ctx.beginPath();
  const notch = Math.min(h * 0.3, w * 0.5);
  ctx.moveTo(x, y);
  ctx.lineTo(x + w, y);
  ctx.lineTo(x + w, y + h);
  ctx.lineTo(x + w/2, y + h - notch);
  ctx.lineTo(x, y + h);
  ctx.closePath();
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = lineWidth;
  ctx.stroke();
  ctx.restore();
}

// Scallop: gentle wavy bumps alternating along both long edges, built from
// a fixed number of bump segments so it looks consistent at any note height.
function buildScallopPath(ctx, x, y, w, h) {
  const bump = Math.min(w * 0.18, h * 0.15) || w * 0.18;
  const segs = Math.max(1, Math.round(h / Math.max(1, bump * 4)));
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x + w, y);
  for (let i = 0; i < segs; i++) {
    const t0 = y + (i / segs) * h;
    const t1 = y + ((i + 1) / segs) * h;
    const mid = (t0 + t1) / 2;
    const dir = i % 2 === 0 ? bump : -bump;
    ctx.quadraticCurveTo(x + w + dir, mid, x + w, t1);
  }
  ctx.lineTo(x, y + h);
  for (let i = segs - 1; i >= 0; i--) {
    const t1 = y + (i / segs) * h;
    const t0 = y + ((i + 1) / segs) * h;
    const mid = (t0 + t1) / 2;
    const dir = i % 2 === 0 ? -bump : bump;
    ctx.quadraticCurveTo(x + dir, mid, x, t1);
  }
  ctx.closePath();
}
function fillScallopRect(ctx, x, y, w, h, fillStyle, gradient=null) {
  ctx.save();
  buildScallopPath(ctx, x, y, w, h);
  ctx.fillStyle = gradient ? gradient : fillStyle;
  ctx.fill();
  ctx.restore();
}
function strokeScallopRect(ctx, x, y, w, h, strokeStyle, lineWidth) {
  if (lineWidth <= 0) return;
  ctx.save();
  buildScallopPath(ctx, x, y, w, h);
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = lineWidth;
  ctx.stroke();
  ctx.restore();
}

// Dog-bone: a narrow waist bar with four round knobs, one at each corner —
// built as a single path with a nonzero winding rule so the overlapping
// circles and rectangle merge into one solid silhouette without seams.
function buildBonePath(ctx, x, y, w, h) {
  const knobR = Math.min(w * 0.32, h * 0.28) || w * 0.32;
  const waistW = Math.max(1, w * 0.42);
  const wx = x + (w - waistW) / 2;
  ctx.beginPath();
  ctx.rect(wx, y + knobR * 0.6, waistW, Math.max(0, h - knobR * 1.2));
  ctx.moveTo(x + knobR, y + knobR);
  ctx.arc(x + knobR, y + knobR, knobR, 0, Math.PI * 2);
  ctx.moveTo(x + w - knobR, y + knobR);
  ctx.arc(x + w - knobR, y + knobR, knobR, 0, Math.PI * 2);
  ctx.moveTo(x + knobR, y + h - knobR);
  ctx.arc(x + knobR, y + h - knobR, knobR, 0, Math.PI * 2);
  ctx.moveTo(x + w - knobR, y + h - knobR);
  ctx.arc(x + w - knobR, y + h - knobR, knobR, 0, Math.PI * 2);
}
function fillBoneRect(ctx, x, y, w, h, fillStyle, gradient=null) {
  ctx.save();
  buildBonePath(ctx, x, y, w, h);
  ctx.fillStyle = gradient ? gradient : fillStyle;
  ctx.fill();
  ctx.restore();
}
function strokeBoneRect(ctx, x, y, w, h, strokeStyle, lineWidth) {
  if (lineWidth <= 0) return;
  ctx.save();
  buildBonePath(ctx, x, y, w, h);
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = lineWidth;
  ctx.stroke();
  ctx.restore();
}

// Traces (but does not fill/stroke) the current noteShapeStyle's outline as
// a path on ctx — used for clipping (e.g. the "refract" note texture) so
// that content drawn on top of a note is masked to the SAME shape as the
// note's own fill/outline, instead of always being a plain rounded rect.
function traceNoteShapePath(ctx, x, y, w, h, r) {
  // These two build their own path (with their own beginPath/subpaths), so
  // just delegate directly rather than wrapping them again.
  if (noteShapeStyle === "scallop") { buildScallopPath(ctx, x, y, w, h); return; }
  if (noteShapeStyle === "bone") { buildBonePath(ctx, x, y, w, h); return; }

  ctx.beginPath();
  if (noteShapeStyle === "diamond") {
    const half = Math.min(w/2, h/2);
    ctx.moveTo(x + w/2, y);
    ctx.lineTo(x + w, y + half);
    ctx.lineTo(x + w, y + h - half);
    ctx.lineTo(x + w/2, y + h);
    ctx.lineTo(x, y + h - half);
    ctx.lineTo(x, y + half);
  } else if (noteShapeStyle === "capsule") {
    const rad = Math.min(w/2, h/2);
    ctx.moveTo(x + rad, y);
    ctx.lineTo(x + w - rad, y);
    ctx.arc(x + w - rad, y + rad, rad, -Math.PI/2, Math.PI/2);
    ctx.lineTo(x + rad, y + h);
    ctx.arc(x + rad, y + h - rad, rad, Math.PI/2, -Math.PI/2);
  } else if (noteShapeStyle === "hexagon") {
    const cut = Math.min(w * 0.32, h/2);
    ctx.moveTo(x + cut, y);
    ctx.lineTo(x + w - cut, y);
    ctx.lineTo(x + w, y + cut);
    ctx.lineTo(x + w, y + h - cut);
    ctx.lineTo(x + w - cut, y + h);
    ctx.lineTo(x + cut, y + h);
    ctx.lineTo(x, y + h - cut);
    ctx.lineTo(x, y + cut);
  } else if (noteShapeStyle === "parallelogram") {
    const skew = Math.min(w * 0.4, h * 0.25);
    ctx.moveTo(x + skew, y);
    ctx.lineTo(x + w, y);
    ctx.lineTo(x + w - skew, y + h);
    ctx.lineTo(x, y + h);
  } else if (noteShapeStyle === "arrow") {
    const tip = Math.min(h * 0.35, w * 0.6);
    ctx.moveTo(x, y);
    ctx.lineTo(x + w, y);
    ctx.lineTo(x + w, y + h - tip);
    ctx.lineTo(x + w/2, y + h);
    ctx.lineTo(x, y + h - tip);
  } else if (noteShapeStyle === "chevron") {
    const notch = Math.min(h * 0.3, w * 0.5);
    ctx.moveTo(x, y);
    ctx.lineTo(x + w, y);
    ctx.lineTo(x + w, y + h);
    ctx.lineTo(x + w/2, y + h - notch);
    ctx.lineTo(x, y + h);
  } else {
    // default "rect": slightly rounded rectangle
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.arcTo(x + w, y, x + w, y + r, r);
    ctx.lineTo(x + w, y + h - r);
    ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
    ctx.lineTo(x + r, y + h);
    ctx.arcTo(x, y + h, x, y + h - r, r);
    ctx.lineTo(x, y + r);
    ctx.arcTo(x, y, x + r, y, r);
  }
  ctx.closePath();
}
// Dispatches to the diamond or rounded-rect path depending on noteShapeStyle,
// so the rest of the note-drawing pipeline (gradients, textures, outline)
// doesn't need to branch itself.
function fillNoteShape(ctx, x, y, w, h, r, fillStyle, gradient=null) {
  if (!(w > 0) || !(h > 0)) return;
  if (noteShapeStyle === "diamond") fillDiamondRect(ctx, x, y, w, h, fillStyle, gradient);
  else if (noteShapeStyle === "capsule") fillCapsuleRect(ctx, x, y, w, h, fillStyle, gradient);
  else if (noteShapeStyle === "hexagon") fillHexRect(ctx, x, y, w, h, fillStyle, gradient);
  else if (noteShapeStyle === "parallelogram") fillParallelogramRect(ctx, x, y, w, h, fillStyle, gradient);
  else if (noteShapeStyle === "arrow") fillArrowRect(ctx, x, y, w, h, fillStyle, gradient);
  else if (noteShapeStyle === "chevron") fillChevronRect(ctx, x, y, w, h, fillStyle, gradient);
  else if (noteShapeStyle === "scallop") fillScallopRect(ctx, x, y, w, h, fillStyle, gradient);
  else if (noteShapeStyle === "bone") fillBoneRect(ctx, x, y, w, h, fillStyle, gradient);
  else fillRoundRect(ctx, x, y, w, h, r, fillStyle, gradient);
}
function strokeNoteShape(ctx, x, y, w, h, r, strokeStyle, lineWidth) {
  if (!(w > 0) || !(h > 0)) return;
  if (noteShapeStyle === "diamond") strokeDiamondRect(ctx, x, y, w, h, strokeStyle, lineWidth);
  else if (noteShapeStyle === "capsule") strokeCapsuleRect(ctx, x, y, w, h, strokeStyle, lineWidth);
  else if (noteShapeStyle === "hexagon") strokeHexRect(ctx, x, y, w, h, strokeStyle, lineWidth);
  else if (noteShapeStyle === "parallelogram") strokeParallelogramRect(ctx, x, y, w, h, strokeStyle, lineWidth);
  else if (noteShapeStyle === "arrow") strokeArrowRect(ctx, x, y, w, h, strokeStyle, lineWidth);
  else if (noteShapeStyle === "chevron") strokeChevronRect(ctx, x, y, w, h, strokeStyle, lineWidth);
  else if (noteShapeStyle === "scallop") strokeScallopRect(ctx, x, y, w, h, strokeStyle, lineWidth);
  else if (noteShapeStyle === "bone") strokeBoneRect(ctx, x, y, w, h, strokeStyle, lineWidth);
  else strokeRoundRect(ctx, x, y, w, h, r, strokeStyle, lineWidth);
}
// "3D" shading: clips to the note's own shape (whatever noteShapeStyle is
// currently selected — rect, capsule, diamond, ...) and paints a plain soft
// bright highlight along the note's side, on top of the flat fill. Its
// size (and strength) grows the farther the note sits from the horizontal
// center of the piano, so keys near the middle stay almost flat while keys
// out toward the low/high ends read as more strongly lit on that edge.
// Purely additive over the existing color/gradient/glow — safe to layer on
// top of trackGradient, rainbow mode, textures, etc.
function draw3DShading(ctx, x, y, w, h, r) {
  if (w < 2 || h < 2) return;
  const centerX = canvas.width / 2;
  const noteCenterX = x + w / 2;
  const dist = Math.abs(noteCenterX - centerX);
  const t = Math.min(1, dist / centerX); // 0 at piano center -> 1 at the far edges
  const shineAlpha = 0.18 + t * 0.42;
  const shineSize = Math.min(w, (6 + t * 22) * renderScale);

  ctx.save();
  traceNoteShapePath(ctx, x, y, w, h, r);
  ctx.clip();
  const g = ctx.createLinearGradient(x, 0, x + shineSize, 0);
  g.addColorStop(0, `rgba(255,255,255,${shineAlpha})`);
  g.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = g;
  ctx.fillRect(x, y, shineSize, h);
  ctx.restore();
}
// Draws the note's shadow as its own separate object, BEHIND the note.
// Rather than a dark realistic drop-shadow, it's a brighter, blurred copy
// of the note's own color/shape — a glowing "light spill" sitting a few
// px below/behind the note. That brightness (instead of darkness) plus the
// offset is what sells the fake-3D "note floating above its own glow"
// look, and because it's a fully separate fill+shadowBlur pass (not just
// the note's own ctx.shadowBlur), it stays visible and distinct even when
// notes overlap or sit over a busy background.
//
// The horizontal push direction depends on which side of the piano's
// center the note sits on (same idea as draw3DShading's light-from-the-
// middle logic): notes left of center push their shadow further left,
// notes right of center push it right, and notes near dead-center barely
// move sideways at all — like a single light sitting over the middle of
// the keyboard casting each note's shadow outward and away from it.
// (the shadow follows noteShapeStyle: hexagon note -> hexagon shadow, not a rectangle)
function drawNoteGlowShadow(ctx, x, y, w, h, r, color) {
  if (bpFastFx) return; // bez cieni to byłby tylko twardy prostokąt pod nutą
  if (w < 1 || h < 1) return;
  // The shadow's reach grows with how far the note still is from the
  // keybed: a note that just started falling (near the top of the screen)
  // casts a long shadow; a note almost at the piano has it pulled in
  // tight, like it's "landing". 0 = touching the keys, 1 = as far away as
  // it can be.
  const proximity = pianoY > 0 ? Math.max(0, Math.min(1, (pianoY - (y + h)) / pianoY)) : 0;
  const depth = noteGlowShadowDepth * renderScale * proximity;

  let xOffset;
  if (noteGlowShadowAutoAngle) {
    // Original behavior: one light hanging over the middle of the
    // keyboard, so notes left of center push their shadow further left,
    // notes right of center push it right, and notes near dead-center
    // barely move sideways at all.
    const centerX = canvas.width / 2;
    const noteCenterX = x + w / 2;
    const dir = noteCenterX < centerX ? -1 : (noteCenterX > centerX ? 1 : 0);
    const t = centerX > 0 ? Math.min(1, Math.abs(noteCenterX - centerX) / centerX) : 0;
    xOffset = dir * depth * (0.35 + t * 0.65); // further from center -> reaches further sideways
  } else {
    // Fixed manual angle: every note leans the same way, like a single
    // off-to-the-side light source instead of one centered overhead.
    xOffset = depth * Math.tan(noteGlowShadowAngle * Math.PI / 180);
  }

  // Rather than translating a full separate copy of the note (which leaves
  // a gap and reads as a second, disconnected shape), the shadow is
  // stretched from the note's own top edge out toward the offset point —
  // so it's always physically attached/glued to the note, growing out from
  // behind it like a trail, never floating apart from it.
  const shadowX = Math.min(x, x + xOffset);
  const shadowW = w + Math.abs(xOffset);
  const shadowH = h + depth;

  // Color source: either lifted from the note's own color (original
  // behavior — every shadow stays color-matched to its note/track/rainbow
  // color) or a single fixed color for every note, for a uniform,
  // realistic-shadow-colored look regardless of what the note looks like.
  const baseColor = noteGlowShadowUseAccent ? color : noteGlowShadowColor;

  ctx.save();
  if (noteGlowShadowStyle === "realistic") {
    // True drop-shadow feel: darker than the note, normal (non-additive)
    // blending, tighter blur — reads as the note casting a shadow rather
    // than emitting light.
    const dark = shadeColor(baseColor, -55);
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = noteGlowShadowOpacity;
    ctx.shadowColor = dark;
    ctx.shadowBlur = noteGlowShadowBlur * 0.6 * renderScale;
    fillNoteShape(ctx, shadowX, y, shadowW, shadowH, r, dark);
  } else if (noteGlowShadowStyle === "double") {
    // Layer a tight dark "realistic" shadow first (grounds the note,
    // sells depth), then the bright glow on top (the light-spill look) —
    // the most pronounced fake-3D effect of the three styles.
    const dark = shadeColor(baseColor, -55);
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = noteGlowShadowOpacity * 0.8;
    ctx.shadowColor = dark;
    ctx.shadowBlur = noteGlowShadowBlur * 0.4 * renderScale;
    fillNoteShape(ctx, shadowX, y, shadowW, shadowH, r, dark);

    const glow = shadeColor(baseColor, 35);
    ctx.globalCompositeOperation = "lighter";
    ctx.globalAlpha = noteGlowShadowOpacity;
    ctx.shadowColor = glow;
    ctx.shadowBlur = noteGlowShadowBlur * renderScale;
    fillNoteShape(ctx, shadowX, y, shadowW, shadowH, r, glow);
  } else {
    // "glow" (default) — original bright additive light-spill look.
    const glow = shadeColor(baseColor, 35); // brighter than the note itself, so it reads as light, not a dark shadow
    ctx.globalCompositeOperation = "lighter";
    ctx.globalAlpha = noteGlowShadowOpacity;
    ctx.shadowColor = glow;
    ctx.shadowBlur = noteGlowShadowBlur * renderScale;
    fillNoteShape(ctx, shadowX, y, shadowW, shadowH, r, glow);
  }
  ctx.restore();
}
function rainbowColor(t){
  // Always 0..360 with plain decimals: the 3D scene (Three.js) cannot parse "hsl(-12.5,...)" or "hsl(1e-7,...)" and then
  // silently keeps the PREVIOUS colour, which showed up as random wrong key colours in 3D only (2D canvas accepts both).
  let h = (((t*7)%360)+360)%360; return "hsl("+h.toFixed(2)+",85%,56%)";
}
// Saber color palettes: "dynamic" cycles hue over time; "prism" offsets each glow layer to a different hue.
function getSaberPalette(style, t){
  switch(style){
    case "gold":
      return { core: "#fff6d8", mid: "#ffd75e", edge: "#c98a12" };
    case "fire":
      return { core: "#fff2c2", mid: "#ff7a1e", edge: "#c81800" };
    case "toxic":
      return { core: "#eaffb0", mid: "#7dff2e", edge: "#159b35" };
    case "violet":
      return { core: "#f1e2ff", mid: "#b054ff", edge: "#6a0dad" };
    case "dynamic": {
      const c = rainbowColor(t * 0.8);
      return { core: c, mid: c, edge: c };
    }
    case "prism":
      return { core: rainbowColor(t * 0.5), mid: rainbowColor(t * 0.5 + 60), edge: rainbowColor(t * 0.5 + 120) };
    case "neon":
    default:
      return { core: "#a0f8ff", mid: "#17ffff", edge: "#05e6ff" };
  }
}

// Per-style blade wobble shape: neon/gold/dynamic = smooth wave, fire = jagged flicker, toxic = acid blobs, violet = lightning zigzag, prism = flat facets.
function saberOffset(style, x, tPhase, amp, freq, seed){
  switch(style){
    case "fire": {
      const n1 = Math.sin(x * freq * 1.6 + tPhase * 2 + seed);
      const n2 = Math.sin(x * freq * 4.1 - tPhase * 4 + seed * 1.7);
      return (n1 * 0.55 + n2 * 0.45) * amp * 1.3;
    }
    case "toxic": {
      const w = Math.sin(x * freq * 0.45 + tPhase * 0.8 + seed);
      return Math.sign(w) * Math.pow(Math.abs(w), 0.55) * amp;
    }
    case "violet": {
      const bucket = Math.floor(x / 26 + tPhase * 3 + seed * 7);
      const r = Math.sin(bucket * 12.9898 + seed * 3.3) * 43758.5453;
      return ((r - Math.floor(r)) - 0.5) * amp * 2.4;
    }
    case "prism": {
      const segLen = 34;
      const seg = Math.floor(x / segLen + seed * 2);
      const r = Math.sin(seg * 91.345 + seed * 5.1 + Math.floor(tPhase * 3)) * 43758.5453;
      return ((r - Math.floor(r)) - 0.5) * amp * 1.8;
    }
    case "gold":
      return Math.sin(x * freq * 0.5 + tPhase * 0.6 + seed) * amp * 0.55;
    case "dynamic":
    case "neon":
    default:
      return Math.sin(x * freq + tPhase + seed) * amp;
  }
}

// Particle behavior around the blade, per style. Direction, shape, and
// motion differ (rising sparks vs. falling drips vs. flickering forks vs.
// twinkling facets) so styles read as distinct effects, not just palettes.
function drawSaberEmbers(style, t, pal, thick, yPos = saberY, amountMult = 1){
  ctx.save();
  ctx.globalCompositeOperation = "lighter";
  const count = Math.max(0, Math.round((style === "violet" ? 9 : 6) * amountMult));

  if(style === "toxic"){
    ctx.fillStyle = pal.mid;
    ctx.shadowColor = pal.edge;
    ctx.shadowBlur = 14 * renderScale * saberGlow;
    ctx.globalAlpha = 0.6;
    for(let i=0;i<count;i++){
      const phase = (t * 0.02 + i * 70) % 70;
      const x = (i / count) * canvas.width + Math.sin(t * 0.004 + i) * 14 * renderScale;
      const y = yPos + phase * renderScale; // drips fall downward
      const size = (1.4 + Math.sin(t * 0.003 + i) * 0.7) * renderScale * thick;
      ctx.beginPath();
      ctx.ellipse(x, y, size * 0.7, size * 1.3, 0, 0, Math.PI * 2);
      ctx.fill();
    }
  } else if(style === "fire"){
    ctx.fillStyle = pal.core;
    ctx.shadowColor = pal.mid;
    ctx.shadowBlur = 16 * renderScale * saberGlow;
    ctx.globalAlpha = 0.6;
    for(let i=0;i<count;i++){
      const phase = (t * 0.05 + i * 55) % 55;
      const flick = Math.sin(t * 0.02 + i * 3) * 10 * renderScale;
      const x = (i / count) * canvas.width + flick;
      const y = yPos - phase * renderScale * 1.4;
      const size = (0.8 + Math.abs(Math.sin(t * 0.03 + i * 5)) * 0.9) * renderScale * thick;
      ctx.beginPath();
      ctx.arc(x, y, size, 0, Math.PI * 2);
      ctx.fill();
    }
  } else if(style === "violet"){
    ctx.strokeStyle = pal.core;
    ctx.shadowColor = pal.edge;
    ctx.shadowBlur = 10 * renderScale * saberGlow;
    ctx.lineWidth = 1.4 * renderScale * thick;
    for(let i=0;i<count;i++){
      // Deterministic per-frame flicker: only a subset of forks are "on"
      // each moment, based on time + index, instead of pure randomness.
      const flicker = Math.sin(t * 0.6 + i * 13.1);
      if (flicker < 0.15) continue;
      const seg = (i / count) * canvas.width;
      const x = seg + Math.sin(t * 0.9 + i * 7) * 30 * renderScale;
      const y0 = yPos - Math.abs(Math.sin(t * 0.7 + i)) * 6 * renderScale;
      const len = (8 + Math.abs(Math.sin(t * 1.3 + i * 3)) * 16) * renderScale;
      const ang = Math.sin(t * 0.5 + i * 5) * Math.PI * 0.45;
      ctx.globalAlpha = 0.5 + 0.4 * flicker;
      ctx.beginPath();
      ctx.moveTo(x, y0);
      ctx.lineTo(x + Math.cos(ang) * len, y0 - Math.abs(Math.sin(ang) * len));
      ctx.stroke();
    }
  } else if(style === "prism"){
    for(let i=0;i<count;i++){
      const x = (i / count) * canvas.width;
      const twinkle = 0.4 + 0.6 * Math.abs(Math.sin(t * 0.02 + i * 2.1));
      const size = (1.6 + twinkle) * renderScale * thick;
      const col = rainbowColor(t * 0.5 + i * 40);
      ctx.strokeStyle = col;
      ctx.shadowColor = col;
      ctx.shadowBlur = 10 * renderScale * saberGlow;
      ctx.globalAlpha = twinkle;
      ctx.lineWidth = 1.2 * renderScale;
      ctx.beginPath();
      ctx.moveTo(x - size, yPos); ctx.lineTo(x + size, yPos);
      ctx.moveTo(x, yPos - size); ctx.lineTo(x, yPos + size);
      ctx.stroke();
    }
  } else {
    // neon / gold / dynamic — classic rising embers
    ctx.fillStyle = pal.core;
    ctx.shadowColor = pal.mid;
    ctx.shadowBlur = 14 * renderScale * saberGlow;
    ctx.globalAlpha = 0.55;
    for (let i = 0; i < count; i++) {
      const phase = (t * 0.025 + i * 80) % 80;
      const x = (i / count) * canvas.width + Math.sin(t * 0.005 + i) * 20 * renderScale;
      const y = yPos - phase * renderScale;
      const size = (1 + Math.sin(t * 0.004 + i) * 0.6) * renderScale * thick;
      ctx.beginPath();
      ctx.arc(x, y, size, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();
}

// ---- Saber "Preset 3" video texture, composited with "screen" blend so black background is transparent (luma key). ----
let saberVideo = null;
let saberVideoReady = false;
function saberVideoOk(){
  if(!saberVideoReady && typeof saberVideo !== 'undefined' && saberVideo && saberVideo.readyState >= 3 && saberVideo.videoWidth) saberVideoReady = true;
  return !!(saberVideoReady && saberVideo && saberVideo.videoWidth);
}
let saberVideoLoadAttempted = false;
function initSaberVideo(){
  if(saberVideoLoadAttempted) return;
  saberVideoLoadAttempted = true;
  saberVideo = document.createElement("video");
  saberVideo.src = "./saber/Saber%20Preset%203.mp4";
  saberVideo.loop = true;
  saberVideo.muted = true;
  saberVideo.playsInline = true;
  saberVideo.autoplay = true;
  saberVideo.preload = "auto";
  saberVideo.addEventListener("canplay", () => { saberVideoReady = true; });
  saberVideo.addEventListener("error", () => {
    saberVideoReady = false;
    const err = saberVideo.error;
    console.warn('Saber style "Preset 3" needs a file named "Saber Preset 3.mp4" placed in a "saber" subfolder next to index.html.', err ? `(code ${err.code}: ${err.message})` : "");
  });
  // Autoplay can be blocked until the user interacts with the page —
  // harmless to ignore here, playback resumes on its own once a
  // user-gesture-driven play() call (or the browser) allows it.
  saberVideo.play().catch(() => {});
}

// Offscreen canvas for brightness/saturation/tint adjustments on the saber video, isolated from the main canvas.
let saberVideoBuf = null, saberVideoBufCtx = null;
function drawSaberVideoBlade(time, thick, glow, yPos = saberY){
  if(!saberVideoLoadAttempted) initSaberVideo();
  if(!saberVideoOk()) return false;

  const breathe = (Math.sin(time / 1800 * saberFlickerSpeed) + 1) / 2;
  const h = Math.round((34 + 12 * breathe) * renderScale * thick);
  const w = Math.round(canvas.width);
  if(h <= 0 || w <= 0) return false;

  if(!saberVideoBuf){
    saberVideoBuf = document.createElement("canvas");
    saberVideoBufCtx = saberVideoBuf.getContext("2d", { willReadFrequently: true });
  }
  if(saberVideoBuf.width !== w || saberVideoBuf.height !== h){
    saberVideoBuf.width = w;
    saberVideoBuf.height = h;
  }
  const bctx = saberVideoBufCtx;
  bctx.clearRect(0, 0, w, h);

  // Punch up the raw footage: it was filmed on black, so this makes the
  // bright blade itself pop harder once "screen"-blended in below.
  bctx.filter = "saturate(2.2) brightness(1.5) contrast(1.25)";
  bctx.drawImage(saberVideo, 0, 0, w, h);
  bctx.filter = "none";

  // Recolor to the user-chosen saber color while keeping the video's own
  // brightness/shape (hue+color blend preserves luminance, only swaps
  // hue/saturation) — same trick used to recolor the refract note texture.
  bctx.globalCompositeOperation = "hue";
  bctx.fillStyle = saberColor;
  bctx.fillRect(0, 0, w, h);
  bctx.globalCompositeOperation = "color";
  bctx.fillRect(0, 0, w, h);
  bctx.globalCompositeOperation = "source-over";

  // Luma-key the footage in BOTH 2D and 3D. The clip was shot on black but
  // not pure black, so its dark-gray background showed up as semi-transparent
  // dark squares. Below LO -> fully transparent, smooth ramp up to HI, and the
  // outer rows of the buffer fade to 0 so neither the blade nor its blurred
  // glow copy ends in a hard rectangular edge.
  try {
    const img = bctx.getImageData(0, 0, w, h), d = img.data;
    const LO = 28, HI = 120, span = HI - LO;
    const edge = Math.max(2, Math.round(h * 0.22));
    for (let py = 0; py < h; py++) {
      const dist = py < h - 1 - py ? py : h - 1 - py;
      const ef = dist >= edge ? 1 : dist / edge;
      const ef2 = ef * ef;
      let i = py * w * 4;
      for (let px = 0; px < w; px++, i += 4) {
        const r = d[i], g = d[i + 1], b = d[i + 2];
        const m = r > g ? (r > b ? r : b) : (g > b ? g : b);
        let a = (m - LO) / span;
        a = a <= 0 ? 0 : a >= 1 ? 1 : a * a * (3 - 2 * a);
        d[i + 3] = Math.round(255 * a * ef2);
      }
    }
    bctx.putImageData(img, 0, 0);
  } catch (err) { /* tainted canvas etc. — keep the plain blend */ }

  const y = yPos - h / 2;

  ctx.save();
  ctx.globalCompositeOperation = "screen";
  ctx.globalAlpha = 1;
  ctx.drawImage(saberVideoBuf, 0, y);

  // A wider, softer duplicate underneath adds an outer glow so the blade
  // reads clearly against the piano instead of looking like a thin strip.
  const glowScale = 1.6 + 0.9 * glow;
  const h2 = h * glowScale;
  ctx.globalAlpha = Math.min(0.85, 0.35 + 0.3 * glow);
  ctx.filter = `blur(${Math.round(4 * renderScale)}px)`;
  ctx.drawImage(saberVideoBuf, 0, yPos - h2 / 2, w, h2);
  ctx.filter = "none";
  ctx.restore();
  return true;
}

// ---- Keep looping video textures (refract.mp4, saber "Preset 3") in sync with
// the virtual export timeline during video rendering. ----
// In normal live playback these <video> elements free-run in real time, which
// matches the on-screen animation 1:1 (1 real second = 1 preview second). But
// during export, frames are computed as fast as the CPU/GPU allow — usually much
// faster than real time — while drawWaterfall() is called with a *virtual*
// timestamp (i*frameInterval) that has nothing to do with the wall clock. The
// texture <video> elements, left to free-run, only advance by however much real
// time actually elapsed, so relative to the exported timeline they end up
// looping far too fast ("speedrunning") and out of sync with everything else.
// Fix: while rendering, pause each texture video and manually seek it to the
// current frame's virtual time (wrapped to the video's own loop length) before
// drawing, so the exported result matches what plays back at 1x in the preview.
// Siatka czasu, na którą "przyciągamy" seek tekstur wideo. Źródłowe klipy mają ~24-30 fps,
// więc przy eksporcie 60 fps co druga klatka trafia w TĘ SAMĄ klatkę wideo — nie ma sensu
// wykonywać kolejnego seeka (każdy seek = flush pipeline'u dekodera). Zmień na 24/25/60,
// jeśli Twoje refract.mp4 / Saber Preset 3.mp4 mają inny fps.
const TEXTURE_VIDEO_SEEK_FPS = 30;
// requestVideoFrameCallback na <video>, które NIE jest w DOM (a tu oba są tworzone
// przez document.createElement i nigdy nie dołączane) i jest spauzowane, często w ogóle nie
// odpala — wtedy każda klatka eksportu czeka pełne 250 ms na timeout. Zostawione wyłącznie
// jako przełącznik diagnostyczny.
const TEXTURE_VIDEO_WAIT_PRESENT = false;
const _texSeekState = new WeakMap(); // video -> ostatnio ustawiony indeks klatki siatki

async function syncTextureVideoToRenderTime(video, ready, t){
  if(!video || !ready || !isFinite(video.duration) || video.duration <= 0) return;
  if(!video.paused) video.pause();

  const step = 1 / TEXTURE_VIDEO_SEEK_FPS;
  const maxT = Math.max(0, video.duration - 0.001); // nigdy dokładnie na "ended"
  const wrapped = t % video.duration;
  const gridIdx = Math.floor(wrapped / step + 1e-6);
  // środek komórki siatki -> pewnie trafiamy w właściwą klatkę źródłowego wideo
  const target = Math.min(gridIdx * step + step * 0.5, maxT);

  // Ta sama klatka co poprzednio i już zdekodowana -> zero pracy.
  if(_texSeekState.get(video) === gridIdx && video.readyState >= 2) return;
  _texSeekState.set(video, gridIdx);

  // Czekamy tylko na 'seeked' (po nim klatka jest dostępna dla drawImage/texImage2D).
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if(done) return;
      done = true;
      clearTimeout(timer);
      video.removeEventListener('seeked', finish);
      resolve();
    };
    const timer = setTimeout(finish, 1000); // tylko bezpiecznik, normalnie seek trwa kilka ms
    video.addEventListener('seeked', finish);
    video.currentTime = target;
  });

  if(video.readyState < 2){
    await new Promise((resolve) => {
      const iv = setInterval(() => { if(video.readyState >= 2){ clearInterval(iv); resolve(); } }, 2);
      setTimeout(() => { clearInterval(iv); resolve(); }, 1000);
    });
  }

  if(TEXTURE_VIDEO_WAIT_PRESENT && typeof video.requestVideoFrameCallback === 'function'){
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if(!done){ done = true; resolve(); } };
      try { video.requestVideoFrameCallback(finish); } catch(e) { finish(); }
      setTimeout(finish, 40);
    });
  }
}

async function syncAllTextureVideosToRenderTime(t){
  await Promise.all([
    syncTextureVideoToRenderTime(saberVideo, (saberVideoOk(), saberVideoReady), t),
    syncTextureVideoToRenderTime(refractVideo, (refractVideoOk(), refractVideoReady), t),
    // background video: seek it to the song time too, otherwise it free-runs / stays frozen in the rendered file
    syncTextureVideoToRenderTime(bgVideo, !!bgVideo, t),
  ]);
}

// Called when export finishes/aborts/errors so the live preview goes back to
// normal real-time playback instead of staying paused/seeked from the export.
function resumeTextureVideoPlayback(){
  if(saberVideo && saberVideo.paused) saberVideo.play().catch(() => {});
  if(refractVideo && refractVideo.paused) refractVideo.play().catch(() => {});
}

function hashNoise(x, y, t){
  let n = Math.sin(x*12.9898 + y*78.233 + t*0.015) * 43758.5453;
  return n - Math.floor(n);
}

// Bilinear-interpolated, smoothstep-eased value noise built on hashNoise's
// grid corners — continuous in space, unlike raw hashNoise which jumps
// randomly between neighboring points.
function smoothNoise(x, y, t){
  const xi = Math.floor(x), yi = Math.floor(y);
  const xf = x - xi, yf = y - yi;
  const fade = f => f*f*(3 - 2*f);
  const u = fade(xf), v = fade(yf);
  const n00 = hashNoise(xi, yi, t), n10 = hashNoise(xi+1, yi, t);
  const n01 = hashNoise(xi, yi+1, t), n11 = hashNoise(xi+1, yi+1, t);
  const nx0 = n00 + (n10-n00)*u, nx1 = n01 + (n11-n01)*u;
  return nx0 + (nx1-nx0)*v;
}

// Curl of the smooth noise field (its rotated gradient) — a divergence-free
// vector field, so particles pushed by it swirl and flow around each other
// instead of crossing or vibrating in place.
function curlField(x, y, t){
  const eps = 0.6;
  const dNdy = (smoothNoise(x, y+eps, t) - smoothNoise(x, y-eps, t)) / (2*eps);
  const dNdx = (smoothNoise(x+eps, y, t) - smoothNoise(x-eps, y, t)) / (2*eps);
  return { x: dNdy, y: -dNdx };
}

function drawParticleOrb(p){
  ctx.save();

  ctx.globalAlpha = Math.min(1, p.alpha * 1.2);

  let rad = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, p.radius);

  const col = rainbowMode ? rainbowColor(p.life*0.7 + p.x*0.05) : getParticleBaseColor(p);
  const brightCol = shadeColor(col, 40);

  rad.addColorStop(0, brightCol);
  rad.addColorStop(0.4, col + "aa");
  rad.addColorStop(1, "rgba(0,0,0,0)");

  ctx.fillStyle = rad;
  ctx.shadowBlur = (particleGlow * 0.6 + (particleBlur ? 3 : 0)) * renderScale;
  ctx.shadowColor = brightCol;
  ctx.beginPath();
  ctx.arc(p.x, p.y, p.radius, 0, Math.PI*2);
  ctx.fill();

  ctx.restore();
}
function drawParticleEmber(p){
  ctx.save();
  const ageT = Math.max(0, Math.min(1, 1 - p.life / (p.lifeMax || p.life || 1))); // 0 = just spawned, 1 = about to die
  const flicker = 0.72 + hashNoise(p.x*0.4, p.y*0.4, p.life*3) * 0.4;
  ctx.globalAlpha = Math.min(1, p.alpha * flicker);

  const baseCol = rainbowMode ? rainbowColor(p.life*0.9 + p.x*0.05) : getParticleBaseColor(p);
  // Hot and near-white right after spawning, cooling down toward the
  // particle's actual color as it ages — like a real ember dimming.
  const coreCol = shadeColor(baseCol, 70 * (1 - ageT));
  const r = p.radius * flicker;

  const speed = Math.hypot(p.vx, p.vy);
  const stretch = 1 + Math.min(0.7, speed / (7 * renderScale));
  const angle = Math.atan2(p.vy, p.vx) + Math.PI/2;

  ctx.translate(p.x, p.y);
  ctx.rotate(angle);
  let rad = ctx.createRadialGradient(0, 0, 0, 0, 0, r*1.6);
  rad.addColorStop(0, coreCol);
  rad.addColorStop(0.4, baseCol);
  rad.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = rad;
  ctx.shadowBlur = (particleGlow * 0.9 + (particleBlur ? 4 : 0)) * renderScale;
  ctx.shadowColor = coreCol;
  ctx.beginPath();
  ctx.ellipse(0, 0, r, r * stretch, 0, 0, Math.PI*2);
  ctx.fill();
  ctx.restore();
}

function drawParticleSmoke(p){
  // soft puff: grows and thins out as it ages (the "smoke" style existed in the menu but had no drawing code, so nothing showed)
  ctx.save();
  const ageT = Math.max(0, Math.min(1, 1 - p.life / (p.lifeMax || p.life || 1)));
  const col = rainbowMode ? rainbowColor(p.life * 0.7 + p.x * 0.05) : getParticleBaseColor(p);
  const r = Math.max(1, p.radius * (2.4 + ageT * 3.4));
  ctx.globalAlpha = Math.max(0, Math.min(1, p.alpha * 0.9 * (1 - ageT * 0.55)));
  const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, r);
  g.addColorStop(0, colorWithAlpha(col, 0.5));
  g.addColorStop(0.5, colorWithAlpha(col, 0.2));
  g.addColorStop(1, colorWithAlpha(col, 0));
  ctx.fillStyle = g;
  ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, Math.PI * 2); ctx.fill();
  ctx.restore();
}

function drawParticleSpark(p){
  ctx.save();
  ctx.globalAlpha = p.alpha;
  ctx.translate(p.x, p.y);
  ctx.rotate(p.rot);
  ctx.fillStyle = rainbowMode ? rainbowColor(p.life*1.5 + p.y*0.1) : getParticleBaseColor(p);
  ctx.shadowBlur = (particleGlow + (particleBlur ? 4 : 0)) * renderScale;
  ctx.shadowColor = ctx.fillStyle;
  ctx.fillRect(-p.radius*1.6, -p.radius*0.4, p.radius*3.2, p.radius*0.8);
  ctx.restore();
}
function drawParticleComet(p){
  ctx.save();
  ctx.globalAlpha = p.alpha;
  const col = rainbowMode ? rainbowColor(p.life*1.2 + p.x*0.2) : getParticleBaseColor(p);
  const tail = p.radius*4;
  const angle = Math.atan2(p.vy, p.vx);
  ctx.translate(p.x, p.y);
  ctx.rotate(angle);
  let grad = ctx.createLinearGradient(-tail, 0, 0, 0);
  grad.addColorStop(0, "rgba(0,0,0,0)");
  grad.addColorStop(0.5, col + "aa");
  grad.addColorStop(1, "#ffffff");
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.moveTo(-tail, -p.radius);
  ctx.lineTo(0, -p.radius*0.35);
  ctx.lineTo(0, p.radius*0.35);
  ctx.lineTo(-tail, p.radius);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}
function drawParticleRing(p){
  ctx.save();
  ctx.globalAlpha = p.alpha;
  ctx.lineWidth = 1.5 * renderScale;
  const col = rainbowMode ? rainbowColor(p.life + p.y*0.4) : getParticleBaseColor(p);
  ctx.strokeStyle = col;
  ctx.shadowBlur = (particleGlow * 0.8 + (particleBlur ? 3 : 0)) * renderScale;
  ctx.shadowColor = col;
  ctx.beginPath();
  ctx.arc(p.x, p.y, p.radius, 0, Math.PI*2);
  ctx.stroke();
  ctx.restore();
}
function drawParticleFlake(p){
  ctx.save();
  ctx.globalAlpha = p.alpha;
  ctx.translate(p.x, p.y);
  ctx.rotate(p.rot);
  const col = rainbowMode ? rainbowColor(p.life*0.9 + p.x*0.2) : getParticleBaseColor(p);
  ctx.strokeStyle = col;
  ctx.lineWidth = 1 * renderScale;
  ctx.shadowBlur = (particleGlow * 0.7 + (particleBlur ? 3 : 0)) * renderScale;
  ctx.shadowColor = col;
  const r = p.radius;
  for(let i=0;i<4;i++){
    ctx.rotate(Math.PI/4);
    ctx.beginPath();
    ctx.moveTo(-r, 0);
    ctx.lineTo(r, 0);
    ctx.stroke();
  }
  ctx.restore();
}
function drawParticleSpikes(p){
  ctx.save();
  ctx.globalAlpha = p.alpha;
  ctx.translate(p.x, p.y);
  ctx.rotate(p.rot);
  const col = rainbowMode ? rainbowColor(p.life*1.3 + p.x*0.2) : getParticleBaseColor(p);
  ctx.strokeStyle = col;
  ctx.lineWidth = 1.5 * renderScale;
  ctx.shadowBlur = (particleGlow * 0.8 + (particleBlur ? 3 : 0)) * renderScale;
  ctx.shadowColor = col;
  const len = p.radius * 3;
  for(let i=0;i<8;i++){
    ctx.beginPath();
    ctx.moveTo(0,0);
    ctx.lineTo(len,0);
    ctx.stroke();
    ctx.rotate(Math.PI/4);
  }
  ctx.restore();
}

function drawParticleStar(p){
  ctx.save();
  ctx.globalAlpha = p.alpha;
  ctx.translate(p.x, p.y);
  ctx.rotate(p.rot);
  const col = rainbowMode ? rainbowColor(p.life*1.5 + p.y*0.2) : getParticleBaseColor(p);
  ctx.fillStyle = col;
  ctx.shadowBlur = (particleGlow * 0.6 + (particleBlur ? 2 : 0)) * renderScale;
  ctx.shadowColor = col;
  ctx.beginPath();
  const spikes = 5;
  const outer = p.radius*2;
  const inner = p.radius;
  for(let i=0;i<spikes;i++){
    let ang = i * (Math.PI*2/spikes);
    let x = Math.cos(ang) * outer;
    let y = Math.sin(ang) * outer;
    ctx.lineTo(x,y);
    ang += Math.PI/spikes;
    x = Math.cos(ang)*inner;
    y = Math.sin(ang)*inner;
    ctx.lineTo(x,y);
  }
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

// Synthesia-style spike at an active note's key: blurred halo + cross-rays + bright core, drawn fresh each frame (not a particle).
// Two selectable looks (keySpikeStyle): "classic" (cross-flare) or "fire" (flickering flame). Both animate over time/position
// so they read as "alive" rather than a static sticker — see drawKeySpikeClassic / drawKeySpikeFire below.
function drawKeySpike(cx, cy, color, t, keyWidth){
  ctx.save();
  ctx.globalAlpha *= Math.max(0, keySpikeIntensity);
  const at = t * keySpikeFlickerSpeed;
  const scaledWidth = (keyWidth || 22 * renderScale) * keySpikeScale;
  if (keySpikeStyle === "fire") {
    drawKeySpikeFire(cx, cy, color, at, scaledWidth);
  } else {
    drawKeySpikeClassic(cx, cy, color, at, keySpikeScale);
  }
  ctx.restore();
}

function drawKeySpikeClassic(cx, cy, color, t, sizeScale = 1){
  const seed = cx * 0.11;
  // Slow drift + a touch of rotation so the flare isn't pinned in place — reads as flickering rather than static.
  const swayX = Math.sin(t * 1.8 + seed) * 1.6 * renderScale * keySpikeSway;
  const swayY = Math.sin(t * 1.3 + seed * 1.4) * 1.1 * renderScale * keySpikeSway;
  const wiggle = Math.sin(t * 1.1 + seed * 0.6) * 0.16 * keySpikeSway;

  ctx.save();
  ctx.translate(cx + swayX, cy + swayY);
  ctx.rotate(wiggle);
  ctx.globalCompositeOperation = "screen";

  // Gentle pulse so it reads as "alive" rather than a static sticker.
  const pulse = 0.9 + 0.1 * Math.sin(t * 7 + cx * 0.05);
  const haloR = 20 * renderScale * pulse * sizeScale * keySpikeClassicHaloSize;
  const longR = 24 * renderScale * pulse * sizeScale * keySpikeClassicRayLength;   // vertical ray length
  const shortR = 12 * renderScale * pulse * sizeScale * keySpikeClassicRayLength;  // horizontal ray length
  const armW = 6 * renderScale * sizeScale;             // ray half-width at the widest point
  const coreR = 7 * renderScale * pulse * sizeScale * keySpikeClassicCoreSize;

  const tint = shadeColor(color, 55 * keySpikeColorMix);
  const hot = shadeColor(color, 85 * keySpikeColorMix); // brightest spot: a very light shade of the note colour, not pure white

  // Soft round halo — the fuzzy "cloud" body of the flash.
  ctx.save();
  ctx.shadowColor = tint;
  ctx.shadowBlur = 16 * renderScale * keySpikeGlow;
  const halo = ctx.createRadialGradient(0, 0, 0, 0, 0, haloR);
  halo.addColorStop(0, colorWithAlpha(hot, 0.85));
  halo.addColorStop(0.55, tint + "66");
  halo.addColorStop(1, colorWithAlpha(tint, 0));
  ctx.fillStyle = halo;
  ctx.beginPath();
  ctx.arc(0, 0, haloR, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  function ray(len){
    ctx.save();
    ctx.shadowColor = tint;
    ctx.shadowBlur = 8 * renderScale * keySpikeGlow;
    const g = ctx.createLinearGradient(0, -len, 0, len);
    g.addColorStop(0, colorWithAlpha(tint, 0));
    g.addColorStop(0.5, hot);
    g.addColorStop(1, colorWithAlpha(tint, 0));
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.moveTo(0, -len);
    ctx.quadraticCurveTo(armW, 0, 0, len);
    ctx.quadraticCurveTo(-armW, 0, 0, -len);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  ray(longR);
  ctx.save();
  ctx.rotate(Math.PI / 2);
  ray(shortR);
  ctx.restore();

  // Bright core where the rays cross.
  ctx.save();
  ctx.shadowColor = tint;
  ctx.shadowBlur = 10 * renderScale * keySpikeGlow;
  const core = ctx.createRadialGradient(0, 0, 0, 0, 0, coreR);
  core.addColorStop(0, hot);
  core.addColorStop(0.5, tint);
  core.addColorStop(1, colorWithAlpha(tint, 0));
  ctx.fillStyle = core;
  ctx.beginPath();
  ctx.arc(0, 0, coreR, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  ctx.restore();
}

// Flickering flame version: a jagged, irregular blob whose tips wobble independently (layered sine noise per tip,
// offset by "seed" from the key's x position so neighbouring keys don't flicker in lockstep), the whole flame sways
// side to side, and a few embers drift upward and fade out — reads as actual moving fire rather than a static icon.
// One teardrop "tongue" of flame: a closed bezier shape, wide and rounded at the base (sitting on the key),
// gently curved in partway up, and rounded off (not a sharp point) at the top — an actual flame silhouette
// rather than a starburst of spikes radiating in every direction.
function flameTonguePath(swayX, baseY, halfW, height, tipLean, tipY, bulgeN, pinchN){
  const tipHalfW = halfW * 0.16; // small rounded tip instead of a sharp point
  ctx.beginPath();
  ctx.moveTo(swayX - halfW, baseY);
  ctx.bezierCurveTo(
    swayX - halfW * (1.08 + bulgeN * 0.14), baseY - height * 0.34,   // full outward bulge (left)
    swayX - halfW * (0.35 + pinchN * 0.12) + tipLean * 0.3, baseY - height * 0.78, // soft waist (left)
    swayX + tipLean - tipHalfW, tipY
  );
  ctx.quadraticCurveTo(swayX + tipLean, tipY - height * 0.03, swayX + tipLean + tipHalfW, tipY); // rounded cap
  ctx.bezierCurveTo(
    swayX + halfW * (0.35 + pinchN * 0.12) + tipLean * 0.3, baseY - height * 0.78, // soft waist (right)
    swayX + halfW * (1.08 + bulgeN * 0.14), baseY - height * 0.34,   // full outward bulge (right)
    swayX + halfW, baseY
  );
  ctx.closePath();
}

function drawKeySpikeFire(cx, cy, color, t, keyWidth){
  const seed = cx * 0.13;
  // Flame base width tracks the key's own width — full-width on a narrow black
  // key, full-width on a wide white key — instead of one fixed size for both.
  const halfW = keyWidth ? keyWidth / 2 : 11 * renderScale;
  const height = halfW * keySpikeFireHeight; // shorter/rounder than a tall candle flame, by default
  const tint = shadeColor(color, 55 * keySpikeColorMix);
  const deep = shadeColor(color, 10 * keySpikeColorMix);
  const bright = shadeColor(color, 85 * keySpikeColorMix);

  const swayX = Math.sin(t * 1.7 + seed) * halfW * 0.1 * keySpikeSway;
  const baseY = 0;

  ctx.save();
  ctx.translate(cx, cy);
  ctx.globalCompositeOperation = "screen";

  // Soft under-glow — the ambient bloom fire casts on the key.
  ctx.save();
  ctx.shadowColor = tint;
  ctx.shadowBlur = 16 * renderScale * keySpikeGlow;
  const halo = ctx.createRadialGradient(swayX, -height * 0.25, 0, swayX, -height * 0.25, halfW * 2.1);
  halo.addColorStop(0, "rgba(255,248,224,0.6)");
  halo.addColorStop(0.5, tint + "50");
  halo.addColorStop(1, "rgba(255,248,224,0)");
  ctx.fillStyle = halo;
  ctx.beginPath();
  ctx.arc(swayX, -height * 0.25, halfW * 2.1, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // Outer tongue: rounder and lower, colored to the note's own color, deeper/darker toward the base.
  {
    const n1 = Math.sin(t * 5.2 + seed) * 0.5 + Math.sin(t * 9.1 + seed * 2.3) * 0.3 + Math.sin(t * 2.6 + seed * 0.6) * 0.2;
    const n2 = Math.sin(t * 4.4 + seed * 1.4) * 0.5 + 0.5;
    const tipLean = swayX + n1 * halfW * 0.4 * keySpikeSway;
    const tipY = -height * (0.9 + n1 * 0.08);
    ctx.save();
    ctx.shadowColor = tint;
    ctx.shadowBlur = 10 * renderScale * keySpikeGlow;
    flameTonguePath(swayX, baseY, halfW, height, tipLean, tipY, n2, (1 - n2) * 0.6);
    const grad = ctx.createLinearGradient(swayX, baseY, swayX, tipY);
    grad.addColorStop(0, deep);
    grad.addColorStop(0.5, tint);
    grad.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.restore();
  }

  // Inner tongue: shorter, narrower, brighter — the hot core of the flame, still in the note's hue.
  {
    const n1 = Math.sin(t * 6.3 + seed * 1.9) * 0.5 + Math.sin(t * 11.0 + seed * 3.1) * 0.3 + Math.sin(t * 3.4 + seed * 1.1) * 0.2;
    const n2 = Math.sin(t * 5.0 + seed * 0.8) * 0.5 + 0.5;
    const iHalfW = halfW * keySpikeFireCoreSize;
    const iHeight = height * Math.min(0.95, keySpikeFireCoreSize + 0.02);
    const tipLean = swayX + n1 * halfW * 0.3 * keySpikeSway;
    const tipY = -iHeight * (0.92 + n1 * 0.08);
    ctx.save();
    ctx.shadowColor = bright;
    ctx.shadowBlur = 8 * renderScale * keySpikeGlow;
    flameTonguePath(swayX, baseY, iHalfW, iHeight, tipLean, tipY, n2, (1 - n2) * 0.6);
    const grad = ctx.createLinearGradient(swayX, baseY, swayX, tipY);
    grad.addColorStop(0, "#fffaf0");
    grad.addColorStop(0.5, bright);
    grad.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.restore();
  }

  // White-hot base where the flame meets the key.
  ctx.save();
  ctx.shadowColor = "#ffffff";
  ctx.shadowBlur = 7 * renderScale * keySpikeGlow;
  const core = ctx.createRadialGradient(swayX, -halfW * 0.1, 0, swayX, -halfW * 0.1, halfW * 0.5);
  core.addColorStop(0, "#ffffff");
  core.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = core;
  ctx.beginPath();
  ctx.arc(swayX, -halfW * 0.1, halfW * 0.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // A few embers drifting up and fading — reinforces the "moving fire" read.
  const embers = Math.round(keySpikeFireEmbers);
  for (let i = 0; i < embers; i++){
    const life = (t * 0.7 + i * (1 / embers) + seed) % 1; // loops 0..1
    const ex = swayX + Math.sin(t * 2.6 + i * 2.1 + seed) * halfW * 0.35 * keySpikeSway;
    const ey = -life * height * 1.1;
    const ealpha = Math.sin(life * Math.PI); // fade in, peak mid-flight, fade out
    if (ealpha <= 0.02) continue;
    ctx.save();
    ctx.globalAlpha = ealpha;
    ctx.shadowColor = bright;
    ctx.shadowBlur = 4 * renderScale * keySpikeGlow;
    ctx.fillStyle = bright;
    ctx.beginPath();
    ctx.arc(ex, ey, 1.2 * renderScale * (1 - life * 0.4), 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  ctx.restore();
}

function drawParticleSwirl(p){
  ctx.save();
  ctx.globalAlpha = p.alpha;
  const col = rainbowMode ? rainbowColor(p.life*1.2 + p.x*0.3) : getParticleBaseColor(p);
  ctx.strokeStyle = col;
  ctx.lineWidth = 1.5 * renderScale;
  ctx.shadowBlur = (particleGlow * 0.5 + (particleBlur ? 2 : 0)) * renderScale;
  ctx.shadowColor = col;
  ctx.beginPath();
  for(let i=0;i<5;i++){
    let angle = p.life*0.5 + i*1.2;
    let x = p.x + Math.cos(angle) * p.radius*3;
    let y = p.y + Math.sin(angle) * p.radius*3;
    ctx.lineTo(x,y);
  }
  ctx.stroke();
  ctx.restore();
}

// Jagged lightning-bolt streak along the particle's velocity direction.
// The zigzag offsets are derived from the particle's own life/position so
// each bolt has a stable-but-unique shape instead of re-randomizing every frame.
function drawParticleBolt(p){
  ctx.save();
  ctx.globalAlpha = p.alpha;
  const col = rainbowMode ? rainbowColor(p.life*1.4 + p.x*0.15) : getParticleBaseColor(p);
  const angle = Math.atan2(p.vy, p.vx) || p.rot || 0;
  ctx.translate(p.x, p.y);
  ctx.rotate(angle);
  ctx.strokeStyle = col;
  ctx.lineWidth = Math.max(1, p.radius * 0.35);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.shadowBlur = (particleGlow + (particleBlur ? 4 : 0)) * renderScale;
  ctx.shadowColor = col;
  const len = p.radius * 3.4;
  const segs = 4;
  ctx.beginPath();
  ctx.moveTo(-len/2, 0);
  for(let i=1;i<=segs;i++){
    const t = i/segs;
    const x = -len/2 + len*t;
    const jitter = hashNoise(p.x*0.7 + i, p.y*0.7, p.life*2 + i) - 0.5;
    const y = (i===segs) ? 0 : jitter * p.radius * 1.4;
    ctx.lineTo(x, y);
  }
  ctx.stroke();
  ctx.restore();
}

// Faceted gem: a rotated polygon with alternating light/dark triangular
// facets, like a cut diamond catching the light.
function drawParticleDiamond(p){
  ctx.save();
  ctx.globalAlpha = p.alpha;
  ctx.translate(p.x, p.y);
  ctx.rotate(p.rot);
  const col = rainbowMode ? rainbowColor(p.life*1.1 + p.x*0.1) : getParticleBaseColor(p);
  const light = shadeColor(col, 55);
  const dark = shadeColor(col, -25);
  const r = p.radius * 1.7;
  const facets = 6;
  ctx.shadowBlur = (particleGlow * 0.7 + (particleBlur ? 3 : 0)) * renderScale;
  ctx.shadowColor = light;
  for(let i=0;i<facets;i++){
    const a0 = (i/facets) * Math.PI*2;
    const a1 = ((i+1)/facets) * Math.PI*2;
    ctx.beginPath();
    ctx.moveTo(0,0);
    ctx.lineTo(Math.cos(a0)*r, Math.sin(a0)*r);
    ctx.lineTo(Math.cos(a1)*r, Math.sin(a1)*r);
    ctx.closePath();
    ctx.fillStyle = (i % 2 === 0) ? light : dark;
    ctx.fill();
  }
  ctx.restore();
}

// Soap-bubble: a thin glassy ring with a bright crescent highlight, so it
// reads as translucent rather than a flat outline like drawParticleRing.
function drawParticleBubble(p){
  ctx.save();
  ctx.globalAlpha = p.alpha * 0.85;
  const col = rainbowMode ? rainbowColor(p.life*0.8 + p.y*0.15) : getParticleBaseColor(p);
  ctx.translate(p.x, p.y);
  ctx.lineWidth = Math.max(0.8, p.radius * 0.12);
  ctx.strokeStyle = col;
  ctx.shadowBlur = (particleGlow * 0.5 + (particleBlur ? 2 : 0)) * renderScale;
  ctx.shadowColor = col;
  ctx.beginPath();
  ctx.arc(0, 0, p.radius, 0, Math.PI*2);
  ctx.stroke();

  // Bright highlight crescent, upper-left of the bubble.
  ctx.globalAlpha = p.alpha * 0.9;
  ctx.strokeStyle = "#ffffff";
  ctx.lineWidth = Math.max(0.6, p.radius * 0.1);
  ctx.beginPath();
  ctx.arc(-p.radius*0.35, -p.radius*0.35, p.radius*0.4, Math.PI*0.9, Math.PI*1.7);
  ctx.stroke();
  ctx.restore();
}

function drawParticleSquare(p){
  ctx.save();
  ctx.globalAlpha = p.alpha;
  ctx.translate(p.x, p.y);
  ctx.rotate(p.rot);
  const col = rainbowMode ? rainbowColor(p.life*1.1 + p.x*0.15) : getParticleBaseColor(p);
  ctx.fillStyle = col;
  ctx.shadowBlur = (particleGlow * 0.8 + (particleBlur ? 3 : 0)) * renderScale;
  ctx.shadowColor = col;
  const s = p.radius * 1.6;
  ctx.fillRect(-s/2, -s/2, s, s);
  ctx.restore();
}

function drawParticle(p){
  switch(p.type){
    case "orb": drawParticleOrb(p); break;
    case "ember": drawParticleEmber(p); break;
    case "spark": drawParticleSpark(p); break;
    case "comet": drawParticleComet(p); break;
    case "ring": drawParticleRing(p); break;
    case "flake": drawParticleFlake(p); break;
    case "spikes": drawParticleSpikes(p); break;
    case "star": drawParticleStar(p); break;
    case "swirl": drawParticleSwirl(p); break;
    case "square": drawParticleSquare(p); break;
    case "bolt": drawParticleBolt(p); break;
    case "diamond": drawParticleDiamond(p); break;
    case "bubble": drawParticleBubble(p); break;
    case "smoke": drawParticleSmoke(p); break;
  }
}

// Particle-vs-particle collisions via spatial hash grid to stay cheap at high counts.
function resolveParticleCollisions(list){
  if (list.length < 2) return;
  const cellSize = Math.max(8, 40 * renderScale);
  const grid = new Map();
  for (let i = 0; i < list.length; i++) {
    const p = list[i];
    const key = ((p.x / cellSize) | 0) + ":" + ((p.y / cellSize) | 0);
    let bucket = grid.get(key);
    if (!bucket) { bucket = []; grid.set(key, bucket); }
    bucket.push(i);
  }
  for (let i = 0; i < list.length; i++) {
    const p = list[i];
    const cx = (p.x / cellSize) | 0;
    const cy = (p.y / cellSize) | 0;
    for (let ox = -1; ox <= 1; ox++) {
      for (let oy = -1; oy <= 1; oy++) {
        const bucket = grid.get((cx + ox) + ":" + (cy + oy));
        if (!bucket) continue;
        for (let bi = 0; bi < bucket.length; bi++) {
          const j = bucket[bi];
          if (j <= i) continue; // resolve each pair exactly once
          const q = list[j];
          const dx = q.x - p.x, dy = q.y - p.y;
          const minDist = (p.radius + q.radius) * 0.9;
          const distSq = dx * dx + dy * dy;
          if (distSq > 0 && distSq < minDist * minDist) {
            const dist = Math.sqrt(distSq);
            const overlap = (minDist - dist) / dist;
            const pushX = dx * overlap * 0.5;
            const pushY = dy * overlap * 0.5;
            p.x -= pushX; p.y -= pushY;
            q.x += pushX; q.y += pushY;
            p.baseX -= pushX; p.baseY -= pushY;
            q.baseX += pushX; q.baseY += pushY;
            p.vx -= pushX * 0.06; p.vy -= pushY * 0.06;
            q.vx += pushX * 0.06; q.vy += pushY * 0.06;
          }
        }
      }
    }
  }
}

function spawnParticles(x, y, color, spawnWidth = 0, color2 = null, noteVelocity = 1) {
  if(disableParticles) return;
  if(lagDisablerEnabled && particles.length > maxParticles) return;

  // Hard safety ceiling: no matter what particleAmount ends up being (a
  // future bug, a corrupted saved value, etc.) this loop can never spawn
  // more than 500 particles in one call and freeze the tab.
  const spawnCount = Math.min(500, Math.max(0, particleAmount | 0));

  // Response blends flat speed with velocity-scaled speed (0% ignores velocity, 100% tracks it directly).
  const respT = particleVelocityResponse / 100;
  const velocityFactor = (1 - respT) + respT * Math.max(0.15, Math.min(1, noteVelocity));

  for (let i = 0; i < spawnCount; i++) {
    // Emitter Size: scatter the spawn point itself over a small area instead
    // of a single line, so particles look like they're coming from a puff/
    // cloud rather than a thin seam.
    const emitScatter = particleEmitterSize * renderScale;
    const px = (spawnWidth > 0 ? x + Math.random() * spawnWidth : x) + (Math.random() - 0.5) * emitScatter;
    const py = y + (Math.random() - 0.5) * emitScatter * 0.4;

    // Velocity direction: base straight up/down, widened by Spread (0% =
    // perfectly vertical, 100% = a full ±90° cone), then jittered a bit
    // further so it doesn't look mechanically uniform.
    const spreadRad = (particleVelocitySpread / 100) * (Math.PI / 2);
    const dirAngle = (Math.random() - 0.5) * 2 * spreadRad;
    const baseUp = particlesUp ? -1 : 1;

    // Velocity magnitude: base speed, randomized by Random%, then scaled by
    // the Response blend computed above.
    const randT = particleVelocityRandom / 100;
    const speedJitter = 1 + (Math.random() * 2 - 1) * randT;
    const speedMag = particleSpeed * 1.2 * renderScale * speedJitter * velocityFactor;

    const vx = Math.sin(dirAngle) * speedMag * particleSideways;
    const vy = Math.cos(dirAngle) * speedMag * baseUp;

    // Life: base lifetime, randomized by Life Random% (0% = every particle
    // lives exactly particleLifetime frames, 100% = the old wide 30-100% spread).
    const lifeRandT = particleLifeRandom / 100;
    const life = particleLifetime * (1 - lifeRandT * 0.7) + Math.random() * particleLifetime * lifeRandT * 0.7;

    // Size: base radius, randomized by Size Random% — scales the jitter
    // range itself instead of always adding a fixed amount, so a low Size
    // with 0% random gives genuinely tiny, uniform particles.
    const sizeRandT = particleSizeRandom / 100;
    const radius = (particleSize * 1.6 + Math.random() * particleSize * 1.45 * sizeRandT) * renderScale;

    let base = {
      x: px,
      y: py,
      vx,
      vy,
      alpha: Math.min(1, particleAlpha + Math.random()*0.15 + 0.1),
      color: color,
      color2: color2,
      radius,
      life,
      type: particleType,
      rot: Math.random()*Math.PI*2,
      baseX: px,
      baseY: py,
      spawnY: py,
      helixPhase: (i % 2 === 0) ? 0 : Math.PI,
      helixAngle: 0,
      helixRadius: 0,
      // Half the key's width — the helix below swings out to ±this, so a
      // full turn spans edge-to-edge across the actual key that was
      // pressed, instead of an arbitrary fixed pixel radius.
      helixMaxRadius: spawnWidth > 0 ? (spawnWidth / 2) : (particleSize * 8 * renderScale),
      lifeMax: 0
    };
    base.lifeMax = base.life;
    particles.push(base);
  }
}

const STAFF_NOTE_LETTERS = ["C","C","D","D","E","F","F","G","G","A","A","B"];
const STAFF_IS_SHARP     = [false,true,false,true,false,false,true,false,true,false,true,false];
const LETTER_STEP = {C:0, D:1, E:2, F:3, G:4, A:5, B:6};

const BEATS_PER_MEASURE = 4;

const DURATION_TABLE = [
  { beats: 4,     headOpen: true,  stem: false, flags: 0, dotted: false },
  { beats: 3,     headOpen: true,  stem: true,  flags: 0, dotted: true  },
  { beats: 2,     headOpen: true,  stem: true,  flags: 0, dotted: false },
  { beats: 1.5,   headOpen: false, stem: true,  flags: 0, dotted: true  },
  { beats: 1,     headOpen: false, stem: true,  flags: 0, dotted: false },
  { beats: 0.75,  headOpen: false, stem: true,  flags: 1, dotted: true  },
  { beats: 0.5,   headOpen: false, stem: true,  flags: 1, dotted: false },
  { beats: 0.375, headOpen: false, stem: true,  flags: 2, dotted: true  },
  { beats: 0.25,  headOpen: false, stem: true,  flags: 2, dotted: false }
];

function classifyDuration(beats){
  const b = Math.max(0.2, beats);
  let best = DURATION_TABLE[DURATION_TABLE.length - 1];
  let bestDiff = Infinity;
  for (const d of DURATION_TABLE) {
    const diff = Math.abs(Math.log(b) - Math.log(d.beats));
    if (diff < bestDiff) { bestDiff = diff; best = d; }
  }
  return best;
}

function midiToStaffStep(midi){
  const semitone = ((midi % 12) + 12) % 12;
  const octave = Math.floor(midi / 12) - 1;
  const letter = STAFF_NOTE_LETTERS[semitone];
  return octave * 7 + LETTER_STEP[letter];
}

function drawStaffLines(cx, topY, staffGap, letterAtBottomStep){
  ctx.save();
  ctx.strokeStyle = "rgba(234,231,223,0.5)";
  ctx.lineWidth = 1.2 * renderScale;
  for(let i=0;i<5;i++){
    const y = topY + i * staffGap;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(canvas.width, y);
    ctx.stroke();
  }
  ctx.restore();
}

function drawNoteFlags(x, stemEndY, count, stemUp, headR, staffGap){
  ctx.save();
  ctx.fillStyle = ctx.strokeStyle;
  const dir = stemUp ? 1 : -1;
  const vDir = stemUp ? 1 : -1;
  const stepY = staffGap * 0.85 * vDir;
  for (let i = 0; i < count; i++) {
    const sy = stemEndY + i * stepY;
    const tipY = sy + headR * 3.0 * vDir;
    ctx.beginPath();
    ctx.moveTo(x, sy);
    ctx.quadraticCurveTo(
      x + dir * headR * 2.6, sy + headR * 1.3 * vDir,
      x + dir * headR * 1.0, tipY
    );
    ctx.quadraticCurveTo(
      x + dir * headR * 0.5, sy + headR * 1.7 * vDir,
      x, sy + headR * 0.6 * vDir
    );
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

function drawSheetMusicView(curT){
  const startMidi = firstMidi + keyOffset;
  const endMidi = startMidi + visibleKeysCount - 1;

  const staffGap = 16 * renderScale;
  const staffH = staffGap * 4;
  const staveSpacing = staffGap * 6;
  const totalBlockH = staffH * 2 + staveSpacing;
  const blockStartY = Math.max(50 * renderScale, (canvas.height - totalBlockH) / 2);
  const trebleTopY = blockStartY;
  const bassTopY = blockStartY + staffH + staveSpacing;

  const trebleBottomStep = midiToStaffStep(64);
  const bassTopStep = midiToStaffStep(57);

  drawStaffLines(0, trebleTopY, staffGap);
  drawStaffLines(0, bassTopY, staffGap);

  ctx.save();
  ctx.strokeStyle = "rgba(234,231,223,0.4)";
  ctx.fillStyle = "rgba(234,231,223,0.4)";
  ctx.lineWidth = 1.2 * renderScale;
  const braceX = 10 * renderScale;
  const braceTop = trebleTopY;
  const braceBottom = bassTopY + staffH;
  const braceMid = (braceTop + braceBottom) / 2;
  const braceBulge = 9 * renderScale;
  ctx.beginPath();
  ctx.moveTo(braceX, braceTop);
  ctx.quadraticCurveTo(braceX - braceBulge, braceTop + (braceMid - braceTop) * 0.5, braceX - braceBulge * 1.3, braceMid);
  ctx.quadraticCurveTo(braceX - braceBulge, braceMid + (braceBottom - braceMid) * 0.5, braceX, braceBottom);
  ctx.stroke();
  ctx.restore();

  ctx.save();
  ctx.fillStyle = "rgba(234,231,223,0.55)";
  ctx.font = `bold ${Math.round(staffGap*3.2)}px serif`;
  ctx.textBaseline = "middle";
  ctx.fillText("𝄞", 20 * renderScale, trebleTopY + staffGap*2);
  ctx.fillText("𝄢", 20 * renderScale, bassTopY + staffGap*1.6);
  ctx.restore();

  ctx.save();
  ctx.fillStyle = "rgba(234,231,223,0.6)";
  ctx.font = `bold ${Math.round(staffGap*1.7)}px serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const tsX = 54 * renderScale;
  ctx.fillText(String(BEATS_PER_MEASURE), tsX, trebleTopY + staffGap*1.1);
  ctx.fillText("4", tsX, trebleTopY + staffGap*2.9);
  ctx.fillText(String(BEATS_PER_MEASURE), tsX, bassTopY + staffGap*1.1);
  ctx.fillText("4", tsX, bassTopY + staffGap*2.9);
  ctx.restore();

  const playheadX = canvas.width * 0.26;
  ctx.save();
  ctx.strokeStyle = "rgba(79,125,224,0.85)";
  ctx.lineWidth = 2.5 * renderScale;
  ctx.shadowColor = "rgba(79,125,224,0.8)";
  ctx.shadowBlur = 10 * renderScale;
  ctx.beginPath();
  ctx.moveTo(playheadX, trebleTopY - staffGap*3);
  ctx.lineTo(playheadX, bassTopY + staffH + staffGap*3);
  ctx.stroke();
  ctx.restore();

  const pxPerSec = 90 * noteSpeed * renderScale;
  const headR = staffGap * 0.42;

  const beatSec = 60 / Math.max(1, tempoValue);
  const measureSec = beatSec * BEATS_PER_MEASURE;
  const barTopY = trebleTopY;
  const barBottomY = bassTopY + staffH;
  const tLeft = curT - playheadX / pxPerSec;
  const tRight = curT + (canvas.width - playheadX) / pxPerSec;
  const mStart = Math.max(0, Math.floor(tLeft / measureSec));
  const mEnd = Math.ceil(tRight / measureSec);
  ctx.save();
  ctx.strokeStyle = "rgba(234,231,223,0.3)";
  ctx.lineWidth = 1.2 * renderScale;
  for (let m = mStart; m <= mEnd; m++) {
    const barT = m * measureSec;
    const bx = playheadX + (barT - curT) * pxPerSec;
    if (bx < -5 || bx > canvas.width + 5) continue;
    ctx.beginPath();
    ctx.moveTo(bx, barTopY);
    ctx.lineTo(bx, barBottomY);
    ctx.stroke();
  }
  ctx.restore();

  for(const n of notes){
    if (n.midi < startMidi || n.midi > endMidi) continue;
    const effDur = Math.max(n.dur, MIN_NOTE_DUR);
    const noteStartT = n.t0 + noteDelay;
    const x = playheadX + (noteStartT - curT) * pxPerSec;
    if (x < -40 || x > canvas.width + 40) continue;

    const step = midiToStaffStep(n.midi);
    const useTreble = (handTracks.length === 2)
      ? (n.track === handTracks[0])
      : (n.midi >= 60);
    const refStep = useTreble ? trebleBottomStep : bassTopStep;
    const refY = useTreble ? (trebleTopY + staffGap*4) : bassTopY;
    const y = refY - (step - refStep) * (staffGap / 2);

    const isActive = curT >= noteStartT && curT <= noteStartT + effDur;
    const trCol = trackColors[n.track % trackColors.length] || defaultTrackColors[n.track % defaultTrackColors.length];
    let color = nightMode ? shadeColor(trCol, 15) : trCol;
    if (rainbowMode) color = rainbowColor(n.midi * 12 + curT * 20 + n.track * 48);

    ctx.save();
    ctx.strokeStyle = "rgba(234,231,223,0.5)";
    ctx.lineWidth = 1.2 * renderScale;
    const staffTopY = useTreble ? trebleTopY : bassTopY;
    const staffBottomY = staffTopY + staffGap*4;
    if (y < staffTopY - 0.5) {
      for (let ly = staffTopY - staffGap; ly >= y - staffGap*0.5; ly -= staffGap) {
        ctx.beginPath(); ctx.moveTo(x - headR*1.6, ly); ctx.lineTo(x + headR*1.6, ly); ctx.stroke();
      }
    } else if (y > staffBottomY + 0.5) {
      for (let ly = staffBottomY + staffGap; ly <= y + staffGap*0.5; ly += staffGap) {
        ctx.beginPath(); ctx.moveTo(x - headR*1.6, ly); ctx.lineTo(x + headR*1.6, ly); ctx.stroke();
      }
    }
    ctx.restore();

    const beats = effDur / beatSec;
    const dur = classifyDuration(beats);

    ctx.save();
    ctx.globalAlpha = isActive ? 1 : 0.7;
    const headColor = isActive ? shadeColor(color, 30) : color;
    ctx.shadowColor = color;
    ctx.shadowBlur = (isActive ? 15 : 4) * renderScale;

    const rot = -0.32;
    ctx.beginPath();
    ctx.ellipse(x, y, headR * 1.18, headR, rot, 0, Math.PI*2);
    if (dur.headOpen) {
      ctx.fillStyle = bgColor;
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.strokeStyle = headColor;
      ctx.lineWidth = 2 * renderScale;
      ctx.stroke();
    } else {
      const sheenDx = Math.cos(rot - 0.9) * headR * 0.55;
      const sheenDy = Math.sin(rot - 0.9) * headR * 0.55;
      const grad = ctx.createRadialGradient(
        x - sheenDx, y - sheenDy, headR * 0.15,
        x, y, headR * 1.5
      );
      grad.addColorStop(0, shadeColor(headColor, 55));
      grad.addColorStop(0.55, headColor);
      grad.addColorStop(1, shadeColor(headColor, -25));
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.strokeStyle = shadeColor(headColor, -35);
      ctx.lineWidth = 1 * renderScale;
      ctx.stroke();
    }

    const strokeColor = headColor;
    const stemUp = y > (staffTopY + staffGap*2);
    let stemEndY = y;

    if (dur.stem) {
      ctx.shadowBlur = 0;
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = 1.7 * renderScale;
      ctx.lineCap = "round";
      ctx.beginPath();
      if (stemUp) {
        stemEndY = y - staffGap*3.2;
        ctx.moveTo(x + headR * 0.98, y - headR*0.15);
        ctx.lineTo(x + headR * 0.98, stemEndY);
      } else {
        stemEndY = y + staffGap*3.2;
        ctx.moveTo(x - headR * 0.98, y + headR*0.15);
        ctx.lineTo(x - headR * 0.98, stemEndY);
      }
      ctx.stroke();
      ctx.lineCap = "butt";

      if (dur.flags > 0) {
        drawNoteFlags(stemUp ? x + headR : x - headR, stemEndY, dur.flags, stemUp, headR, staffGap);
      }
    }

    if (dur.dotted) {
      ctx.shadowBlur = 0;
      ctx.fillStyle = strokeColor;
      ctx.beginPath();
      ctx.arc(x + headR*2.4, y - staffGap*0.18, headR*0.28, 0, Math.PI*2);
      ctx.fill();
    }

    const semitone = ((n.midi % 12) + 12) % 12;
    if (STAFF_IS_SHARP[semitone]) {
      ctx.shadowBlur = 0;
      ctx.font = `bold ${Math.round(staffGap*1.3)}px serif`;
      ctx.fillStyle = strokeColor;
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillText("♯", x - headR*1.8, y);
    }
    ctx.restore();
  }
}

// Cheap whole-frame bloom: downsample the already-drawn canvas onto a
// small offscreen buffer (the downsample itself acts as a soft blur),
// optionally blur it a touch more, then paint it back over the full-size
// canvas with additive ("lighter") blending. This makes bright neon areas
// (active notes, saber, particles) visibly spill light onto their
// surroundings instead of having a hard-edged glow, without the cost of a
// real per-pixel gaussian blur pass at full resolution every frame.
let bloomCanvas = null, bloomCtx = null;
function ensureBloomCanvas(w, h){
  if (!bloomCanvas) { bloomCanvas = document.createElement('canvas'); bloomCtx = bloomCanvas.getContext('2d'); if (bpFastFx) bpDisableFx(bloomCtx); }
  if (bloomCanvas.width !== w || bloomCanvas.height !== h) { bloomCanvas.width = w; bloomCanvas.height = h; }
}
function drawBloom(){
  if (!bloomEnabled || bloomStrength <= 0) return;
  if (canvas.width < 2 || canvas.height < 2) return;
  const bw = Math.max(1, Math.round(canvas.width * 0.25));
  const bh = Math.max(1, Math.round(canvas.height * 0.25));
  try {
    ensureBloomCanvas(bw, bh);
    bloomCtx.clearRect(0, 0, bw, bh);
    if ('filter' in bloomCtx) bloomCtx.filter = 'blur(2px)';
    bloomCtx.drawImage(canvas, 0, 0, bw, bh);
    if ('filter' in bloomCtx) bloomCtx.filter = 'none';

    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = Math.min(1, bloomStrength);
    ctx.drawImage(bloomCanvas, 0, 0, bw, bh, 0, 0, canvas.width, canvas.height);
    ctx.restore();
  } catch (err) {
    // e.g. a tainted canvas from a cross-origin background image/video —
    // never let bloom crash the render loop, just skip this frame's pass.
    console.warn('Bloom pass failed, skipping:', err);
  }
}

// Darkens the corners/edges of the frame so bright falling notes don't end
// abruptly against flat, empty black — a soft radial falloff toward the
// edges, drawn as the very last thing each frame (on top of notes,
// particles, piano and watermark) so it reads as a consistent lighting
// vignette over the whole composition rather than just the background.
function drawVignette(){
  if (!vignetteEnabled || vignetteStrength <= 0) return;
  const w = canvas.width, h = canvas.height;
  const cx = w / 2, cy = h / 2;
  // Outer radius reaches just past the farthest corner so the very edge is
  // fully covered; inner radius (where the darkening starts) scales with
  // strength — a stronger vignette starts closing in earlier.
  const outerR = Math.sqrt(cx * cx + cy * cy);
  const innerR = outerR * (0.95 - vignetteStrength * 0.35);
  ctx.save();
  const g = ctx.createRadialGradient(cx, cy, Math.max(0, innerR), cx, cy, outerR);
  g.addColorStop(0, "rgba(0,0,0,0)");
  g.addColorStop(1, `rgba(0,0,0,${Math.min(1, vignetteStrength)})`);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  ctx.restore();
}

// ---- TRYB "FAST FX" na czas eksportu: wyłącza shadowBlur / shadowColor / filter:blur() ----
// Zamiast edytować kilkadziesiąt miejsc z `ctx.shadowBlur = ...`, na instancji ctx (i bloomCtx)
// przykrywamy te trzy właściwości własnymi akcesorami: shadowBlur i shadowColor ignorują
// zapis (domyślny cień jest przezroczysty, więc nic się nie rysuje), a filter ignoruje tylko
// wartości z blur() — filtry kolorystyczne (saturate/brightness) zostają. `ctx.reset()` w pętli
// eksportu tego nie zrywa, bo to własności obiektu, nie stan rysowania.
// Ustaw BP_EXPORT_DISABLE_SHADOWS = false, żeby eksport wyglądał jak podgląd (ale wolniej).
const BP_EXPORT_DISABLE_SHADOWS = false; // false = eksport ma ten sam glow (shadowBlur) co podglad; true = szybciej, ale bez poswiaty
let bpFastFx = false;
const _bpNativeFilter = Object.getOwnPropertyDescriptor(CanvasRenderingContext2D.prototype, 'filter');
function bpDisableFx(c){
  if (!c) return;
  Object.defineProperty(c, 'shadowBlur',  { configurable: true, get(){ return 0; }, set(v){} });
  Object.defineProperty(c, 'shadowColor', { configurable: true, get(){ return 'rgba(0, 0, 0, 0)'; }, set(v){} });
  if (_bpNativeFilter && _bpNativeFilter.get && _bpNativeFilter.set) {
    Object.defineProperty(c, 'filter', {
      configurable: true,
      get(){ return _bpNativeFilter.get.call(this); },
      set(v){ if (typeof v === 'string' && v.indexOf('blur') !== -1) return; _bpNativeFilter.set.call(this, v); }
    });
  }
}
function bpRestoreFx(c){
  if (!c) return;
  delete c.shadowBlur; delete c.shadowColor; delete c.filter;
}
function setFastFx(on){
  bpFastFx = !!on && BP_EXPORT_DISABLE_SHADOWS;
  if (bpFastFx) { bpDisableFx(ctx); bpDisableFx(bloomCtx); }
  else          { bpRestoreFx(ctx); bpRestoreFx(bloomCtx); }
}

// ---- Okno widocznych nut (zamiast przeglądania CAŁEJ tablicy `notes` w każdej klatce) ----
// `notes` jest posortowane po t0 (loadMidiFile). Nuta może być widoczna/aktywna tylko jeśli
//   t0 + noteDelay <= curT + pianoY/k           (nie jest jeszcze nad górną krawędzią ekranu)
//   t0 + noteDelay >= curT - maxDur - minH/k    (nie przeleciała już przez klawiaturę)
// gdzie k = px/s. Dwa wyszukiwania binarne dają [lo, hi) — to nadzbiór, a dokładne testy
// (isActiveNote, y+h<0 itd.) zostają w pętli bez zmian, więc obraz jest identyczny.
let _noteWinNotesRef = null, _noteWinLen = -1, _noteWinMaxDur = 0;
const _noteWinOut = [0, 0];
function getVisibleNoteRange(curT){
  const len = notes.length;
  if (_noteWinNotesRef !== notes || _noteWinLen !== len) {
    _noteWinNotesRef = notes; _noteWinLen = len;
    let m = MIN_NOTE_DUR;
    for (let i = 0; i < len; i++) { const d = notes[i].dur; if (d > m) m = d; }
    _noteWinMaxDur = m;
  }
  const k = waterfallScale * noteSpeed * renderScale;
  if (!(k > 0) || len === 0) { _noteWinOut[0] = 0; _noteWinOut[1] = len; return _noteWinOut; }
  // falling: notes still above the screen are visible (t0 up to pianoY/k in the future); rising: a note only exists
  // once it was played (t0 <= now) and stays until its bottom edge has left through the top of the screen
  const tHi = notesUp ? curT - noteDelay + 0.05 : curT - noteDelay + pianoY / k + 0.5;
  const tLo = notesUp ? curT - noteDelay - pianoY / k - _noteWinMaxDur - (MIN_NOTE_HEIGHT_PX * renderScale) / k - 0.5
                      : curT - noteDelay - _noteWinMaxDur - (MIN_NOTE_HEIGHT_PX * renderScale) / k - 0.5;
  // lower_bound: pierwszy indeks z t0 >= tLo
  let a = 0, b = len;
  while (a < b) { const mid = (a + b) >> 1; if (notes[mid].t0 < tLo) a = mid + 1; else b = mid; }
  const lo = a;
  // upper_bound: pierwszy indeks z t0 > tHi
  a = lo; b = len;
  while (a < b) { const mid = (a + b) >> 1; if (notes[mid].t0 <= tHi) a = mid + 1; else b = mid; }
  _noteWinOut[0] = lo; _noteWinOut[1] = a;
  return _noteWinOut;
}

// Pomiar faz drawWaterfall (czas CPU wywołań; praca GPU wychodzi zwykle przy getImageData).
const bpProf = { n: 0, notes: 0, rest: 0, comp3d: 0, hands: 0, post: 0 };


// Czyści stan "na żywo" (QWERTY / MIDI / płomienie klawiszy), który mógłby wyciec do pierwszej klatki eksportu
// jako losowo wciśnięte klawisze (np. zablokowany klawisz po wpisywaniu liczb w polach ustawień renderu).
function resetLiveStateForRender(){
  try { qwertyReleaseAll(); } catch (e) {}
  try { qwertyLiveNotes = []; } catch (e) {}
  try { qwertyPhysicallyHeld.clear(); } catch (e) {}
  try { keySpikeFades.clear(); } catch (e) {}
  activeNotesNow.clear();
}

// Key release before a re-strike: when another note of the SAME pitch is about to land on the keyboard, the
// key is shown as released for the last KEY_RELEASE_GAP seconds of the older note. Without it the key kept
// the colour of the old (e.g. green) note while the new (blue) one was already touching it.
const KEY_RELEASE_GAP = 0.06;
let _nxCacheRef = null, _nxCacheLen = -1;
function ensureNextSameStart(){
  try { _ensureNextSameStart(); } catch (e) { _nxCacheRef = notes; _nxCacheLen = notes.length; console.warn("next-same-pitch table failed:", e); }
}
function _ensureNextSameStart(){
  if (_nxCacheRef === notes && _nxCacheLen === notes.length) return;
  const nextByMidi = new Map();
  const order = notes.map((n, i) => i).sort((a, b) => (notes[b].t0 - notes[a].t0) || (b - a));   // latest first
  for (const i of order) {
    const n = notes[i];
    const nx = nextByMidi.get(n.midi);
    n._nx = (nx !== undefined && nx > n.t0 + 1e-6) ? nx : Infinity;
    if (nx === undefined || n.t0 < nx) nextByMidi.set(n.midi, n.t0);
  }
  _nxCacheRef = notes; _nxCacheLen = notes.length;
}

function drawWaterfall(curT, dt = 1/60){
  const _pT0 = performance.now();
  activeNotesNow.clear();
  refractFrameCounter++;

  ctx.save();
  ctx.globalAlpha = 1;
  ctx.fillStyle = bgColor;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  try {
    if (bgVideo) { syncBgVideoLive(); drawBackgroundVideo(); }
    else if (bgImage) drawBackgroundImage();
  } catch (err) {
    // Never let a background-video/WebGL failure blank out the whole
    // scene — fall back to plain bgColor and disable the GL path so we
    // don't keep re-throwing every frame.
    console.warn('Background draw failed, disabling WebGL background path:', err);
    bgGLAvailable = false;
  }
  ctx.restore();

  // 3D piano view: keep the background aside (drawn flat behind the 3D scene) and
  // start the notes/effects layer from a transparent canvas.
  const use3D = view3DActive();
  const backdrop3D = use3D && !!(bgVideo || bgImage);
  if (use3D) {
    if (backdrop3D) {
      if (bg3DCanvas.width !== canvas.width || bg3DCanvas.height !== canvas.height) {
        bg3DCanvas.width = canvas.width; bg3DCanvas.height = canvas.height;
      }
      bg3DCtx.clearRect(0, 0, bg3DCanvas.width, bg3DCanvas.height);
      bg3DCtx.drawImage(canvas, 0, 0);
    }
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }

  if (sheetMusicMode) {
    drawSheetMusicView(curT);
    drawWatermark(curT);
    drawBloom();
    drawVignette();
    return;
  }

  const startMidi = firstMidi + keyOffset;
  const endMidi = startMidi + visibleKeysCount - 1;

  // Extra visual effects behind the notes (aurora, stars) - fx.js
  try { if (window.BPFX) BPFX.back(ctx, canvas.width, canvas.height, curT, pianoY, renderScale); }
  catch (e) { if (!window._bpfxWarned) { window._bpfxWarned = true; console.warn("BPFX.back failed:", e); } }

  let _activeNotes = 0;
  ensureNextSameStart();
  const _rng = getVisibleNoteRange(curT);
  for(let _ni = _rng[0], _nEnd = _rng[1]; _ni < _nEnd; _ni++){
    const n = notes[_ni];
    if (n.midi < startMidi || n.midi > endMidi) continue;

    const kFull = keyMap[n.midi - firstMidi];
    const isBlackKey = kFull.type === "black";
    const localObj = keyByMidi.get(n.midi);
    if (!localObj) continue;

    let x = localObj.localWIdx * whiteW;
    let w = whiteW - 2;
    if(isBlackKey) {
      x += whiteW - blackW / 2 + blackKeyShift(kFull.note);
      w = blackW;
    }

    const effDur = Math.max(n.dur, MIN_NOTE_DUR);
    let h = Math.max(MIN_NOTE_HEIGHT_PX * renderScale, effDur * waterfallScale * noteSpeed * renderScale);
    let y = pianoY - h - (n.t0 + noteDelay - curT) * waterfallScale * noteSpeed * renderScale;
    const isActiveNote = curT >= n.t0 + noteDelay && curT <= (n.t0 + effDur + noteDelay);
    // Kolor klawisza = kolor nuty, którą gracz widzi przy klawiaturze. Rejestrujemy go TUTAJ (przed
    // jakimkolwiek `continue`), bo wcześniej bardzo krótka/przycięta nuta była pomijana i klawisz
    // dostawał kolor innej, nakładającej się nuty. Przy tej samej wysokości wygrywa nuta, która wystartowała
    // później (większe t0; `_olderThanPrev` poniżej) — to ta, którą gracz widzi na wierzchu. Klawisz ma jeden kolor,
    // więc dwie ścieżki grające ten sam dźwięk naraz nie mogą pokazać obu kolorów.
    if (isActiveNote) {
      const _kCol = noteBaseKeyColor(n, isBlackKey, curT);
      // Cicha nuta w trybie „ghost" jest rysowana jako blady szary pasek, więc nie może przemalować klawisza
      // na kolor swojej ścieżki, gdy ta sama wysokość gra jednocześnie zwykła (widoczna) nuta.
      const _ghostN = ghostNotes && n.velocity < 0.25;
      const _prevAct = activeNotesNow.get(n.midi);
      const _toNext = n._nx + noteDelay - curT;                       // time until the next same-pitch note lands
      const _releasing = _toNext > 0 && _toNext < KEY_RELEASE_GAP;     // ...it is about to: let the key come up first
      const _olderThanPrev = _prevAct && !_prevAct.live && (n.t0 < _prevAct.t0 - 1e-6);
      // With the hands on, a key goes down only while a fingertip really presses it (window.HANDS_PRESSED, hands3d.js): a note
      // the hand has not reached yet is heard (audio is scheduled separately) but its key does not light up.
      const _hp = window.HANDS_PRESSED, _handsOk = !(_hp instanceof Map) || _hp.has(n.midi);
      if (!(_ghostN && _prevAct && !_prevAct.ghost) && !_olderThanPrev && !_releasing && _handsOk) {
        activeNotesNow.set(n.midi, { track:n.track, color:_kCol, grad2:noteKeyGradient2(n), isBlack:isBlackKey, localObj, midi:n.midi, velocity: n.velocity, t0: n.t0, ghost: _ghostN });
      }
    }
    if (notesUp) {
      // Rising notes: the bar starts at the keyboard when the key goes down, its top edge climbs while the key is held
      // (so the bar grows out of the key) and, once the key is released, the whole bar lifts off and keeps rising.
      const _S = waterfallScale * noteSpeed * renderScale, _T0 = n.t0 + noteDelay, _T1 = n.t0 + effDur + noteDelay;
      if (curT < _T0) continue;                                         // not played yet: nothing to show
      const _top = pianoY - (curT - _T0) * _S;
      const _bot = pianoY - Math.max(0, curT - _T1) * _S;
      h = Math.max(MIN_NOTE_HEIGHT_PX * renderScale, _bot - _top);
      y = _bot - h;
    }
    // Skip fully off-screen notes, but never skip an active note even if its bar has shrunk near the keyboard.
    if (!isActiveNote && (y + h < 0 || (!notesUp && y > pianoY - 12))) continue;
    // Never let the bar's bottom edge cross into the keybed. Normally the
    // opaque piano image painted afterwards hides that overlap, but on
    // translucent keyboard styles (e.g. Crystal glass) the piano lets the
    // canvas underneath show through, so the note bar visibly "flies into"
    // the keys instead of stopping at their top edge. Clip it here instead
    // of relying on the piano being opaque.
    if (y + h > pianoY) h = Math.max(0, pianoY - y);
    if (h <= 0 || !(w > 0)) continue;

    let trCol = trackColors[n.track % trackColors.length] || defaultTrackColors[n.track % defaultTrackColors.length];
    let color = isBlackKey
      ? shadeColor(trCol, nightMode ? -42 : -22)
      : nightMode ? shadeColor(trCol, 15) : trCol;
    if(rainbowMode) color = rainbowColor(n.midi * 12 + curT * 20 + n.track * 48);

    let ghost = ghostNotes && n.velocity < 0.25;

    ctx.globalAlpha = ghost ? 0.3 : 1.0;

    const rad = Math.max(0, Math.min(w / 2, h / 2, waterfallRadius * renderScale));

    if (!ghost) {
      if (noteGlowShadowEnabled) drawNoteGlowShadow(ctx, x, y, w, h, rad, color);
      ctx.save();
      const glowBrightness = isActiveNote ? 50 : 18;
      const glowBlur = (isActiveNote ? 14 : (lagDisablerEnabled ? 0 : 8)) * sceneGlowStrength;
      const brightColor = shadeColor(color, glowBrightness);
      ctx.shadowColor = shadeColor(color, glowBrightness + 20);
      ctx.shadowBlur = glowBlur * renderScale;
      if(trackGradientEnabled[n.track]){
        const gradColor2 = trackGradientColor2[n.track] || brightColor;
        fillNoteShape(ctx, x, y, w, h, rad, brightColor, buildTwoColorGradient(ctx, x, brightColor, gradColor2, 0, pianoY));
      } else {
        fillNoteShape(ctx, x, y, w, h, rad, brightColor);
      }
      ctx.restore();
    } else {
      fillNoteShape(ctx, x, y, w, h, rad, "#bbbbbb");
    }

    if(!ghost && noteTextureStyle === "refract"){
      const refractGradColor2 = trackGradientEnabled[n.track] ? (trackGradientColor2[n.track] || null) : null;
      drawRefractNoteTexture(ctx, x, y, w, h, rad, color, 1.0, n.midi, refractGradColor2);
    } else if(noteTextureStyle === "custom") {
      if(!ghost) drawCustomNoteTexture(ctx, x, y, w, h, rad, n.midi);
    } else {
      const noteTexturePattern = !ghost ? getNoteTexturePattern(noteTextureStyle) : null;
      if(noteTexturePattern){
        ctx.save();
        ctx.globalAlpha = noteTextureStyle === "vfx" ? 0.6 : 0.35;
        ctx.fillStyle = noteTexturePattern;
        traceNoteShapePath(ctx, x, y, w, h, rad);
        ctx.clip();
        ctx.fillRect(x, y, w, h);
        ctx.restore();
      }
    }

    // Outline: gradient top-to-bottom matching the note's own fill colors
    // (brightColor at top, the track's gradient color at bottom when
    // "Gradient" is enabled), just brightened — so the outline reads as
    // part of the note rather than a flat single-color ring.
    if (noteOutlineWidth > 0) {
      ctx.save();
      ctx.globalAlpha = ghost ? 0.5 : 1.0;
      const glowBrightness2 = isActiveNote ? 50 : 18;
      const brightColor2 = shadeColor(color, glowBrightness2);
      const gradColor2b = trackGradientEnabled[n.track] ? (trackGradientColor2[n.track] || brightColor2) : brightColor2;

      const glowGrad = ghost ? "#ffffff" : (() => {
        const g = ctx.createLinearGradient(x, y, x, y + h);
        g.addColorStop(0, shadeColor(brightColor2, 45));
        g.addColorStop(1, shadeColor(gradColor2b, 45));
        return g;
      })();
      const outlineGrad = ghost ? "#ffffffaa" : (() => {
        const g = ctx.createLinearGradient(x, y, x, y + h);
        g.addColorStop(0, shadeColor(brightColor2, 55));
        g.addColorStop(1, shadeColor(gradColor2b, 55));
        return g;
      })();

      // Soft outer glow rim for a more polished, "lit" edge.
      if (!bpFastFx) {
        ctx.save();
        ctx.shadowColor = ghost ? "#ffffff" : shadeColor(gradColor2b, 45);
        ctx.shadowBlur = Math.max(2, noteOutlineWidth * 2.2) * renderScale;
        strokeNoteShape(ctx, x, y, w, h, rad, glowGrad, Math.max(0.6, noteOutlineWidth * 0.5) * renderScale);
        ctx.restore();
      }
      // Crisp inner line on top for definition.
      strokeNoteShape(ctx, x, y, w, h, rad, outlineGrad, noteOutlineWidth * renderScale);
      ctx.restore();
    }

    // Drawn last so the side highlight sits in front of the note's own
    // fill/texture/outline instead of being painted over by them.
    if (note3DEnabled) draw3DShading(ctx, x, y, w, h, rad);

    if (markKeysNotes && !isBlackKey && ['C','D','E','F','G','A','B'].includes(kFull.note.replace('#', ''))) {
      ctx.save();
      ctx.font = `bold ${14 * renderScale}px Arial`;
      ctx.fillStyle = "#643b00";
      ctx.globalAlpha = ghost ? 0.6 : 0.9;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(kFull.note.replace('#', ''), x + w/2, y + h/2);
      ctx.restore();
    }

    if(isActiveNote){
      _activeNotes++;
      // Gdy ten sam dźwięk gra jednocześnie w kilku nutach (powtórzenia, nakładanie, inne ścieżki), klawisz ma
      // świecić kolorem NAJNOWSZEJ nuty (tej, którą widać przy klawiaturze), a nie tej, która akurat jest ostatnia w tablicy.
    }
    ctx.globalAlpha = 1;
  }

  const _pTA = performance.now();
  // QWERTY note bars use the same color/gradient/texture/outline pipeline as file-driven notes.
  if (!isRendering) updateAndDrawQwertyLiveNotes(curT, dt);

  // Merge in physically-held QWERTY/MIDI notes (not sustain-held ones) so key glow/particles stop on release even while sound rings via pedal.
  for (const midi of (isRendering ? [] : qwertyPhysicallyHeld)) {
    if (activeNotesNow.has(midi)) continue;
    if (midi < startMidi || midi > endMidi) continue;
    const localObj = keyByMidi.get(midi);
    if (!localObj) continue;
    const kFull = keyMap[midi - firstMidi];
    if (!kFull) continue;
    const isBlackKey = kFull.type === "black";
    const _fn = findFileNoteForLiveKey(midi, curT);
    if (_fn) {
      activeNotesNow.set(midi, { track:_fn.track, color:noteBaseKeyColor(_fn, isBlackKey, curT), grad2:noteKeyGradient2(_fn),
                                 isBlack:isBlackKey, localObj, midi, live:true, fromFile:true });
    } else {
      let trCol0 = getQwertyNoteColor();
      let liveColor = isBlackKey ? shadeColor(trCol0, nightMode ? -42 : -22) : (nightMode ? shadeColor(trCol0, 15) : trCol0);
      if (rainbowMode) liveColor = rainbowColor(midi * 12 + curT * 20);
      activeNotesNow.set(midi, { track:0, color:liveColor, grad2:(qwertyNoteGradientEnabled ? qwertyNoteGradientColor2 : null),
                                 isBlack:isBlackKey, localObj, midi, live:true });
    }
  }

  drawWatermark(curT);

  if(shadowDepth > 0 && !use3D){
    ctx.save();
    ctx.globalAlpha = 0.3;
    ctx.fillStyle = "#000";
    ctx.shadowBlur = shadowDepth * renderScale;
    ctx.shadowColor = "#000";
    ctx.fillRect(0, pianoY + whiteH - 1, canvas.width, 28 * renderScale);
    ctx.restore();
  }

if (!use3D) {
if (pianoBaseDirty) {
    renderPianoBase();
}

ctx.save();

ctx.globalAlpha = pianoAlpha;

ctx.drawImage(
    (pianoRenderer3D && window.Piano3D && window.Piano3D.available()) ? pianoBaseCanvasGL : pianoBaseCanvas,
    0,
    pianoY
);

ctx.restore();
}

// Saber blade is drawn after (on top of) the piano so it renders above the
// keys instead of being cut off/hidden behind the opaque piano image.
if(saberEnabled){
ctx.save();
ctx.lineCap = "round";
ctx.globalCompositeOperation = saberAdditiveBlend ? "lighter" : "source-over";

// The saber's flicker/wave animation always runs off the real wall clock
// (not curT) so it keeps moving even while nothing is "playing" — e.g. while
// idle, or while only using QWERTY play, which never advances curT.
const time = isRendering ? curT * 1000 : performance.now();
const t = time * 0.25 * saberFlickerSpeed;
const breathe = (Math.sin(time / 1800 * saberFlickerSpeed) + 1) / 2;

const thick = saberThickness;
const glow = saberGlow;
const saberYActual = saberY + saberYOffset * renderScale;

// "preset3" replaces the procedural blade with the looping video, tinted to saberColor; tracks one "active" color for the piano light-cast pass.
const paletteStyle = saberStyle === "preset3" ? "neon" : saberStyle;
const pal = getSaberPalette(paletteStyle, t);
saberActiveGlowColor = saberStyle === "preset3" ? saberColor : pal.mid;

// If the video hasn't loaded yet (or failed to load), fall back to
// drawing a procedural blade tinted to the same saberColor so the saber
// is never just missing, and still respects the user's chosen color.
// "Preset 3" footage is a wide picture (it contains a glowing keyboard-like wash on part of its width) that
// is meant to be laid flat over a 2D piano. Stretched onto the tilted 3D note plane it became a big teal
// block with black-key shapes, so in 3D the procedural blade (same colour) is used instead.
const usingVideoBlade = saberStyle === "preset3" && drawSaberVideoBlade(time, thick, glow, saberYActual);

if(!usingVideoBlade){
  const coreColor = saberStyle === "preset3" ? shadeColor(saberColor, 90) : pal.core;
  const midColor  = saberStyle === "preset3" ? saberColor : pal.mid;
  const edgeColor = saberStyle === "preset3" ? shadeColor(saberColor, -60) : pal.edge;

  const flameHeight = (7 + 3.5 * breathe) * renderScale * saberWaveAmount;
  const step = 12;

  ctx.strokeStyle = coreColor;
  ctx.shadowColor = coreColor;
  ctx.shadowBlur = 16 * renderScale * glow;
  ctx.lineWidth = (6 + 1.4 * breathe) * renderScale * thick;
  ctx.globalAlpha = 1;

  ctx.beginPath();
  ctx.moveTo(0, saberYActual);

  for (let x = 0; x <= canvas.width; x += step) {
    // x divided by renderScale so wave frequency stays constant across Sharpness settings.
    const micro = saberOffset(paletteStyle, x / renderScale, t * 0.008, 1.2 * saberWaveAmount, 0.06, 0);
    ctx.lineTo(x, saberYActual + micro);
  }
  ctx.stroke();

  ctx.strokeStyle = midColor;
  ctx.shadowColor = midColor;
  ctx.shadowBlur = 26 * renderScale * glow;
  ctx.lineWidth = (10 + 1.4 * breathe) * renderScale * thick;
  ctx.globalAlpha = 0.55;

  ctx.beginPath();
  ctx.moveTo(0, saberYActual);

  for (let x = 0; x <= canvas.width; x += step) {
    const flame = saberOffset(paletteStyle, x / renderScale, t * 0.012, flameHeight, 0.04, 10);
    ctx.lineTo(x, saberYActual - flame);
  }
  ctx.stroke();

  ctx.strokeStyle = edgeColor;
  ctx.shadowColor = edgeColor;
  ctx.shadowBlur = 42 * renderScale * glow;
  ctx.lineWidth = (15 + 2.5 * breathe) * renderScale * thick;
  ctx.globalAlpha = 0.3;

  ctx.beginPath();
  ctx.moveTo(0, saberYActual);

  for (let x = 0; x <= canvas.width; x += step) {
    const heat = saberOffset(paletteStyle, x / renderScale, t * 0.015, flameHeight * 1.8, 0.03, 20);
    ctx.lineTo(x, saberYActual - heat);
  }
  ctx.stroke();

  if(saberEmbersEnabled) drawSaberEmbers(paletteStyle, t, pal, thick, saberYActual, saberEmbersAmount);
}

ctx.restore();
} else {
  saberActiveGlowColor = null;
}

// Casts the blade's light onto the piano surface, colored to match what's glowing above.
if(saberEnabled && saberActiveGlowColor && saberPianoGlow > 0 && !use3D){
  ctx.save();
  ctx.globalCompositeOperation = "screen";
  const glowH = (60 + 40 * saberGlow) * renderScale * saberThickness;
  const saberYActual = saberY + saberYOffset * renderScale;
  const grad = ctx.createLinearGradient(0, saberYActual, 0, saberYActual + glowH);
  grad.addColorStop(0, hexToRgba(saberActiveGlowColor, Math.min(0.9, 0.55 * saberGlow * saberPianoGlow)));
  grad.addColorStop(1, hexToRgba(saberActiveGlowColor, 0));
  ctx.fillStyle = grad;
  ctx.fillRect(0, saberYActual, canvas.width, glowH);
  ctx.restore();
}

const sortedActiveNotes = Array.from(activeNotesNow.values())
  .sort((a, b) => (a.isBlack === b.isBlack) ? 0 : (a.isBlack ? 1 : -1));

for (const active of sortedActiveNotes) {

    const k = active.localObj;
    if (!k) continue;

    // Gradient track: the falling note blends colour -> colour2 and has colour2 when it reaches the keyboard, so
    // the whole key (glow, face, spike) is colour2 - exactly like the 3D view. Before, the 2D key started at
    // colour1 (e.g. green) under a note that was already colour2 (blue).
    const col = resolveKeyColor(active, curT);

    let x;
    let y = pianoY;
    let w;
    let h;

    if(active.isBlack){

        x =
        k.localWIdx * whiteW +
        whiteW -
        blackW / 2 +
        blackKeyShift(k.note);

        w = blackW - 2;
        h = blackH;

    } else {

        x =
        k.localWIdx * whiteW;

        w = whiteW - 2;
        h = whiteH;

    }

    // 3D piano view: the real 3D key lights up by itself. This flat key rectangle (with its 22px
    // glow) would bleed upward onto the note plane as a stretched square above the key.
    if(!use3D){
    // Lit key drawn like a real pressed key (the old version was one flat
    // slab of color with a 22px shadow that flooded the neighbouring keys,
    // which read as a cheap cover laid over the keyboard).
    const rs = renderScale;
    const press = Math.min(h * 0.3, 1.5 * rs * keyLookNum('keyTravel', 1));   // the key sinks a little (Piano panel: Key press depth)
    const kx = x + 1, ky = y + press, kw = w, kh = h - press;
    const keyRad = 4 * rs;

    const trackGradCol2 = active.grad2 !== undefined ? active.grad2
      : (trackGradientEnabled[active.track] ? trackGradientColor2[active.track] : null);
    const baseCol = col;
    const top    = shadeColor(baseCol, active.isBlack ? 10 : 40);
    const bottom = shadeColor(baseCol, active.isBlack ? -50 : -35);

    // 1) soft bloom ABOVE the key: a half-ellipse that fades to 0 on every
    //    side, so it never ends in a hard rectangle.
    ctx.save();
    ctx.globalAlpha = pianoAlpha;
    ctx.globalCompositeOperation = "lighter";
    const rx = kw * (active.isBlack ? 1.3 : 1.0);
    const ry = (active.isBlack ? 30 : 42) * rs;
    ctx.translate(kx + kw / 2, y);
    ctx.scale(1, ry / rx);
    const bloom = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
    bloom.addColorStop(0, colorWithAlpha(baseCol, 0.5));
    bloom.addColorStop(0.5, colorWithAlpha(baseCol, 0.16));
    bloom.addColorStop(1, colorWithAlpha(baseCol, 0));
    ctx.fillStyle = bloom;
    ctx.beginPath();
    ctx.arc(0, 0, rx, Math.PI, 2 * Math.PI);
    ctx.fill();
    ctx.restore();

    // 2) key face: bright where the note lands, deepening toward the front lip.
    ctx.save();
    ctx.globalAlpha = pianoAlpha;
    ctx.globalCompositeOperation = "source-over";
    const face = ctx.createLinearGradient(0, ky, 0, ky + kh);
    face.addColorStop(0, top);
    face.addColorStop(0.55, baseCol);
    face.addColorStop(1, bottom);
    fillRoundRect(ctx, kx, ky, kw, kh, keyRad, baseCol, face);

    // Everything else is clipped to the key so nothing leaks onto neighbours.
    ctx.beginPath();
    ctx.rect(kx, ky, kw, kh);
    ctx.clip();

    // inner light: glass-like sheen fading down the key
    const sheen = ctx.createLinearGradient(0, ky, 0, ky + kh * 0.7);
    sheen.addColorStop(0, "rgba(255,255,255,0.45)");
    sheen.addColorStop(0.35, "rgba(255,255,255,0.12)");
    sheen.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = sheen;
    ctx.fillRect(kx + 1.5 * rs, ky + 1.5 * rs, kw - 3 * rs, kh * 0.7);

    // side shading so the key has volume and separates from its neighbours
    const sideW = Math.max(1, Math.min(kw * 0.16, 4 * rs));
    const shadeL = ctx.createLinearGradient(kx, 0, kx + sideW, 0);
    shadeL.addColorStop(0, "rgba(0,0,0,0.35)");
    shadeL.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = shadeL;
    ctx.fillRect(kx, ky, sideW, kh);
    const shadeR = ctx.createLinearGradient(kx + kw, 0, kx + kw - sideW, 0);
    shadeR.addColorStop(0, "rgba(0,0,0,0.35)");
    shadeR.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = shadeR;
    ctx.fillRect(kx + kw - sideW, ky, sideW, kh);

    // glowing front lip
    const lipH = Math.max(2, 4 * rs);
    const lip = ctx.createLinearGradient(0, ky + kh - lipH, 0, ky + kh);
    lip.addColorStop(0, "rgba(255,255,255,0)");
    lip.addColorStop(1, "rgba(255,255,255,0.28)");
    ctx.fillStyle = lip;
    ctx.fillRect(kx, ky + kh - lipH, kw, lipH);
    ctx.restore();

    if (keyTextureStyle === "refract") {
      drawRefractKeyTexture(ctx, kx, ky, kw, kh, keyRad, col, 0.85, active.midi, trackGradCol2);
    }
    }

    if(keySpikeEnabled){
        keySpikeFades.set(active.midi, { cx: x + w / 2, cy: pianoY, color: col, w, alpha: 1 });
        drawKeySpike(x + w / 2, pianoY, col, curT, w);
    }

    // Diagnostics: type  BP_DEBUG_KEYCOLOR = true  in the browser console. Every lit key then shows where its colour
    // comes from: "T2" = file note of track 2, "LIVE" = key held by hand (QWERTY / MIDI / mouse) with no matching file
    // note, "T2+LIVE" = held by hand and taking the colour of the falling track-2 note; "g" = gradient colour2.
    if (window.BP_DEBUG_KEYCOLOR) {
        const tag = (active.live ? (active.track === 0 && active.color && !active.fromFile ? "LIVE" : "T" + (active.track + 1) + "+LIVE") : "T" + (active.track + 1)) + (active.grad2 ? " g" : "");
        ctx.save();
        ctx.globalAlpha = 1;
        ctx.font = "bold " + Math.round(11 * renderScale) + "px monospace";
        ctx.textAlign = "center";
        ctx.lineWidth = 3 * renderScale; ctx.strokeStyle = "#000"; ctx.fillStyle = col;
        ctx.strokeText(tag, x + w / 2, pianoY - 8 * renderScale);
        ctx.fillText(tag, x + w / 2, pianoY - 8 * renderScale);
        ctx.restore();
    }

}

// Keys that stopped being active this frame keep their spike around, shrinking and fading out over
// keySpikeFadeDuration, instead of the flame just vanishing the instant the note ends.
if (keySpikeFades.size) {
    const stillActiveMidis = new Set(sortedActiveNotes.map(a => a.midi));
    for (const [midi, fade] of keySpikeFades) {
        if (stillActiveMidis.has(midi)) continue; // drawn at full strength above this frame
        if (!keySpikeEnabled) { keySpikeFades.delete(midi); continue; }
        fade.alpha -= dt / Math.max(0.05, keySpikeFadeDuration);
        if (fade.alpha <= 0) {
            keySpikeFades.delete(midi);
            continue;
        }
        ctx.save();
        ctx.globalAlpha = fade.alpha * fade.alpha * pianoAlpha; // quadratic: dies out quickly instead of lingering
        // Shrink as it fades so it reads as dying down/extinguishing, not just an alpha crossfade.
        drawKeySpike(fade.cx, fade.cy, fade.color, curT, fade.w * (0.35 + 0.65 * fade.alpha));
        ctx.restore();
    }
}

ctx.save();

// (2D piano only — in the 3D view the real 3D keys are used; these flat black keys leaked onto the
// note plane as dark squares above the keyboard.)
for(const k of (use3D ? [] : blackKeys)){

    const active = activeNotesNow.get(k.midi);

    if(active) continue;

    const x =
    k.localWIdx * whiteW +
    whiteW -
    blackW / 2 +
    blackKeyShift(k.note);

    let grad = ctx.createLinearGradient(
        x,
        pianoY,
        x,
        pianoY+blackH
    );

    grad.addColorStop(
        0,
        "#3a3a44"
    );

    grad.addColorStop(
        0.5,
        "#11121a"
    );

    grad.addColorStop(
        1,
        "#020308"
    );

    fillRoundRect(
        ctx,
        x+1,
        pianoY,
        blackW-2,
        blackH,
        4 * renderScale,
        grad
    );

}

ctx.restore();

ctx.globalAlpha = 1;
ctx.shadowBlur = 0;
ctx.shadowColor = "transparent";
  // Extra visual effects on the keys (shockwave rings, light beams) - fx.js
  try {
    if (window.BPFX && BPFX.active()) {
      const _fxHits = [];
      for (const [_m, _a] of activeNotesNow) {
        if (!_a || !_a.localObj || _a.ghost) continue;
        const _bx = _a.localObj.localWIdx * whiteW;
        _fxHits.push({
          midi: _m,
          x: _a.isBlack ? _bx + whiteW - blackW / 2 + blackKeyShift(_a.localObj.note) : _bx,
          w: _a.isBlack ? blackW : whiteW,
          color: _a.color, velocity: _a.velocity,
        });
      }
      BPFX.front(ctx, canvas.width, canvas.height, curT, dt, pianoY, renderScale, _fxHits);
    }
  } catch (e) { if (!window._bpfxWarned) { window._bpfxWarned = true; console.warn("BPFX.front failed:", e); } }
  if(!disableParticles){
    const startMidi2 = firstMidi + keyOffset;
    const endMidi2 = startMidi2 + visibleKeysCount - 1;

    const _rng2 = getVisibleNoteRange(curT);
    for(let _ni2 = _rng2[0], _nEnd2 = _rng2[1]; _ni2 < _nEnd2; _ni2++){
      const n = notes[_ni2];
      if (n.midi < startMidi2 || n.midi > endMidi2) continue;
      const effDur2 = Math.max(n.dur, MIN_NOTE_DUR);
      if(curT < n.t0 + noteDelay || curT > (n.t0 + effDur2 + noteDelay)) continue;

      const data = activeNotesNow.get(n.midi);
      if (!data) continue;

      const isBlackKey = data.isBlack;
      const localObj = data.localObj;
      let baseX = localObj.localWIdx * whiteW;
      const keyX = isBlackKey ? baseX + whiteW - blackW / 2 + blackKeyShift(localObj.note) : baseX;
      const keyW = isBlackKey ? blackW : whiteW;
      const partY = pianoY - 3;

      spawnParticles(keyX, partY, data.color, keyW, trackGradientEnabled[data.track] ? trackGradientColor2[data.track] : null, data.velocity);
    }

    // Same particle spray, but only for physically-held keys (stops on release, ignores sustain pedal).
    for (const midi of qwertyPhysicallyHeld) {
      const data = activeNotesNow.get(midi);
      if (!data) continue;
      const isBlackKey = data.isBlack;
      const localObj = data.localObj;
      let baseX = localObj.localWIdx * whiteW;
      const keyX = isBlackKey ? baseX + whiteW - blackW / 2 + blackKeyShift(localObj.note) : baseX;
      const keyW = isBlackKey ? blackW : whiteW;
      const partY = pianoY - 3;
      spawnParticles(keyX, partY, data.color, keyW, data.grad2 !== undefined ? data.grad2 : (qwertyNoteGradientEnabled ? qwertyNoteGradientColor2 : null));
    }

    const frameScale = Math.min(3, dt * 60) * (particlePhysicsTimeFactor / 100);
    turbulenceTime += frameScale * (vectorFieldEvolutionSpeed / 100);
    if (windStrength > 0) windTime += frameScale;

    // Pass 1: physics for every particle, kept separate from drawing so collisions (pass 2) see final positions.
    for(let i = 0; i < particles.length; i++){
      let p = particles[i];

      // Wind: a directional push, optionally wobbling in strength over time
      // ("gusts") instead of a flat constant force so it reads as air
      // currents rather than a conveyor belt.
      if (windStrength > 0) {
        const gust = windGust
          ? (0.6 + 0.4 * Math.sin(windTime * 0.02) + 0.15 * Math.sin(windTime * 0.07 + 3))
          : 1;
        const rad = windAngle * Math.PI / 180;
        p.vx += Math.cos(rad) * windStrength * gust * 0.05 * frameScale * renderScale;
        p.vy += Math.sin(rad) * windStrength * gust * 0.05 * frameScale * renderScale;
      }

      // Magnetism: pull toward (positive strength) or push away from
      // (negative strength) a source point — the cursor, screen center, or
      // the piano — with force falling off with distance.
      if (magnetStrength !== 0) {
        let mx, my;
        if (magnetSource === "mouse" && mouseX !== null) { mx = mouseX; my = mouseY; }
        else if (magnetSource === "piano") { mx = canvas.width / 2; my = pianoY; }
        else { mx = canvas.width / 2; my = canvas.height / 2; } // "center", or "mouse" with no pointer yet
        const dx = mx - p.x, dy = my - p.y;
        const dist = Math.max(30 * renderScale, Math.sqrt(dx * dx + dy * dy));
        const force = (magnetStrength * 45 * renderScale) / dist;
        p.vx += (dx / dist) * force * 0.02 * frameScale;
        p.vy += (dy / dist) * force * 0.02 * frameScale;
      }

      p.baseX += p.vx * frameScale;
      p.baseY += p.vy * frameScale;

      if (helixEnabled && particleHelixAmount > 0) {
        const helixRise = Math.abs(p.baseY - p.spawnY);
        // Tighter turn rate so paired strands (see helixPhase at spawn)
        // visibly braid/cross around each other like twisting tendrils,
        // instead of a loose, open spiral.
        const helixTurnRate = 0.09 * particleHelixAmount * (particleSpiralSpeed / 100);
        p.helixAngle = helixTurnRate * helixRise;

        const helixAgeNorm = p.lifeMax > 0 ? Math.min(1, Math.max(0, 1 - p.life / p.lifeMax)) : 1;
        // Radius eases to its ceiling instead of snapping, so the spiral widens out gradually.
        const growth = Math.min(1, helixAgeNorm * 3);
        const helixMaxRadius = p.helixMaxRadius * particleHelixAmount;
        p.helixRadius = helixMaxRadius * growth;

        // Past the life midpoint, particles drift off the spiral track for a frayed, breaking-apart look.
        const fray = Math.max(0, helixAgeNorm - 0.5) * 2;
        const frayOffset = fray > 0
          ? (hashNoise(p.baseX * 0.08, p.baseY * 0.08, p.life) - 0.5) * fray * helixMaxRadius * 0.35
          : 0;

        p.x = p.baseX + Math.cos(p.helixAngle + p.helixPhase) * (p.helixRadius + frayOffset);
        p.y = p.baseY + Math.sin(p.helixAngle + p.helixPhase) * p.helixRadius * 0.6;
      } else {
        p.x = p.baseX;
        p.y = p.baseY;
      }

      // Vector field: curl-noise flow (divergence-free, so particles swirl
      // and stream instead of vibrating in place). Field Scale = spatial
      // frequency, Evolution Speed = animation rate. Two octaves — a big
      // slow current plus a smaller fast eddy on top — read as a natural
      // moving current rather than a single uniform ripple.
      if(turbulenceAmount > 0){
        const fieldFreq = 0.012 * (vectorFieldScale / 100);
        const t = turbulenceTime * 0.006;
        const c1 = curlField(p.x*fieldFreq, p.y*fieldFreq, t);
        const c2 = curlField(p.x*fieldFreq*2.6 + 500, p.y*fieldFreq*2.6 + 500, t*1.8);
        const fx = c1.x + c2.x * 0.45;
        const fy = c1.y + c2.y * 0.45;
        p.vx += fx * 0.55 * turbulenceAmount * frameScale * renderScale;
        p.vy += fy * 0.55 * turbulenceAmount * frameScale * renderScale;
      }

      if(bounceParticles && p.y > pianoY - 10 && particlesUp){
        p.vy *= -0.35;
        p.y = pianoY - 10;
      }

      // Wall collisions: bounce off the left/right canvas edges instead of
      // drifting off-screen, with a bit of energy lost on impact.
      if (wallBounceEnabled) {
        if (p.x < p.radius) {
          p.x = p.radius; p.baseX = p.x;
          p.vx = Math.abs(p.vx) * 0.6;
        } else if (p.x > canvas.width - p.radius) {
          p.x = canvas.width - p.radius; p.baseX = p.x;
          p.vx = -Math.abs(p.vx) * 0.6;
        }
      }

      p.vy += gravity * frameScale * renderScale;

      // Drag: exponential velocity damping, applied after gravity/forces so
      // it resists whatever motion the particle currently has rather than
      // fighting a single frame's impulse.
      if (particleDrag > 0) {
        const dragFactor = Math.pow(1 - particleDrag / 100, frameScale);
        p.vx *= dragFactor;
        p.vy *= dragFactor;
      }

      const minSpeed = 0.05 * renderScale;
      if (particlesUp) {
        if (p.vy > -minSpeed) p.vy = -minSpeed;
      } else {
        if (p.vy < minSpeed) p.vy = minSpeed;
      }
      p.alpha -= 0.012 * frameScale;
      p.radius *= Math.pow(0.993, frameScale);
      p.life -= frameScale;
      p.rot += 0.08 * frameScale;
    }

    // Pass 2: particle-vs-particle soft collisions, resolved once per frame
    // across the whole (now-settled) set.
    if (particleCollisionsEnabled) resolveParticleCollisions(particles);

    // Pass 3: draw and cull. Separate from pass 1 so collisions above are
    // reflected in what gets drawn this frame.
    for(let i = particles.length - 1; i >= 0; i--){
      let p = particles[i];

      if(p.type === 'orb')      { drawParticleOrb(p); }
      else if(p.type === 'ember'){ drawParticleEmber(p); }
      else if(p.type === 'spark'){ drawParticleSpark(p); }
      else if(p.type === 'comet'){ drawParticleComet(p); }
      else if(p.type === 'ring') { drawParticleRing(p); }
      else if(p.type === 'flake'){ drawParticleFlake(p); }
	  else if(p.type === 'spikes') { drawParticleSpikes(p); }
      else if(p.type === 'star')   { drawParticleStar(p); }
      else if(p.type === 'swirl')  { drawParticleSwirl(p); }
      else if(p.type === 'square') { drawParticleSquare(p); }
      else if(p.type === 'bolt')   { drawParticleBolt(p); }
      else if(p.type === 'diamond'){ drawParticleDiamond(p); }
      else if(p.type === 'bubble') { drawParticleBubble(p); }
      else if(p.type === 'smoke')  { drawParticleSmoke(p); }
      else { drawParticleOrb(p); }              // unknown style: still show something instead of nothing

      if (p.alpha <= 0.01 || p.radius <= 0.25 || p.life < 0 ||
          (particlesUp && p.y < -50) || (!particlesUp && p.y > canvas.height)) {
        particles[i] = particles[particles.length - 1];
        particles.pop();
      }
    }
    ctx.globalCompositeOperation = "source-over";
  }

  const _pTB = performance.now();
  if (use3D) { if (arActive()) arComposite(backdrop3D, curT, dt); else composite3DView(backdrop3D, curT, dt); }
  const _pTC = performance.now();
  // Pianist hands: in the 3D piano view they render with the keyboard's own perspective camera.
  window.HANDS_VIEW3D = use3D && !arActive() ? window.Piano3DScene.getViewState() : null;
  if (arPick) drawArMarkers();
  if (!arActive() && typeof drawHands === "function") drawHands(curT, dt);   // (the video overlay shows the real hands) // pianist hands (hands3d.js)
  const _pTD = performance.now();
  drawBloom();
  drawVignette();
  const _pTE = performance.now();
  bpProf.n++;
  bpProf.notes += _pTA - _pT0; bpProf.rest += _pTB - _pTA; bpProf.comp3d += _pTC - _pTB;
  bpProf.hands += _pTD - _pTC; bpProf.post += _pTE - _pTD;
}

// Tiled, rotated watermark ("diagonal" style) — the text repeats across
// the whole frame at a fixed tilt, like a stock-photo/screenshot
// watermark. Kept deliberately faint per-copy (alpha is cut further below)
// since there are many of them on screen at once.
function drawDiagonalWatermark(ctx, text, fontSize, fontFamily, fontWeight, color, alpha, angleDeg, logo) {
  ctx.save();
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate(angleDeg * Math.PI / 180);
  ctx.font = `${fontWeight} ${fontSize}px ${fontFamily}`;
  ctx.fillStyle = color;
  ctx.globalAlpha = alpha * 0.4;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const textW = ctx.measureText(text).width;
  const logoSize = logo ? fontSize * 1.1 : 0;
  const stepX = textW + logoSize + 80 * renderScale;
  const stepY = fontSize * 3.2;
  // Rotating around the canvas center means the rotated coordinate space
  // no longer lines up with the canvas edges — over-cover a generous
  // square around the origin rather than computing the exact rotated
  // bounding box.
  const span = Math.max(canvas.width, canvas.height) * 0.9;
  for (let y = -span; y < span; y += stepY) {
    for (let x = -span; x < span; x += stepX) {
      if (logo) {
        const lh = logoSize, lw = logoSize * (logo.naturalWidth / logo.naturalHeight || 1);
        ctx.drawImage(logo, x - textW / 2 - lw - 6 * renderScale, y - lh / 2, lw, lh);
      }
      ctx.fillText(text, x, y);
    }
  }
  ctx.restore();
}

function drawWatermark(curT){
  if (!watermarkEnabled || watermarkText.trim().length === 0) return;

  ctx.save();
  ctx.globalCompositeOperation = watermarkBlendOp(watermarkBlend);

  const t = curT * 1.5;
  const breathe = 0.75 + 0.25 * Math.sin(t * 2.1);

  // "Reactive" mode ties the watermark's own presence to the music instead
  // of a fixed idle animation: it swells and brightens while notes are
  // actually sounding, and settles back down the moment they stop.
  const reactiveBoost = watermarkReactive ? Math.min(1, activeNotesNow.size / 4) : 0;
  const pulse = 1 + reactiveBoost * 0.12;

  const saberPal = getSaberPalette(saberStyle, t);
  const accent = watermarkUseAccent ? (saberEnabled ? saberPal.mid : "#a0f8ff") : watermarkColor;
  const baseAlpha = Math.min(1, watermarkOpacity * (0.78 + 0.22 * breathe) + reactiveBoost * 0.25);

  const fontFamily = watermarkFontFamily(watermarkFont);
  const fontWeight = watermarkFontWeight(watermarkFont);
  const fontSize = 22 * renderScale * watermarkSize * watermarkFontSizeMul(watermarkFont) * pulse;
  ctx.font = `${fontWeight} ${fontSize}px ${fontFamily}`;

  if (watermarkStyle === "diagonal") {
    drawDiagonalWatermark(ctx, watermarkText, fontSize, fontFamily, fontWeight, accent, baseAlpha, watermarkAngle, watermarkLogo);
    ctx.restore();
    return;
  }

  const margin = 22 * renderScale;
  const textW = ctx.measureText(watermarkText).width;
  const logoSize = watermarkLogo ? fontSize * 1.3 : 0;
  const logoGap = watermarkLogo ? 8 * renderScale : 0;

  // Draws the (optional) logo image immediately to the left of x, vertically
  // centered on the given mid-line y, at logoSize tall (width kept
  // proportional to the source image's own aspect ratio).
  function drawLogoAt(x, yMid) {
    if (!watermarkLogo) return;
    const lh = logoSize;
    const lw = logoSize * (watermarkLogo.naturalWidth / watermarkLogo.naturalHeight || 1);
    ctx.drawImage(watermarkLogo, x - lw, yMid - lh / 2, lw, lh);
  }

  if (watermarkStyle === "plain") {
    let px, py;
    if (watermarkPosition === "top-right") { px = canvas.width - textW - margin; py = margin + fontSize / 2; }
    else if (watermarkPosition === "bottom-right") { px = canvas.width - textW - margin; py = pianoY - margin; }
    else { px = (canvas.width - textW) / 2; py = pianoY - margin; }

    ctx.globalAlpha = baseAlpha;
    drawLogoAt(px - logoGap, py);
    ctx.fillStyle = accent;
    ctx.shadowColor = "rgba(0,0,0,0.5)";
    ctx.shadowBlur = 6 * renderScale;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(watermarkText, px, py);
    ctx.restore();
    return;
  }

  if (watermarkStyle === "stamp") {
    const padX = 14 * renderScale, padY = 10 * renderScale;
    const boxW = textW + padX * 2 + logoSize + logoGap, boxH = fontSize + padY * 1.4;
    let px, py;
    if (watermarkPosition === "top-right") { px = canvas.width - boxW - margin; py = margin; }
    else if (watermarkPosition === "bottom-right") { px = canvas.width - boxW - margin; py = pianoY - boxH - margin; }
    else { px = (canvas.width - boxW) / 2; py = pianoY - boxH - margin; }

    ctx.globalAlpha = baseAlpha;
    ctx.strokeStyle = accent;
    ctx.lineWidth = 1.4 * renderScale;
    ctx.shadowColor = accent;
    ctx.shadowBlur = 6 * renderScale;
    ctx.strokeRect(px, py, boxW, boxH);
    ctx.shadowBlur = 0;
    drawLogoAt(px + padX + logoSize, py + boxH / 2);
    ctx.fillStyle = accent;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(watermarkText.toUpperCase(), px + padX + logoSize + logoGap, py + boxH / 2);
    ctx.restore();
    return;
  }

  // "pill" (default): rounded badge with an accent dot, as before.
  const padX = 16 * renderScale;
  const padY = 10 * renderScale;
  const dotR = 3.2 * renderScale;
  const gap = 9 * renderScale;
  const pillW = padX * 2 + dotR * 2 + gap + textW + logoSize + logoGap;
  const pillH = fontSize + padY * 1.3;

  let px, py;
  if (watermarkPosition === "top-right") {
    px = canvas.width - pillW - margin;
    py = margin;
  } else if (watermarkPosition === "bottom-right") {
    px = canvas.width - pillW - margin;
    py = pianoY - pillH - margin;
  } else {
    px = (canvas.width - pillW) / 2;
    py = pianoY - pillH - margin;
  }

  ctx.globalAlpha = baseAlpha;

  ctx.shadowColor = "rgba(0,0,0,0.35)";
  ctx.shadowBlur = 14 * renderScale;
  fillRoundRect(ctx, px, py, pillW, pillH, pillH / 2, "rgba(10,11,13,0.42)");
  ctx.shadowBlur = 0;

  ctx.strokeStyle = accent + "55";
  ctx.lineWidth = 1 * renderScale;
  ctx.beginPath();
  ctx.roundRect ? ctx.roundRect(px, py, pillW, pillH, pillH / 2) : null;
  ctx.stroke();

  ctx.fillStyle = accent;
  ctx.shadowColor = accent;
  ctx.shadowBlur = 10 * renderScale;
  ctx.beginPath();
  ctx.arc(px + padX + dotR, py + pillH / 2, dotR, 0, Math.PI * 2);
  ctx.fill();
  ctx.shadowBlur = 0;

  drawLogoAt(px + padX + dotR * 2 + gap + logoSize, py + pillH / 2);
  ctx.fillStyle = "#eae7df";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(watermarkText, px + padX + dotR * 2 + gap + logoSize + logoGap, py + pillH / 2 + 1 * renderScale);

  ctx.restore();
}


function playWaterfall(){
  if(!midiLoaded || notes.length === 0) return;
  playing = true;
  paused = false;
  startTime = performance.now() / 1000;
  if (bgVideo) { try { bgVideo.currentTime = 0; } catch (e) {} }   // background video starts together with the song
  particles = [];
  resetNotePlaybackFlags();
  resetPracticeCursor();
  document.getElementById('pauseBtn').textContent = '⏸️ Pause';

  unlockAudioContext();

  if (!audioLoaded) return;

  if (audioOffset >= 0) {
    // Positive offset: the backing track should start playing `audioOffset`
    // seconds AFTER the notes start.
    audioElement.currentTime = 0;
    audioElement.pause();
    setTimeout(() => {
      if (!playing) return; // stopped again before the delay elapsed
      audioElement.play().catch(() => {});
    }, audioOffset * 1000);
  } else {
    // Negative offset: the backing track is already ahead — start partway
    // into the file so it stays in sync with the notes.
    audioElement.currentTime = Math.min(audioElement.duration || Infinity, -audioOffset);
    audioElement.play().catch(() => {});
  }
}
function stopWaterfall(){
  playing = false;
  audioElement.pause();
  audioElement.currentTime = 0;
  stopAllSoundFontNotes();
  keySpikeFades.clear(); // don't let leftover fading flames linger/reposition after a stop or seek
  // Lift any pedal the file itself had pressed down, so stopping mid-song
  // doesn't leave a pedal graphic stuck down.
  if (autoPedalFromMidi) {
    setSustainPedal(false);
    setSostenutoPedal(false);
    setSoftPedal(false);
  }
}
document.getElementById('start').onclick = () => { playWaterfall(); };
document.getElementById('stop').onclick = () => { stopWaterfall(); };
document.getElementById('randomColors').onclick = () => {
  for(let i=0;i<trackColors.length;i++)
    trackColors[i]= "#"+Math.floor(Math.random()*16777215).toString(16).padStart(6,'0');
  renderColorPickers(trackCount);
};
document.getElementById('snapshotBtn').onclick = () => {
  let link = document.createElement('a');
  link.download = "better_piano_particles.png";
  link.href = canvas.toDataURL();
  link.click();
};

var isRendering = false; // var (hoisted): drawWaterfall() reads it and can run during early setup
let renderAbort = false;

function getContainerFormat() {
  return 'mp4';
}

function hasWebCodecsSupport() {
  return typeof VideoEncoder !== 'undefined';
}

function hasMuxerLib(format) {
  return format === 'webm' ? (typeof window.WebMMuxer !== 'undefined') : (typeof window.Mp4Muxer !== 'undefined');
}

function hasFileSystemAccess() {
  return typeof window.showSaveFilePicker === 'function';
}

// isElectronRenderer()/electronIpc: startOfflineRender() (defined further
// below) needs these too, for the native save pipeline. The actual
// electronIpc/isElectronApp values are defined later in the file (used by
// the custom file explorer) — declared with `var` there so they're hoisted
// and already initialized by the time startOfflineRender() runs (both are
// wired up at module-load time, before any button can be clicked).
function isElectronRenderer() {
  return typeof isElectronApp !== 'undefined' && isElectronApp;
}

function updateRenderSupportUI() {
  const format = getContainerFormat();
  const supported = hasWebCodecsSupport() && hasMuxerLib(format);
  const warningEl = document.getElementById('renderUnsupportedWarning');
  const btn = document.getElementById('renderBtn');
  if (warningEl) warningEl.style.display = supported ? 'none' : 'block';
  if (btn && !isRendering) {
    btn.disabled = !supported;
    btn.title = supported ? '' : 'Video export requires WebCodecs (Chrome/Edge). Not supported in this browser.';
  }
}
document.addEventListener('DOMContentLoaded', updateRenderSupportUI);
if (document.readyState !== 'loading') updateRenderSupportUI();

// ————————————————————————————————————————————————————————————————
// Centered render-progress modal (shown in place of the sidebar while a
// render is in progress). Sidebar (#ui) is force-hidden via the
// "render-hidden" class for the duration — restored by hideRenderCenterModal().
// ————————————————————————————————————————————————————————————————
function formatTimeRemaining(seconds) {
  if (!isFinite(seconds) || seconds === null || seconds < 0) return '—';
  seconds = Math.round(seconds);
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m > 0 ? (m + ' min, ' + s + ' sec') : (s + ' sec');
}

function showRenderCenterModal() {
  const uiEl = document.getElementById('ui');
  const modal = document.getElementById('renderCenterModal');
  const cancelBtn = document.getElementById('renderModalCancelBtn');
  const showBtn = document.getElementById('showUiBtn');
  if (uiEl) uiEl.classList.add('render-hidden');
  // The floating "☰ Menu" button is normally independent of #ui's own
  // show/hide state (see the .render-hidden comment in style.css), but it
  // still needs to get out of the way while the centered render modal is
  // up — otherwise, on short viewports, its fixed top-left position can
  // land underneath/behind the modal's content.
  if (showBtn) showBtn.classList.add('render-hidden');
  if (modal) modal.classList.add('visible');
  if (cancelBtn) cancelBtn.disabled = false;
}

function hideRenderCenterModal() {
  const uiEl = document.getElementById('ui');
  const modal = document.getElementById('renderCenterModal');
  const showBtn = document.getElementById('showUiBtn');
  if (uiEl) uiEl.classList.remove('render-hidden');
  if (showBtn) showBtn.classList.remove('render-hidden');
  if (modal) modal.classList.remove('visible');
}

function setRenderModalStatus(text) {
  const el = document.getElementById('renderModalTitle');
  if (el) el.textContent = text;
}

function setRenderModalDest(text) {
  const el = document.getElementById('renderModalDest');
  if (el) el.textContent = text;
}

function updateRenderModalProgress(pct, timeRemainingSec) {
  const bar = document.getElementById('renderModalBar');
  const pctEl = document.getElementById('renderModalPct');
  const timeEl = document.getElementById('renderModalTime');
  if (bar) bar.value = pct;
  if (pctEl) pctEl.textContent = Math.round(pct * 100) + '%';
  if (timeEl) timeEl.textContent = 'Time remaining: ' + formatTimeRemaining(timeRemainingSec);
}
const renderContainerEl = document.getElementById('renderContainer');
if (renderContainerEl) renderContainerEl.addEventListener('change', updateRenderSupportUI);

function getExportSupersample() {
  const el = document.getElementById('renderQuality');
  if (!el) return 2;
  const v = parseFloat(el.value);
  return (v && v > 0) ? v : 2;
}

async function pickVideoCodec(width, height, bitrate, framerate) {
  const candidates = [
    { codec: 'avc1.640034', muxCodec: 'avc' },
    { codec: 'avc1.4d4034', muxCodec: 'avc' },
    { codec: 'avc1.42e034', muxCodec: 'avc' },
    { codec: 'avc1.640028', muxCodec: 'avc' },
    { codec: 'avc1.42001f', muxCodec: 'avc' }
  ];
  for (const accel of ['prefer-hardware', 'prefer-software']) {
    for (const cand of candidates) {
      try {
        const support = await VideoEncoder.isConfigSupported({
          codec: cand.codec, width, height, bitrate, framerate, hardwareAcceleration: accel
        });
        if (support && support.supported) return { codec: cand.codec, muxCodec: cand.muxCodec, hardwareAcceleration: accel };
      } catch (e) {  }
    }
  }
  return null;
}

async function pickAudioCodec(format, numberOfChannels, sampleRate, bitrate) {
  if (typeof AudioEncoder === 'undefined') return null;
  if (format === 'webm') {
    try {
      const support = await AudioEncoder.isConfigSupported({ codec: 'opus', numberOfChannels, sampleRate, bitrate });
      if (support && support.supported) return { muxCodec: 'A_OPUS', encoderCodec: 'opus' };
    } catch (e) {  }
    return null;
  }
  try {
    const support = await AudioEncoder.isConfigSupported({ codec: 'mp4a.40.2', numberOfChannels, sampleRate, bitrate });
    if (support && support.supported) return { muxCodec: 'aac', encoderCodec: 'mp4a.40.2' };
  } catch (e) {  }
  try {
    const support = await AudioEncoder.isConfigSupported({ codec: 'opus', numberOfChannels, sampleRate, bitrate });
    if (support && support.supported) return { muxCodec: 'opus', encoderCodec: 'opus' };
  } catch (e) {  }
  return null;
}

async function decodeLoadedAudio() {
  if (!audioLoaded || !audioElement.src) return null;
  try {
    const res = await fetch(audioElement.src);
    const arrBuf = await res.arrayBuffer();
    const tmpCtx = new AudioContext();
    const buf = await tmpCtx.decodeAudioData(arrBuf);
    tmpCtx.close();
    return buf;
  } catch (err) {
    console.warn('Failed to decode audio for render:', err);
    return null;
  }
}

// Decodes audio from the uploaded background video for export mixing; null if no audio track or muted.
async function decodeBgVideoAudio() {
  if (!bgVideo || !bgVideoUrl || bgVideoVolume <= 0) return null;
  try {
    const res = await fetch(bgVideoUrl);
    const arrBuf = await res.arrayBuffer();
    const tmpCtx = new AudioContext();
    const buf = await tmpCtx.decodeAudioData(arrBuf);
    tmpCtx.close();
    return buf;
  } catch (err) {
    console.warn('Background video has no usable audio track for render:', err);
    return null;
  }
}

// Renders the loaded SoundFont over the full MIDI file into an offline AudioBuffer via spessasynth_core's
// SpessaSynthProcessor/Sequencer (not the live AudioWorklet path, which had postMessage timing races and
// forced a single hard-coded instrument). Deterministic, sample-accurate, and faster than real time.
async function renderSoundFontAudioForExport(totalTime, sampleRate) {
  if (!useSoundFont || !sfEngine.rawBuffer || !rawMidiBuffer) return null;

  try {
    const core = await loadSpessaCoreLib();
    const { BasicMIDI, SoundBankLoader, SpessaSynthProcessor, SpessaSynthSequencer } = core;

    const midi = BasicMIDI.fromArrayBuffer(rawMidiBuffer.slice(0));
    const soundBank = SoundBankLoader.fromArrayBuffer(sfEngine.rawBuffer.slice(0));

    const synth = new SpessaSynthProcessor(sampleRate, { eventsEnabled: false });
    synth.soundBankManager.addSoundBank(soundBank, 'main');
    await synth.processorInitialized;
    if (typeof synth.setSystemParameter === 'function') {
      try { synth.setSystemParameter('autoAllocateVoices', true); } catch (e) {}
    }

    const seq = new SpessaSynthSequencer(synth);
    seq.loadNewSongList([midi]);
    seq.play();

    // noteDelay reproduced as leading silent samples instead of shifting individual events.
    const delaySamples = Math.max(0, Math.round(noteDelay * sampleRate));
    const sampleCount = Math.max(1, Math.ceil(totalTime * sampleRate));
    const outLeft = new Float32Array(sampleCount);
    const outRight = new Float32Array(sampleCount);

    const BUFFER_SIZE = 128; // small, per the library's own recommendation — this is the granularity of modulator/LFO updates
    let filled = delaySamples;
    let iterations = 0;
    while (filled < sampleCount) {
      seq.processTick();
      const chunk = Math.min(BUFFER_SIZE, sampleCount - filled);
      synth.process(outLeft, outRight, filled, chunk);
      filled += chunk;
      iterations++;
      // Yield back to the browser periodically so the render doesn't
      // freeze the UI/progress bar on long songs — processTick()+process()
      // is pure computation with no awaits of its own.
      if (iterations % 300 === 0) await new Promise((r) => setTimeout(r, 0));
    }

    if (soundFontVolume !== 1) {
      for (let i = 0; i < sampleCount; i++) {
        outLeft[i] *= soundFontVolume;
        outRight[i] *= soundFontVolume;
      }
    }

    // A plain AudioContext is only needed here to construct a standards-compliant
    // AudioBuffer object for the downstream mixing code — closed right away since
    // none of its actual audio-graph/output capabilities are used.
    const bufCtx = new AudioContext();
    const audioBuffer = bufCtx.createBuffer(2, sampleCount, sampleRate);
    audioBuffer.copyToChannel(outLeft, 0);
    audioBuffer.copyToChannel(outRight, 1);
    bufCtx.close().catch(() => {});
    return audioBuffer;
  } catch (err) {
    console.warn('SoundFont offline render failed:', err);
    return null;
  }
}

// Mixes the SoundFont instrument with the backing track into one offline AudioBuffer so exports include actual notes, not just the backing track.
async function renderMixedAudioForExport(totalTime) {
  const wantNotesAudio = useSoundFont && sfEngine.rawBuffer && !!rawMidiBuffer;
  const wantBackingAudio = audioLoaded;
  const wantBgVideoAudio = !!bgVideo && !!bgVideoUrl && bgVideoVolume > 0;
  if (!wantNotesAudio && !wantBackingAudio && !wantBgVideoAudio) return null;

  let backingBuffer = null;
  if (wantBackingAudio) {
    backingBuffer = await decodeLoadedAudio();
    if (!backingBuffer && !wantNotesAudio && !wantBgVideoAudio) return null;
  }

  let bgVideoBuffer = null;
  if (wantBgVideoAudio) {
    bgVideoBuffer = await decodeBgVideoAudio();
  }

  // Match the backing track's sample rate when there is one, so it isn't
  // resampled; otherwise fall back to the bg video's rate, then a standard
  // rate for notes-only renders.
  const sampleRate = backingBuffer ? backingBuffer.sampleRate
    : (bgVideoBuffer ? bgVideoBuffer.sampleRate : 44100);

  let notesBuffer = null;
  if (wantNotesAudio) {
    notesBuffer = await renderSoundFontAudioForExport(totalTime, sampleRate);
  }
  if (!backingBuffer && !notesBuffer && !bgVideoBuffer) return null;

  const length = Math.max(1, Math.ceil(totalTime * sampleRate));
  const offlineCtx = new OfflineAudioContext(2, length, sampleRate);

  if (backingBuffer) {
    const src = offlineCtx.createBufferSource();
    src.buffer = backingBuffer;
    src.connect(offlineCtx.destination);
    if (audioOffset >= 0) {
      src.start(Math.min(audioOffset, totalTime));
    } else {
      const trimmed = Math.min(backingBuffer.duration, -audioOffset);
      src.start(0, trimmed);
    }
  }

  if (notesBuffer) {
    const src = offlineCtx.createBufferSource();
    src.buffer = notesBuffer;
    src.connect(offlineCtx.destination);
    src.start(0);
  }

  if (bgVideoBuffer && bgVideoBuffer.duration > 0.01) {
    const gain = offlineCtx.createGain();
    gain.gain.value = bgVideoVolume;
    gain.connect(offlineCtx.destination);
    // Loop the (usually short) background-video clip's audio to fill the
    // whole render, matching how the video itself loops on screen.
    const MAX_LOOPS = 20000; // safety cap against degenerate near-zero-length clips
    let loops = 0;
    for (let t = 0; t < totalTime && loops < MAX_LOOPS; t += bgVideoBuffer.duration, loops++) {
      const src = offlineCtx.createBufferSource();
      src.buffer = bgVideoBuffer;
      src.connect(gain);
      src.start(t);
    }
  }

  return await offlineCtx.startRendering();
}

async function startOfflineRender(opts) {
  const fastEncode = !!(opts && opts.fastEncode);
  if (!midiLoaded || notes.length === 0) {
    alert('Load a MIDI file first!');
    return;
  }
  if (isRendering) return;

  const containerFormat = getContainerFormat();
  const ext = containerFormat === 'webm' ? 'webm' : 'mp4';
  const mimeType = containerFormat === 'webm' ? 'video/webm' : 'video/mp4';

  if (!hasWebCodecsSupport() || !hasMuxerLib(containerFormat)) {
    alert('This browser does not support ' + ext.toUpperCase() + ' export (requires WebCodecs). Safari is not supported yet — please use a recent version of Chrome or Edge.');
    updateRenderSupportUI();
    return;
  }

  // Ask where to save BEFORE touching any state, so a cancelled dialog is a clean no-op.
  //
  // Three possible save paths, tried in this order:
  //   1) Electron native save (fs.createWriteStream over IPC, see main.js) —
  //      real OS-level backpressure, memory use stays flat no matter how
  //      long/heavy the render is. Used whenever running inside the desktop app.
  //   2) Browser File System Access API (showSaveFilePicker) — streams to disk,
  //      used in a regular browser tab when supported (Chrome/Edge).
  //   3) Plain download (Blob + <a download>) — everything is built up in
  //      memory first, only path available in unsupported browsers (Safari,
  //      older Firefox). Fine for short renders; can run out of memory on
  //      very long/dense ones (Black MIDI, Rush E) — see fastStart note below.
  let writableStream = null;
  let useFSA = false;
  let useElectronStream = false;
  let electronStreamId = null;
  let _exportVideoEnc = null, _exportAudioEnc = null; // do sprzątania po błędzie (finally)
  let saveDestName = null; // filename shown in the center render modal, when known

  if (isElectronRenderer()) {
    try {
      const res = await electronIpc.invoke('render-save-start', {
        suggestedName: (midiBaseName || 'better_piano_render') + '.' + ext,
        ext
      });
      if (res.canceled) return; // user closed the native save dialog — nothing was touched yet
      if (res.error) throw new Error(res.error);
      electronStreamId = res.streamId;
      useElectronStream = true;
      saveDestName = res.path || ((midiBaseName || 'better_piano_render') + '.' + ext);
    } catch (err) {
      console.warn('Electron native save failed, falling back to browser save:', err);
      useElectronStream = false;
      electronStreamId = null;
    }
  }

  if (!useElectronStream && hasFileSystemAccess()) {
    try {
      const fileHandle = await window.showSaveFilePicker({
        suggestedName: (midiBaseName || 'better_piano_render') + '.' + ext,
        types: [{ description: ext.toUpperCase() + ' video', accept: { [mimeType]: ['.' + ext] } }]
      });
      writableStream = await fileHandle.createWritable();
      useFSA = true;
      saveDestName = fileHandle.name || ((midiBaseName || 'better_piano_render') + '.' + ext);
    } catch (err) {
      if (err && err.name === 'AbortError') {
        return; // user cancelled the save dialog — nothing was touched yet
      }
      console.warn('File System Access API unavailable, falling back to download:', err);
      useFSA = false;
      writableStream = null;
    }
  }

  // Bounds how many chunks can be written-but-not-yet-confirmed-flushed when
  // using the Electron path, mirroring waitForQueue()'s role for the video/
  // audio encoders below — without this, mp4-muxer's StreamTarget could hand
  // us chunks faster than fs.createWriteStream can drain them to disk, and
  // the resulting backlog of pending IPC writes would grow unbounded.
  let electronPendingWrites = 0;
  let electronWriteError = null;
  let electronBytesWritten = 0; // expected next write position — our fs.createWriteStream is append-only
  const waitForElectronWrites = async (maxPending) => {
    while (electronPendingWrites > maxPending) {
      await new Promise(r => setTimeout(r, 0));
    }
  };
  const writeElectronChunk = (data, position) => {
    // fastStart: 'fragmented' (set below) guarantees mp4-muxer's StreamTarget
    // writes strictly in order with no seeking-back to patch earlier bytes
    // (that's what makes fragmented output streamable in the first place —
    // unlike 'in-memory'/false, which do need to seek back). Our save
    // pipeline is a plain append-only fs.createWriteStream, so verify that
    // assumption holds instead of silently writing a corrupt file if it
    // doesn't.
    if (position !== electronBytesWritten) {
      electronWriteError = electronWriteError || new Error(
        'Internal error: video muxer tried to write out of order (expected offset ' +
        electronBytesWritten + ', got ' + position + '). Rendering aborted to avoid a corrupt file.'
      );
      return;
    }
    // Copy out of mp4-muxer's (possibly reused/pooled) buffer before handing
    // it to IPC, and only send the actually-used byte range.
    const copy = data.slice().buffer;
    electronBytesWritten += data.byteLength;
    electronPendingWrites++;
    electronIpc.invoke('render-save-chunk', { streamId: electronStreamId, chunk: copy })
      .catch(err => { electronWriteError = electronWriteError || err; })
      .finally(() => { electronPendingWrites--; });
  };

  const abortSave = async () => {
    if (useElectronStream && electronStreamId) {
      try { await electronIpc.invoke('render-save-abort', electronStreamId); } catch (e) {  }
    } else if (useFSA && writableStream) {
      try { await writableStream.abort(); } catch (e) {  }
    }
  };

  // Everything below temporarily overrides visibleKeysCount/keyOffset to
  // "full keyboard" for the export (see savedVisibleKeysCount below) and
  // only puts them back via restoreCanvas(). Every early-return path
  // already calls restoreCanvas() itself, but if anything in here throws
  // (codec setup, encoder, muxer, disk write, etc.) execution used to jump
  // straight out of the function and skip restoreCanvas() entirely —
  // leaving the live preview permanently stuck rendering all `keysTotal`
  // keys even though the Visible keys / Key offset sliders still showed
  // whatever the user had set before rendering. The try/finally below
  // guarantees the override is always undone, no matter how this exits.
  let restoreCanvas = () => {};
  try {

  const fps        = parseInt(document.getElementById('renderFps').value)       || 60;
  const mbps       = parseFloat(document.getElementById('renderBitrate').value) || 8;
  const totalTime  = midiDuration + noteDelay + 2.5;
  const totalFrames = Math.max(1, Math.ceil(totalTime * fps));

  stopWaterfall();
  resetLiveStateForRender();
  particles = [];

  audioElement.pause();
  audioElement.currentTime = 0;

  const selectedRes = parseInt(document.getElementById('renderResolution').value) || 1920;
  let baseW, baseH;
  if (formatMode === "shorts") {
    baseH = selectedRes;
    baseW = Math.round(selectedRes * 9 / 16 / 2) * 2;
  } else {
    baseW = selectedRes;
    baseH = Math.round(selectedRes * 9 / 16 / 2) * 2;
  }
  const supersample = getExportSupersample();

  const previewW = canvas.width;
  const previewH = canvas.height;

  // NOTE: visibleKeysCount/keyOffset are intentionally left as-is here —
  // the render uses whatever the "Visible keys" / "Key offset" sliders are
  // currently set to, instead of forcing the full keyboard like before.
  const savedVisibleKeysCount = visibleKeysCount;
  const savedKeyOffset = keyOffset;

  // Exported video is always baseW x baseH. Sharpness only controls an internal higher-res scratch canvas
  // that gets downsampled into the fixed output — layout stays identical, only crispness changes.
  const MAX_RENDER_LONG_EDGE = 4096; // cap on the internal supersample canvas, purely for browser/GPU perf
  let renderW = Math.round(baseW * supersample / 2) * 2;
  let renderH = Math.round(baseH * supersample / 2) * 2;
  const longEdge = Math.max(renderW, renderH);
  let wasClamped = false;
  if (longEdge > MAX_RENDER_LONG_EDGE) {
    const clamp = MAX_RENDER_LONG_EDGE / longEdge;
    renderW = Math.round(renderW * clamp / 2) * 2;
    renderH = Math.round(renderH * clamp / 2) * 2;
    wasClamped = true;
  }
  // IMPORTANT: this must stay relative to REFERENCE_PIANO_WIDTH (the resolution all the
  // "fixed pixel" draw sizes were tuned against), NOT renderW/baseW. renderW/baseW is only
  // the internal supersample ratio (from the "Sharpness" setting) and is identical whether
  // you export at 720p or 8K — so using it here made particle size, piano key corner
  // radius, falling-note speed, glow/line widths etc. stay at a constant pixel size no
  // matter which output resolution was picked, while the canvas itself got much bigger.
  // Result: at higher output resolutions those elements took up a *smaller* fraction of
  // the frame — particles looked smaller, piano keys looked squarer/more angular (their
  // corner radius barely visible next to a much wider key), and notes appeared to fall
  // slower (same px/sec crossing a much taller canvas). Scaling against a fixed reference
  // width instead means the export looks the same proportionally at every resolution.
  renderScale = renderW / REFERENCE_PIANO_WIDTH;
  canvas.width  = renderW;
  canvas.height = renderH;
  pianoHeight = computePianoHeight();
  pianoY = canvas.height - pianoHeight;
  saberY = pianoY - 2;
  markPianoBaseDirty();
  recomputeVisibleKeyLists();

  // Fixed-size output canvas: this — not the supersampled `canvas` above —
  // is what actually gets encoded into the video, so output dimensions never
  // move when sharpness changes.
  const outputCanvas = document.createElement('canvas');
  outputCanvas.width = baseW;
  outputCanvas.height = baseH;
  const outputCtx = outputCanvas.getContext('2d', { alpha: true });
  outputCtx.imageSmoothingEnabled = true;
  outputCtx.imageSmoothingQuality = 'high';

  restoreCanvas = () => {
    canvas.width  = previewW;
    canvas.height = previewH;
    renderScale = canvas.width / REFERENCE_PIANO_WIDTH;
    pianoHeight = computePianoHeight();
    pianoY = canvas.height - pianoHeight;
    saberY = pianoY - 2;

    visibleKeysCount = savedVisibleKeysCount;
    keyOffset = savedKeyOffset;
    const visibleKeysEl = document.getElementById('visibleKeys');
    const keyOffsetEl = document.getElementById('keyOffset');
    if (visibleKeysEl) visibleKeysEl.value = visibleKeysCount;
    if (keyOffsetEl) keyOffsetEl.value = keyOffset;
    const keyCountDisplayEl = document.getElementById('keyCountDisplay');
    const keyOffsetDisplayEl = document.getElementById('keyOffsetDisplay');
    if (keyCountDisplayEl) keyCountDisplayEl.textContent = visibleKeysCount;
    if (keyOffsetDisplayEl) keyOffsetDisplayEl.textContent = keyOffset;

    markPianoBaseDirty();
    recomputeVisibleKeyLists();
    resumeTextureVideoPlayback();
    drawWaterfall(0);
  };

  isRendering = true;
  renderAbort = false;

  document.getElementById('renderProgressWrap').style.display = 'block';
  document.getElementById('renderProgressBar').value = 0;
  const initialStatusText = wasClamped
    ? `Preparing encoder... (internal supersampling capped at ${canvas.width}×${canvas.height}; output stays ${baseW}×${baseH})`
    : 'Preparing encoder...';
  document.getElementById('renderStatusText').textContent = initialStatusText;
  document.getElementById('renderBtn').textContent = '⏹ Stop Render';
  updateRenderSupportUI();

  // Centered modal replaces the sidebar for the duration of the render.
  setRenderModalStatus(initialStatusText);
  setRenderModalDest(
    saveDestName ? ('Rendering to: ' + saveDestName) : 'Will download automatically when finished'
  );
  updateRenderModalProgress(0, null);
  showRenderCenterModal();
  let renderLoopStartWallTime = null; // set once the frame loop actually begins, for the time-remaining estimate

  // The encoded video is always baseW x baseH now (fixed by "Resolution"),
  // regardless of the sharpness/supersample setting, so bitrate is driven
  // directly by the user's Mbps setting rather than scaled by supersample.
  const videoBitrate = Math.round(mbps * 1_000_000);

  const videoCodec = await pickVideoCodec(baseW, baseH, videoBitrate, fps);
  if (!videoCodec) {
    alert('Your browser/GPU does not support ' + ext.toUpperCase() + ' encoding at ' + baseW + '×' + baseH + '. Pick a lower "Resolution" in the Render panel and try again.');
    isRendering = false;
    document.getElementById('renderBtn').textContent = '🎬 Render video';
    updateRenderSupportUI();
    hideRenderCenterModal();
    await abortSave();
    restoreCanvas();
    return;
  }

  if (typeof window.prepareHandsForRender === 'function') {
    try {
      await window.prepareHandsForRender((txt) => {
        const _el = document.getElementById('renderStatusText'); if (_el) _el.textContent = txt;
        setRenderModalStatus(txt);
      });
    } catch (err) { console.warn('prepareHandsForRender failed:', err); }
  }

  let audioBuffer = null;
  let audioCodec = null;
  const wantAnyAudio = audioLoaded || (useSoundFont && !!sfEngine.rawBuffer) || (!!bgVideo && !!bgVideoUrl && bgVideoVolume > 0);
  if (wantAnyAudio) {
    const mixingText = 'Mixing audio (SoundFont notes + backing track + background video)...';
    document.getElementById('renderStatusText').textContent = mixingText;
    setRenderModalStatus(mixingText);
    try {
      audioBuffer = await renderMixedAudioForExport(totalTime);
    } catch (err) {
      console.error('Audio mix threw:', err);
      audioBuffer = null;
    }
    if (!audioBuffer) {
      alert('Could not prepare audio for the render. The video will be rendered WITHOUT sound. Open the browser console (F12) for the exact error — if a backing track is loaded, try a different audio file (e.g. re-export it as MP3 or WAV).');
    } else {
      audioCodec = await pickAudioCodec(containerFormat, audioBuffer.numberOfChannels, audioBuffer.sampleRate, 160_000);
      if (!audioCodec) {
        alert('This browser does not support audio encoding (WebCodecs AudioEncoder) for this audio format (' + audioBuffer.numberOfChannels + ' ch, ' + audioBuffer.sampleRate + ' Hz). The video will be rendered WITHOUT sound. Use a recent Chrome or Edge to get sound in the video.');
      }
    }
  }

  const MuxerLib = containerFormat === 'webm' ? window.WebMMuxer : window.Mp4Muxer;
  const target = useElectronStream
    ? new MuxerLib.StreamTarget({ onData: (data, position) => writeElectronChunk(data, position) })
    : useFSA
      ? new MuxerLib.FileSystemWritableFileStreamTarget(writableStream)
      : new MuxerLib.ArrayBufferTarget();

  const muxerOptions = {
    target,
    video: { codec: videoCodec.muxCodec, width: baseW, height: baseH, frameRate: fps },
    audio: audioCodec ? { codec: audioCodec.muxCodec, numberOfChannels: audioBuffer.numberOfChannels, sampleRate: audioBuffer.sampleRate } : undefined
  };
  if (containerFormat === 'mp4') {
    // 'in-memory' fastStart needs the ENTIRE encoded video buffered in RAM
    // until finalize() (it has to know final sizes to write the moov header
    // before the mdat data). For short/simple MIDI files that's a few
    // hundred MB and fine, but for very long/dense renders (Black MIDI,
    // Rush E, high resolution+bitrate) it can balloon to multiple GB and
    // crash the tab right at finalize()/blob-creation — exactly the
    // "Finishing encoding..." / "Writing final bytes..." freeze. 'fragmented'
    // writes moof+mdat boxes incrementally as each ~2s chunk of samples is
    // ready (see keyFrameEvery above), so peak memory stays bounded no
    // matter how long/heavy the render is, regardless of target type.
    muxerOptions.fastStart = 'fragmented';
  }
  const muxer = new MuxerLib.Muxer(muxerOptions);

  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: e => console.error('VideoEncoder error:', e)
  });
  _exportVideoEnc = videoEncoder;
  videoEncoder.configure({
    codec: videoCodec.codec,
    width: baseW,
    height: baseH,
    bitrate: videoBitrate,
    framerate: fps,
    hardwareAcceleration: videoCodec.hardwareAcceleration,
    // Nie zmienia rozdzielczości/bitrate/FPS — to tylko preferencja kodera:
    // 'realtime' koduje szybciej (mniej czasu na optymalizację kompresji
    // per klatka) przy tym samym bitrate/rozdzielczości/FPS, więc obraz i
    // wszystkie efekty wyglądają tak samo jak przy zwykłym renderze.
    ...(fastEncode ? { latencyMode: 'realtime' } : {})
  });

  let audioEncoder = null;
  if (audioCodec) {
    try {
      audioEncoder = _exportAudioEnc = new AudioEncoder({
        output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
        error: e => console.error('AudioEncoder error:', e)
      });
      audioEncoder.configure({
        codec: audioCodec.encoderCodec,
        numberOfChannels: audioBuffer.numberOfChannels,
        sampleRate: audioBuffer.sampleRate,
        bitrate: 160_000
      });
    } catch (err) {
      console.error('AudioEncoder configure failed:', err);
      alert('Setting up the audio encoder failed (' + err.message + '). The video will be rendered WITHOUT sound.');
      audioEncoder = null;
      audioCodec = null;
    }
  }

  const waitForQueue = async (encoder, maxQueue) => {
    while (encoder.encodeQueueSize > maxQueue) {
      await new Promise(r => setTimeout(r, 0));
    }
  };

  let audioEncodePromise = Promise.resolve();
  if (audioEncoder && audioBuffer) {
    audioEncodePromise = (async () => {
      const chunkFrames = 4096;
      const channels = audioBuffer.numberOfChannels;
      const sampleRate = audioBuffer.sampleRate;
      const channelData = [];
      for (let c = 0; c < channels; c++) channelData.push(audioBuffer.getChannelData(c));

      // audioOffset is already baked into audioBuffer by renderMixedAudioForExport(); don't apply it again here.
      let frameCursor = 0;

      const encodeBlock = async (planar, frames) => {
        const timestamp = Math.round((frameCursor / sampleRate) * 1e6);
        await waitForQueue(audioEncoder, 30);
        const audioData = new AudioData({
          format: 'f32-planar',
          sampleRate,
          numberOfFrames: frames,
          numberOfChannels: channels,
          timestamp,
          data: planar
        });
        try {
          audioEncoder.encode(audioData);
        } finally {
          audioData.close();
        }
        frameCursor += frames;
      };

      for (let start = 0; start < audioBuffer.length; start += chunkFrames) {
        if (renderAbort) break;
        const frames = Math.min(chunkFrames, audioBuffer.length - start);
        const planar = new Float32Array(frames * channels);
        for (let c = 0; c < channels; c++) {
          planar.set(channelData[c].subarray(start, start + frames), c * frames);
        }
        await encodeBlock(planar, frames);
      }
    })();
  }

  const frameInterval = 1 / fps;
  const keyFrameEvery = Math.max(1, Math.round(fps * 2));
  let lastProgressUpdate = 0;
  let lastProgressFrame = 0;
  let smoothedFramesPerSec = null; // EMA of recent encode pace, for the time-remaining estimate

  // The saber "Preset 3" video is normally loaded lazily on first draw; make sure it is
  // loaded and decodable BEFORE frame 0, otherwise the first export frames silently
  // fall back to the procedural blade.
  if (noteTextureStyle === "refract" || keyTextureStyle === "refract") {
    if (!refractVideoLoadAttempted) initRefractVideo();
    for (let w = 0; w < 200 && !refractVideoOk() && !(refractVideo && refractVideo.error); w++) {
      await new Promise(r => setTimeout(r, 50));
    }
  }
  if (saberEnabled && saberStyle === "preset3") {
    if (!saberVideoLoadAttempted) initSaberVideo();
    for (let w = 0; w < 200 && !saberVideoOk() && !(saberVideo && saberVideo.error); w++) {
      await new Promise(r => setTimeout(r, 50));
    }
  }

  for (let i = 0; i < totalFrames; i++) {
    if (renderAbort) break;

    const t = i * frameInterval;
    await syncAllTextureVideosToRenderTime(t);
    // Wipe ANY leaked 2D state (a clip() whose save/restore got unbalanced, filter,
    // composite mode, shadow...). A leaked clip makes the background clear only
    // cover part of the canvas, so old notes stay "burned in" and later draws
    // (saber) only show inside the clip rectangle.
    if (typeof ctx.reset === 'function') ctx.reset();
    else { canvas.width = canvas.width; }
    drawWaterfall(t, frameInterval);

    // Downsamples the supersampled canvas into the fixed output size — this is the actual "sharpness" effect.
    outputCtx.clearRect(0, 0, baseW, baseH);
    outputCtx.drawImage(canvas, 0, 0, renderW, renderH, 0, 0, baseW, baseH);

    // Czekamy na kolejkę PRZED utworzeniem VideoFrame (klatka nie wisi w pamięci GPU podczas
    // oczekiwania), a close() w finally gwarantuje zwolnienie także gdy encode() rzuci błąd.
    await waitForQueue(videoEncoder, 24);
    const frame = new VideoFrame(outputCanvas, {
      timestamp: Math.round(i * (1e6 / fps)),
      duration: Math.round(1e6 / fps)
    });
    try {
      videoEncoder.encode(frame, { keyFrame: i % keyFrameEvery === 0 });
    } finally {
      frame.close();
    }

    // Keep the disk-write backlog bounded on the Electron path — same idea
    // as waitForQueue() above, just for "chunks handed to fs.createWriteStream
    // but not yet drained" instead of "frames handed to the encoder but not
    // yet encoded". Also surfaces any write error (e.g. disk full) promptly
    // instead of silently continuing to render a doomed file.
    if (useElectronStream) {
      if (electronWriteError) throw electronWriteError;
      await waitForElectronWrites(16);
    }

    const now = performance.now();
    if (renderLoopStartWallTime === null) renderLoopStartWallTime = now;
    if (now - lastProgressUpdate > 80 || i === totalFrames - 1) {
      const pct = (i + 1) / totalFrames;
      const statusText =
        (useFSA || useElectronStream ? 'Rendering & saving frame ' : 'Rendering frame ') + (i + 1) + ' of ' + totalFrames + '...';
      document.getElementById('renderProgressBar').value = pct;
      document.getElementById('renderStatusText').textContent = statusText + ' ' + Math.round(pct * 100) + '%';

      // Time remaining: track only the pace since the LAST update, not the
      // lifetime average — otherwise a slow patch (dense notes/particles)
      // permanently drags the average down and the estimate climbs forever
      // even once things speed back up. Smooth that instantaneous pace with
      // an EMA so it doesn't jump around update-to-update.
      const framesDone = i + 1;
      const intervalSec = (now - (lastProgressUpdate || renderLoopStartWallTime)) / 1000;
      const framesSinceLastUpdate = framesDone - lastProgressFrame;
      if (intervalSec > 0 && framesSinceLastUpdate > 0) {
        const instFramesPerSec = framesSinceLastUpdate / intervalSec;
        smoothedFramesPerSec = smoothedFramesPerSec === null
          ? instFramesPerSec
          : (smoothedFramesPerSec * 0.75 + instFramesPerSec * 0.25);
      }
      lastProgressUpdate = now;
      lastProgressFrame = framesDone;

      const remainingSec = smoothedFramesPerSec ? (totalFrames - framesDone) / smoothedFramesPerSec : null;

      setRenderModalStatus(statusText);
      updateRenderModalProgress(pct, remainingSec);

      await new Promise(r => setTimeout(r, 0));
    }
  }

  if (renderAbort) {
    document.getElementById('renderStatusText').textContent = '⛔ Render stopped.';
    document.getElementById('renderBtn').textContent = '🎬 Render video';
    updateRenderSupportUI();
    isRendering = false;
    videoEncoder.close();
    if (audioEncoder) audioEncoder.close();
    hideRenderCenterModal();
    await abortSave();
    restoreCanvas();
    return;
  }

  document.getElementById('renderStatusText').textContent = 'Finishing encoding...';
  setRenderModalStatus('Finishing encoding...');
  updateRenderModalProgress(1, 0);
  await audioEncodePromise;
  await videoEncoder.flush();
  if (audioEncoder) await audioEncoder.flush();
  muxer.finalize();

  if (useElectronStream) {
    document.getElementById('renderStatusText').textContent = 'Writing final bytes to disk...';
    await waitForElectronWrites(0); // drain any writes still in flight
    if (electronWriteError) throw electronWriteError;
    await electronIpc.invoke('render-save-finish', electronStreamId);
    document.getElementById('renderStatusText').textContent = '✅ Done! Saved to disk.';
  } else if (useFSA) {
    document.getElementById('renderStatusText').textContent = 'Writing final bytes to disk...';
    await writableStream.close();
    document.getElementById('renderStatusText').textContent = '✅ Done! Saved to disk.';
  } else {
    const { buffer } = muxer.target;
    const blob = new Blob([buffer], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = (midiBaseName || 'better_piano_render') + '.' + ext;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    document.getElementById('renderStatusText').textContent = '✅ Done! ' + ext.toUpperCase() + ' is downloading…';
  }

  document.getElementById('renderBtn').textContent = '🎬 Render video';
  updateRenderSupportUI();
  document.getElementById('renderProgressBar').value = 1;
  isRendering = false;

  restoreCanvas();
  } catch (err) {
    console.error('Video render failed:', err);
    const msg = (err && err.message) ? err.message : String(err);
    const looksLikeOOM = /out of memory|allocation failed|array buffer allocation/i.test(msg);
    alert(
      'Rendering failed: ' + msg + '\n\n' +
      (looksLikeOOM
        ? 'This looks like the browser ran out of memory, which happens on very long/dense renders (e.g. Black MIDI, Rush E) at high resolution or bitrate. Try: lowering Resolution/Bitrate, using Chrome/Edge\'s "Save As" dialog (streams to disk instead of buffering in RAM) if you weren\'t already, or closing other tabs.'
        : 'Check the browser console (F12) for details.')
    );
    await abortSave();
  } finally {
    // Belt-and-braces: no matter which branch above ran (success, abort,
    // early "unsupported codec" return, or an uncaught error just above),
    // make sure the UI and the temporarily-overridden keyboard state are
    // always put back. restoreCanvas() just re-applies the saved values,
    // so calling it again here after a branch that already called it is a
    // harmless no-op.
    // Enkoder zostawiony po błędzie trzyma sprzętowy kodek (NVENC/QuickSync) do odświeżenia strony.
    for (const enc of [_exportVideoEnc, _exportAudioEnc]) {
      try { if (enc && enc.state !== 'closed') enc.close(); } catch (e) { /* już zamknięty */ }
    }
    document.getElementById('renderProgressWrap').style.display = 'none';
    document.getElementById('renderBtn').textContent = '🎬 Render video';
    updateRenderSupportUI();
    isRendering = false;
    hideRenderCenterModal();
    restoreCanvas();
  }
}

function stopOfflineRender() {
  renderAbort = true;
}

// ————————————————————————————————————————————————————————————————
// FFmpeg render through a small Node.js server (render-server.js)
//
// The page draws every frame and POSTs the raw RGBA pixels to render-server.js (Node.js, no dependencies) on 127.0.0.1; that process
// feeds ffmpeg (hardware H.264 when the machine has it: NVENC / Quick Sync / AMF / VideoToolbox, otherwise x264).
//   * Tauri app:  the bundled node ("binaries/node" sidecar) is started with render-server.js from the app's resources; the save dialog
//                 is the native Tauri one (needs "withGlobalTauri": true and the shell + dialog plugins, see TAURI_RENDER.md).
//   * Development / browser:  run  `node render-server.js`  once; the page finds it on http://127.0.0.1:17888.
// When no server can be reached the Render button falls back to the built-in WebCodecs render (startOfflineRender).
// ————————————————————————————————————————————————————————————————
const FF_DEV_PORT = 17888;
let ffBase = null;            // http://127.0.0.1:PORT of the running render server
let ffInfo = null;            // last /probe answer { ok, best, label, encoders, version, ... }
let ffChild = null;           // the sidecar process when the Tauri app started it
let ffAudioFirst = true;      // the first audio chunk of a render resets the server's temp audio file

function ffLabel() { return (ffInfo && ffInfo.label) ? ffInfo.label : 'FFmpeg'; }

async function ffProbeAt(base) {
  try {
    const r = await fetch(base + '/probe', { cache: 'no-store' });
    if (!r.ok) return null;
    return await r.json();
  } catch (e) { return null; }
}

// Tauri: start the bundled node with render-server.js and wait for its "RENDER_SERVER_READY <port>" line.
async function ffStartSidecar() {
  const T = window.__TAURI__;
  if (!T || !T.shell || !T.shell.Command || !T.path || !T.path.resolveResource) return null;
  let script;
  try { script = await T.path.resolveResource('render-server.js'); } catch (e) { console.warn('render-server.js not found in the app resources:', e); return null; }
  return await new Promise(async (resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    try {
      const cmd = T.shell.Command.sidecar('binaries/node', [script, '--port', '0', '--exit-on-stdin-close']);
      cmd.stdout.on('data', (line) => { const m = /RENDER_SERVER_READY (\d+)/.exec(String(line)); if (m) finish('http://127.0.0.1:' + m[1]); });
      cmd.stderr.on('data', (line) => console.warn('[render-server]', String(line).trim()));
      cmd.on('close', () => { ffChild = null; ffBase = null; finish(null); });
      cmd.on('error', (e) => { console.warn('render-server sidecar error:', e); finish(null); });
      ffChild = await cmd.spawn();
    } catch (e) { console.warn('could not start the node sidecar:', e); finish(null); }
    setTimeout(() => finish(null), 10000);
  });
}

// Finds (or starts) the render server. Returns the probe info or null.
async function ffEnsure() {
  if (ffBase) { const p = await ffProbeAt(ffBase); if (p) { ffInfo = p; return p; } ffBase = null; }
  let base = 'http://127.0.0.1:' + FF_DEV_PORT, p = await ffProbeAt(base);
  if (!p) { base = await ffStartSidecar(); p = base ? await ffProbeAt(base) : null; }
  if (!p) return null;
  ffBase = base; ffInfo = p;
  return p;
}

async function ffPost(path, body, isJson) {
  const r = await fetch(ffBase + path, { method: 'POST', body: isJson ? JSON.stringify(body || {}) : body });
  if (r.status === 204) return null;
  let j = null; try { j = await r.json(); } catch (e) { /* empty */ }
  if (!r.ok) throw new Error((j && j.error) || ('render server: HTTP ' + r.status));
  return j;
}

// Same call shape the render code always used: invoke(command, args)
async function ffInvoke(cmd, args) {
  switch (cmd) {
    case 'ffmpeg_probe': { const p = await ffEnsure(); return !!(p && p.ok); }
    case 'ffmpeg_pick_path': {
      ffAudioFirst = true;
      const T = window.__TAURI__;
      if (T && T.dialog && typeof T.dialog.save === 'function') {                                   // native save dialog in the Tauri app
        return await T.dialog.save({ defaultPath: args.suggestedName, filters: [{ name: 'MP4 video', extensions: ['mp4'] }] });
      }
      return (await ffPost('/pick-path', { name: args.suggestedName }, true)).path;                  // otherwise: a free name in the server's output folder
    }
    case 'ffmpeg_audio_chunk': {
      const q = ffAudioFirst ? '?reset=1' : ''; ffAudioFirst = false;
      return ffPost('/audio' + q, args, false);
    }
    case 'ffmpeg_start': return ffPost('/start', args, true);
    case 'ffmpeg_append_frame': return ffPost('/frame', args, false);
    case 'ffmpeg_finish': return ffPost('/finish', {}, true);
    case 'ffmpeg_abort': return ffPost('/abort', {}, true);
    default: throw new Error('unknown render command ' + cmd);
  }
}
function getTauriInvoke() { return ffInvoke; }

async function ffmpegFastRenderAvailable() {
  try { return !!(await ffInvoke('ffmpeg_probe')); }
  catch (e) { console.warn('render server not available:', e); return false; }
}

// Zwraca true, jeśli render został obsłużony (udany, anulowany lub z błędem),
// false — jeśli trzeba spaść do zwykłego startOfflineRender().
async function startFfmpegRender() {
  const invoke = getTauriInvoke();
  if (!invoke) return false;
  if (!midiLoaded || notes.length === 0) {
    alert('Load a MIDI file first!');
    return true;
  }
  if (isRendering) return true;

  if (!(await ffmpegFastRenderAvailable())) return false;

  const wantAnyAudio = audioLoaded || (useSoundFont && !!sfEngine.rawBuffer) || (!!bgVideo && !!bgVideoUrl && bgVideoVolume > 0);

  const outputPath = await invoke('ffmpeg_pick_path', {
    suggestedName: (midiBaseName || 'better_piano_render') + '.mp4'
  });
  if (!outputPath) return true; // użytkownik anulował dialog zapisu

  let restoreCanvas = () => {};
  let ffmpegStarted = false;
  let audioSent = false;
  try {
    const fps       = parseInt(document.getElementById('renderFps').value)       || 60;
    const mbps      = parseFloat(document.getElementById('renderBitrate').value) || 8;
    const totalTime = midiDuration + noteDelay + 2.5;
    const totalFrames = Math.max(1, Math.ceil(totalTime * fps));
    const frameInterval = 1 / fps;

    stopWaterfall();
    resetLiveStateForRender();
    particles = [];
    audioElement.pause();
    audioElement.currentTime = 0;

    const selectedRes = parseInt(document.getElementById('renderResolution').value) || 1920;
    let baseW, baseH;
    if (formatMode === "shorts") {
      baseH = selectedRes;
      baseW = Math.round(selectedRes * 9 / 16 / 2) * 2;
    } else {
      baseW = selectedRes;
      baseH = Math.round(selectedRes * 9 / 16 / 2) * 2;
    }
    const supersample = getExportSupersample();

    const previewW = canvas.width;
    const previewH = canvas.height;
    const savedVisibleKeysCount = visibleKeysCount;
    const savedKeyOffset = keyOffset;

    const MAX_RENDER_LONG_EDGE = 4096;
    let renderW = Math.round(baseW * supersample / 2) * 2;
    let renderH = Math.round(baseH * supersample / 2) * 2;
    const longEdge = Math.max(renderW, renderH);
    if (longEdge > MAX_RENDER_LONG_EDGE) {
      const clamp = MAX_RENDER_LONG_EDGE / longEdge;
      renderW = Math.round(renderW * clamp / 2) * 2;
      renderH = Math.round(renderH * clamp / 2) * 2;
    }
    renderScale = renderW / REFERENCE_PIANO_WIDTH;
    canvas.width  = renderW;
    canvas.height = renderH;
    pianoHeight = computePianoHeight();
    pianoY = canvas.height - pianoHeight;
    saberY = pianoY - 2;
    markPianoBaseDirty();
    recomputeVisibleKeyLists();

    // Stały canvas wyjściowy baseW x baseH — z niego czytamy piksele dla FFmpeg.
    const outputCanvas = document.createElement('canvas');
    outputCanvas.width = baseW;
    outputCanvas.height = baseH;
    const outputCtx = outputCanvas.getContext('2d', { alpha: true, willReadFrequently: true });
    outputCtx.imageSmoothingEnabled = true;
    outputCtx.imageSmoothingQuality = 'high';

    restoreCanvas = () => {
      setFastFx(false);
      canvas.width  = previewW;
      canvas.height = previewH;
      renderScale = canvas.width / REFERENCE_PIANO_WIDTH;
      pianoHeight = computePianoHeight();
      pianoY = canvas.height - pianoHeight;
      saberY = pianoY - 2;
      visibleKeysCount = savedVisibleKeysCount;
      keyOffset = savedKeyOffset;
      const visibleKeysEl = document.getElementById('visibleKeys');
      const keyOffsetEl = document.getElementById('keyOffset');
      if (visibleKeysEl) visibleKeysEl.value = visibleKeysCount;
      if (keyOffsetEl) keyOffsetEl.value = keyOffset;
      const keyCountDisplayEl = document.getElementById('keyCountDisplay');
      const keyOffsetDisplayEl = document.getElementById('keyOffsetDisplay');
      if (keyCountDisplayEl) keyCountDisplayEl.textContent = visibleKeysCount;
      if (keyOffsetDisplayEl) keyOffsetDisplayEl.textContent = keyOffset;
      markPianoBaseDirty();
      recomputeVisibleKeyLists();
      resumeTextureVideoPlayback();
      drawWaterfall(0);
    };

    setFastFx(true);
    isRendering = true;
    renderAbort = false;
    document.getElementById('renderProgressWrap').style.display = 'block';
    document.getElementById('renderProgressBar').value = 0;
    document.getElementById('renderBtn').textContent = '⏹ Stop Render';
    updateRenderSupportUI();
    setRenderModalStatus('Starting FFmpeg (' + ffLabel() + ')...');
    setRenderModalDest('Rendering to: ' + outputPath);
    updateRenderModalProgress(0, null);
    showRenderCenterModal();

    // Wideo tekstur (refract / saber preset3) musi być gotowe przed klatką 0.
    if (noteTextureStyle === "refract" || keyTextureStyle === "refract") {
      if (!refractVideoLoadAttempted) initRefractVideo();
      for (let w = 0; w < 200 && !refractVideoOk() && !(refractVideo && refractVideo.error); w++) {
        await new Promise(r => setTimeout(r, 50));
      }
    }
    if (saberEnabled && saberStyle === "preset3") {
      if (!saberVideoLoadAttempted) initSaberVideo();
      for (let w = 0; w < 200 && !saberVideoOk() && !(saberVideo && saberVideo.error); w++) {
        await new Promise(r => setTimeout(r, 50));
      }
    }

    // Najpierw model AI palcowania + plan animacji rąk (przed audio i klatką 0).
    if (typeof window.prepareHandsForRender === 'function') {
      try {
        await window.prepareHandsForRender((txt) => {
          const _el = document.getElementById('renderStatusText'); if (_el) _el.textContent = txt;
          setRenderModalStatus(txt);
        });
      } catch (err) { console.warn('prepareHandsForRender failed:', err); }
    }

    // ——— AUDIO: ten sam miks co w zwykłym renderze (SoundFont + backing track +
    // wideo w tle), liczony offline (szybciej niż real-time), potem wysyłany do
    // serwera renderu jako interleaved f32 PCM w kawałkach, ZANIM ruszy ffmpeg_start.
    let audioRate = null;
    let audioChannels = null;
    if (wantAnyAudio) {
      setRenderModalStatus('Mixing audio...');
      document.getElementById('renderStatusText').textContent = 'Mixing audio...';
      let audioBuffer = null;
      try {
        audioBuffer = await renderMixedAudioForExport(totalTime);
      } catch (err) {
        console.error('Audio mix threw:', err);
      }
      if (!audioBuffer) {
        alert('Could not prepare audio. The video will be rendered WITHOUT sound.');
      } else {
        const chs = audioBuffer.numberOfChannels;
        const len = audioBuffer.length;
        const chData = [];
        for (let c = 0; c < chs; c++) chData.push(audioBuffer.getChannelData(c));
        audioRate = audioBuffer.sampleRate;
        audioChannels = chs;
        setRenderModalStatus('Sending audio to FFmpeg...');
        const CHUNK_FRAMES = 131072; // ~1 MB na kanał stereo
        for (let start = 0; start < len; start += CHUNK_FRAMES) {
          const n = Math.min(CHUNK_FRAMES, len - start);
          const inter = new Float32Array(n * chs);
          for (let k = 0; k < n; k++) {
            for (let c = 0; c < chs; c++) inter[k * chs + c] = chData[c][start + k];
          }
          audioSent = true;
          await invoke('ffmpeg_audio_chunk', new Uint8Array(inter.buffer));
          if (renderAbort) break;
        }
      }
      setRenderModalStatus('Starting FFmpeg (' + ffLabel() + ')...');
    }

    await invoke('ffmpeg_start', {
      outputPath: outputPath,
      width: baseW,
      height: baseH,
      fps: fps,
      bitrateKbps: Math.round(mbps * 1000),
      audioRate: audioRate,
      audioChannels: audioChannels
    });
    ffmpegStarted = true;

    let lastProgressUpdate = 0;
    let lastProgressFrame = 0;
    let renderLoopStartWallTime = null;
    let smoothedFramesPerSec = null;

    // Pomiar: ile ms średnio zjada rysowanie, odczyt pikseli i wysyłka do serwera renderu.
    let msSync = 0, msDraw = 0, msRead = 0, msSend = 0;
    // Pipeline na 1 klatkę: wysyłka klatki i wysyłka NASTĘPNEJ nie nakładają się
    // (kolejność klatek musi być zachowana), ale rysowanie następnej klatki
    // trwa równolegle z wysyłką poprzedniej. Pamięć: max 1 klatka w locie.
    let pendingSend = null;
    const flushPending = async () => {
      if (pendingSend) {
        const t0 = performance.now();
        await pendingSend;
        msSend += performance.now() - t0;
        pendingSend = null;
      }
    };

    for (let i = 0; i < totalFrames; i++) {
      if (renderAbort) break;

      let t0 = performance.now();
      const t = i * frameInterval;
      await syncAllTextureVideosToRenderTime(t);
      msSync += performance.now() - t0;
      t0 = performance.now();
      if (typeof ctx.reset === 'function') ctx.reset();
      else { canvas.width = canvas.width; }
      drawWaterfall(t, frameInterval);

      outputCtx.clearRect(0, 0, baseW, baseH);
      outputCtx.drawImage(canvas, 0, 0, renderW, renderH, 0, 0, baseW, baseH);
      msDraw += performance.now() - t0;

      t0 = performance.now();
      const imageData = outputCtx.getImageData(0, 0, baseW, baseH);
      const frameBytes = new Uint8Array(imageData.data.buffer);
      msRead += performance.now() - t0;

      // Poprzednia klatka musi dolecieć, zanim wyślemy następną (kolejność!).
      await flushPending();
      pendingSend = invoke('ffmpeg_append_frame', frameBytes);

      if (i === 59 || (i > 0 && i % 600 === 0)) {
        const n = i + 1;
        console.log('[ffmpeg render] avg ms/frame — videoSync: ' + (msSync / n).toFixed(1) + ', draw: ' + (msDraw / n).toFixed(1) +
          ', getImageData: ' + (msRead / n).toFixed(1) + ', send(wait): ' + (msSend / n).toFixed(1));
        if (bpProf.n) {
          const m = bpProf.n;
          console.log('[drawWaterfall] avg ms/frame — bg+notes: ' + (bpProf.notes / m).toFixed(1) +
            ', piano+keys+particles: ' + (bpProf.rest / m).toFixed(1) +
            ', composite3D: ' + (bpProf.comp3d / m).toFixed(1) +
            ', hands: ' + (bpProf.hands / m).toFixed(1) +
            ', bloom+vignette: ' + (bpProf.post / m).toFixed(1));
        }
      }

      const now = performance.now();
      if (renderLoopStartWallTime === null) renderLoopStartWallTime = now;
      if (now - lastProgressUpdate > 80 || i === totalFrames - 1) {
        const pct = (i + 1) / totalFrames;
        const statusText = 'FFmpeg ' + ffLabel() + ': frame ' + (i + 1) + ' of ' + totalFrames + '... ' + Math.round(pct * 100) + '%';
        document.getElementById('renderProgressBar').value = pct;
        document.getElementById('renderStatusText').textContent = statusText;

        const framesDone = i + 1;
        const intervalSec = (now - (lastProgressUpdate || renderLoopStartWallTime)) / 1000;
        const framesSinceLastUpdate = framesDone - lastProgressFrame;
        if (intervalSec > 0 && framesSinceLastUpdate > 0) {
          const inst = framesSinceLastUpdate / intervalSec;
          smoothedFramesPerSec = smoothedFramesPerSec === null ? inst : (smoothedFramesPerSec * 0.75 + inst * 0.25);
        }
        lastProgressUpdate = now;
        lastProgressFrame = framesDone;
        const remainingSec = smoothedFramesPerSec ? (totalFrames - framesDone) / smoothedFramesPerSec : null;

        setRenderModalStatus(statusText);
        updateRenderModalProgress(pct, remainingSec);
        await new Promise(r => setTimeout(r, 0));
      }
    }

    await flushPending().catch(() => {});
    if (renderAbort) {
      document.getElementById('renderStatusText').textContent = '⛔ Render stopped.';
      await invoke('ffmpeg_abort').catch(console.error);
      ffmpegStarted = false;
      return true;
    }

    document.getElementById('renderStatusText').textContent = 'Finishing MP4...';
    setRenderModalStatus('Finishing MP4...');
    updateRenderModalProgress(1, 0);
    await invoke('ffmpeg_finish');
    ffmpegStarted = false;
    document.getElementById('renderStatusText').textContent = '✅ Done! Saved to disk.';
    document.getElementById('renderProgressBar').value = 1;
    return true;
  } catch (err) {
    console.error('FFmpeg render failed:', err);
    if (ffmpegStarted || audioSent) await invoke('ffmpeg_abort').catch(console.error);
    alert('FFmpeg render failed: ' + ((err && err.message) ? err.message : String(err)));
    return true;
  } finally {
    document.getElementById('renderProgressWrap').style.display = 'none';
    document.getElementById('renderBtn').textContent = '🎬 Render video';
    updateRenderSupportUI();
    isRendering = false;
    hideRenderCenterModal();
    restoreCanvas();
  }
}

// ————————————————————————————————————————————————————————————————
// Electron IPC helper — zostaje, używa go openFileExplorer() (customowy
// eksplorator plików w .exe) do przeglądania dysku.
// ————————————————————————————————————————————————————————————————
// Silnik renderu FFmpeg (prepare-render-folder / save-frame / merge-video
// przez @ffmpeg-installer/ffmpeg + fluent-ffmpeg w main.js) został USUNIĘTY —
// desktopowa .exe nie musi już pakietować/wywoływać FFmpeg. Render — zarówno
// w przeglądarce, jak i w aplikacji desktopowej — leci teraz zawsze przez
// startOfflineRender(): WebCodecs (VideoEncoder/AudioEncoder) + mp4-muxer /
// webm-muxer, w 100% po stronie JS/Chromium, bez żadnego zewnętrznego
// binarki. Te same efekty, ta sama jakość/ustawienia co wcześniej.
function getElectronIpc() {
  try {
    if (typeof require === 'function') {
      const electron = require('electron');
      if (electron && electron.ipcRenderer) return electron.ipcRenderer;
    }
  } catch (e) {  }
  return null;
}
const electronIpc = getElectronIpc();
const isElectronApp = !!electronIpc;

// Jeden przycisk Render, jeden silnik (WebCodecs, bez FFmpeg) — identyczny
// w przeglądarce i w aplikacji desktopowej (Electron/Chromium ma WebCodecs
// tak samo jak Chrome). Żadne ustawienia renderu ani efekty nie są zmieniane.
document.getElementById('renderBtn').onclick = async () => {
  if (isRendering) {
    stopOfflineRender();
    return;
  }
  // First the ffmpeg path (render-server.js running, or started as the Tauri sidecar); when it is not
  // available the normal WebCodecs render is used.
  const handled = await startFfmpegRender();
  if (!handled) startOfflineRender();
};

// "Cancel render" button on the centered render-progress modal (the sidebar,
// and its own Stop button, are hidden for the duration of a render).
const renderModalCancelBtnEl = document.getElementById('renderModalCancelBtn');
if (renderModalCancelBtnEl) {
  renderModalCancelBtnEl.onclick = () => {
    if (!isRendering) return;
    renderModalCancelBtnEl.disabled = true;
    setRenderModalStatus('Stopping render...');
    stopOfflineRender();
  };
}

// ————————————————————————————————————————————————————————————————
// Customowy eksplorator plików (Electron) — zamiast natywnego okna systemu
// operacyjnego, buduje własne UI (#fileExplorerOverlay w player.html) i
// odpytuje main.js o zawartość folderów przez IPC ('fs-list-dir',
// 'fs-list-drives', 'fs-home-dir'). Zwraca Promise<string|null> —
// wybrana ścieżka do pliku, albo null gdy anulowano.
function openFileExplorer(opts) {
  opts = opts || {};
  const title = opts.title || 'Select a file';
  const extensions = opts.extensions || null; // np. ['exe'] — filtr, null = wszystkie pliki

  return new Promise((resolve) => {
    if (!electronIpc) { resolve(null); return; }

    const overlay   = document.getElementById('fileExplorerOverlay');
    const titleEl   = document.getElementById('fileExplorerTitle');
    const upBtn     = document.getElementById('fileExplorerUpBtn');
    const driveSel  = document.getElementById('fileExplorerDriveSelect');
    const pathText  = document.getElementById('fileExplorerPathText');
    const listEl    = document.getElementById('fileExplorerList');
    const selText   = document.getElementById('fileExplorerSelectedText');
    const cancelBtn = document.getElementById('fileExplorerCancelBtn');
    const selectBtn = document.getElementById('fileExplorerSelectBtn');
    const closeBtn  = document.getElementById('fileExplorerCloseBtn');

    if (!overlay) { resolve(null); return; }

    titleEl.textContent = title;
    let currentPath = null;
    let selectedFile = null; // pełna ścieżka do zaznaczonego pliku

    const matchesFilter = (name) => {
      if (!extensions) return true;
      const lower = name.toLowerCase();
      return extensions.some((ext) => lower.endsWith('.' + ext.toLowerCase()));
    };

    const setSelected = (fullPath) => {
      selectedFile = fullPath;
      selText.textContent = fullPath || '';
      selectBtn.disabled = !fullPath;
    };

    const rowEl = (name, isDir, fullPath) => {
      const row = document.createElement('div');
      row.textContent = (isDir ? '📁 ' : '📄 ') + name;
      row.style.cssText = 'padding:6px 16px;cursor:pointer;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
      row.onmouseenter = () => { row.style.background = 'var(--panel-hover)'; };
      row.onmouseleave = () => { if (!row.dataset.selected) row.style.background = ''; };
      if (isDir) {
        row.ondblclick = () => loadDir(fullPath);
        row.onclick = () => setSelected(null);
      } else {
        row.onclick = () => {
          Array.from(listEl.children).forEach((c) => { c.style.background = ''; delete c.dataset.selected; });
          row.style.background = 'var(--navy-soft)';
          row.dataset.selected = '1';
          setSelected(fullPath);
        };
        row.ondblclick = () => { setSelected(fullPath); selectBtn.click(); };
      }
      return row;
    };

    async function loadDir(dirPath) {
      listEl.innerHTML = '<div style="padding:16px;opacity:.6;">Loading…</div>';
      setSelected(null);
      try {
        const res = await electronIpc.invoke('fs-list-dir', dirPath);
        currentPath = res.path;
        pathText.textContent = res.path;
        pathText.title = res.path;
        upBtn.disabled = !res.parent;

        listEl.innerHTML = '';
        const isWin = res.path.includes('\\');
        const sep = isWin ? '\\' : '/';
        const base = res.path.endsWith(sep) ? res.path.slice(0, -1) : res.path;
        const joinPath = (name) => base + sep + name;

        res.folders.forEach((name) => {
          listEl.appendChild(rowEl(name, true, joinPath(name)));
        });
        res.files.filter(matchesFilter).forEach((name) => {
          listEl.appendChild(rowEl(name, false, joinPath(name)));
        });
        if (!res.folders.length && !res.files.filter(matchesFilter).length) {
          listEl.innerHTML = '<div style="padding:16px;opacity:.6;">Empty folder.</div>';
        }
      } catch (err) {
        listEl.innerHTML = '<div style="padding:16px;color:#e08080;">' + (err.message || 'Could not read this folder.') + '</div>';
        upBtn.disabled = true;
      }
    }

    upBtn.onclick = async () => {
      try {
        const res = await electronIpc.invoke('fs-list-dir', currentPath);
        if (res.parent) loadDir(res.parent);
      } catch (e) {  }
    };

    const close = (result) => {
      overlay.style.display = 'none';
      resolve(result);
    };
    cancelBtn.onclick = () => close(null);
    closeBtn.onclick = () => close(null);
    selectBtn.onclick = () => close(selectedFile);
    overlay.onclick = (e) => { if (e.target === overlay) close(null); };

    // Litery dysków (Windows) / korzeń systemu plików (macOS/Linux) do szybkiej nawigacji.
    electronIpc.invoke('fs-list-drives').then((drives) => {
      driveSel.innerHTML = '';
      drives.forEach((d) => {
        const o = document.createElement('option');
        o.value = d; o.textContent = d;
        driveSel.appendChild(o);
      });
    }).catch(() => {  });
    driveSel.onchange = () => loadDir(driveSel.value);

    overlay.style.display = 'flex';
    electronIpc.invoke('fs-home-dir').then((home) => loadDir(home)).catch(() => loadDir(null));
  });
}


let currentSF2 = null;
let midiPlayer = null;

let uiVisible = true;
const uiElement = document.getElementById('ui');

document.addEventListener('keydown', (e) => {
  const tag = document.activeElement.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || document.activeElement.isContentEditable) return;

  // Moved menu-toggle off "H" since it's now a real QWERTY piano key (plays "so").
  if (e.code === "Backquote") {
    uiVisible = !uiVisible;

    if (uiVisible) {
      uiElement.style.display = "block";
    } else {
      uiElement.style.display = "none";
    }
  }
});
document.addEventListener('keydown', (e) => {
  if (e.code !== "Space") return;
  const tag = document.activeElement.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || document.activeElement.isContentEditable) return;
  e.preventDefault();
  document.getElementById('pauseBtn').click();
});

document.addEventListener('keydown', (e) => {
  if(e.key !== "Escape") return;
  const tag = document.activeElement.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || document.activeElement.isContentEditable) return;

  isFullscreen = !isFullscreen;
  updatePianoSize();
});

window.addEventListener('resize', () => {
  if(!isFullscreen) return;
  updatePianoSize();
});

// ---- QWERTY play: computer keyboard plays the piano (Auto Piano layout, do re mi fa so la si) ----
//   White: 1 2 3 4 5 6 7 8 9 0 q w e r t y u i o p a s d f g h j k l z x c v b n m
//   Black (Shift+key), only where a sharp exists:
//          ! @   $ % ^   * (   Q W   T Y   I O P   S D   G H J   L Z   C V B
// [ / ] shift octave. Uses e.code (physical position) for layout independence; e.shiftKey picks white/black.

// Order matches the picture left-to-right; index -> scale degree (0=do..6=si).
const QWERTY_WHITE_ORDER = [
  "Digit1","Digit2","Digit3","Digit4","Digit5","Digit6","Digit7","Digit8","Digit9","Digit0",
  "KeyQ","KeyW","KeyE","KeyR","KeyT","KeyY","KeyU","KeyI","KeyO","KeyP",
  "KeyA","KeyS","KeyD","KeyF","KeyG","KeyH","KeyJ","KeyK","KeyL",
  "KeyZ","KeyX","KeyC","KeyV","KeyB","KeyN","KeyM"
];
// Semitone offset of each solfège degree above C.
const DEGREE_SEMITONES = [0, 2, 4, 5, 7, 9, 11]; // do re mi fa so la si
// Degrees that DO have a sharp above them (every degree except mi and si).
const DEGREE_HAS_SHARP = [true, true, false, true, true, true, false];

// code -> white-key index (0..35) in the row above.
const QWERTY_WHITE_MAP = {};
QWERTY_WHITE_ORDER.forEach((code, i) => { QWERTY_WHITE_MAP[code] = i; });

let qwertyPlayEnabled = true;
let qwertyOctaveShift = 0; // in octaves, relative to the layout's built-in octaves
// index 0 ("1"/do) plays this MIDI note; C4 (60) lands on 's' (the 4th "do"),
// matching the "C4" label shown in the reference layout.
const QWERTY_BASE_MIDI = 24; // C1

// midi -> { liveId }. Read by drawWaterfall() to light up the key + spawn
// particles for as long as it's held.
const qwertyHeldKeys = new Map();
// code -> midi, so keyup can release the exact note that keydown started
// (important if the octave is shifted mid-hold).
const qwertyCodeToMidi = new Map();
// midi -> { osc, gain } — only used when no SoundFont instrument is loaded.
const qwertySynthVoices = new Map();

// QWERTY note bars: same rendering pipeline as file-driven notes (track 0).
let qwertyLiveNotes = []; // { id, midi, held, height, flyOffset }
let qwertyLiveNoteIdSeq = 0;

// -------------------------- Piano pedals --------------------------
// Left = soft (una corda), Middle = sostenuto, Right = sustain (damper) —
// the same left-to-right order as on a real piano.
let sustainOn = false, sostenutoOn = false, softOn = false;
// "No pedals": hides the pedal bar and ignores all pedal input (click, keys, MIDI CC, file data).
let disablePedals = false;
// Which midi notes are currently held down for real (finger on the key),
// as opposed to just still ringing because a pedal is holding them.
const qwertyPhysicallyHeld = new Set();
// Notes captured by sostenuto at the moment it was pressed — these keep
// ringing after their key is released, same as sustain, but ONLY these
// specific notes (not ones played after the pedal went down).
const qwertySostenutoCaptured = new Set();

function qwertyMidiToFreq(midi){
  return 440 * Math.pow(2, (midi - 69) / 12);
}

// velocity: 0-127, optional. QWERTY play has no touch sensitivity so it
// omits this (falls back to a fixed 100); a real MIDI keyboard passes its
// actual key-strike velocity through here for proper touch dynamics.
function qwertyNoteOn(midi, velocity){
  if (midi < 0 || midi > 127) return;
  if (isRendering) return; // piano is not playable while a video is being rendered
  const wasPhysicallyHeld = qwertyPhysicallyHeld.has(midi);
  if (practiceMode && !wasPhysicallyHeld) registerPracticeMistakeIfWrong(midi);
  qwertyPhysicallyHeld.add(midi);
  if (qwertyHeldKeys.has(midi)) {
    // If the key is genuinely still down (e.g. a stray duplicate event),
    // ignore it — we don't want to double-trigger a note that's actually
    // still being held.
    if (wasPhysicallyHeld) return;
    // Key was released but is still ringing via pedal — retrigger instead of swallowing the press.
    qwertyStopNote(midi);
  }
  const liveId = ++qwertyLiveNoteIdSeq;
  qwertyHeldKeys.set(midi, { liveId });
  qwertyLiveNotes.push({ id: liveId, midi, held: true, height: 0, flyOffset: 0 });

  const velRaw = velocity !== undefined ? velocity : 100;

  if (useSoundFont && sfEngine.ready && sfEngine.synth) {
    ensureSharedAudioCtx();
    unlockAudioContext();
    const vel = softOn ? Math.max(1, Math.round(velRaw * 0.55)) : velRaw;
    try { sfEngine.synth.noteOn(0, midi, vel); } catch (e) {}
    return;
  }

  const actx = ensureSharedAudioCtx();
  if (actx.state === 'suspended') actx.resume();
  const osc = actx.createOscillator();
  const gain = actx.createGain();
  osc.type = 'triangle';
  osc.frequency.value = qwertyMidiToFreq(midi);
  gain.gain.value = 0.0001;
  osc.connect(gain);
  gain.connect(actx.destination);
  const now = actx.currentTime;
  // baseGain reflects strike velocity only (not the soft pedal) so the soft
  // pedal can be toggled retroactively on an already-ringing note (see
  // setSoftPedal) without losing how hard the note was originally struck.
  const baseGain = 0.28 * (velRaw / 100);
  const targetGain = softOn ? baseGain * 0.55 : baseGain;
  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(Math.max(0.02, targetGain), now + 0.015);
  osc.start(now);
  qwertySynthVoices.set(midi, { osc, gain, baseGain });
}

// Actually stops sound + flight for a note, bypassing any pedal — used once
// we've already decided (via qwertyNoteOff or a pedal release) that the note
// really should end now.
function qwertyStopNote(midi){
  const info = qwertyHeldKeys.get(midi);
  if (!info) return;
  qwertyHeldKeys.delete(midi);
  qwertySostenutoCaptured.delete(midi);
  const ln = qwertyLiveNotes.find(n => n.id === info.liveId);
  if (ln) ln.held = false;

  if (useSoundFont && sfEngine.ready && sfEngine.synth) {
    try { sfEngine.synth.noteOff(0, midi); } catch (e) {}
    return;
  }

  const v = qwertySynthVoices.get(midi);
  if (v && sharedAudioCtx) {
    const now = sharedAudioCtx.currentTime;
    try {
      v.gain.gain.cancelScheduledValues(now);
      v.gain.gain.setValueAtTime(Math.max(v.gain.gain.value, 0.0001), now);
      v.gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.12);
      v.osc.stop(now + 0.14);
    } catch (e) {}
  }
  qwertySynthVoices.delete(midi);
}

// Called on key-up: the finger left the key, but the note might need to
// keep ringing if a pedal is holding it down.
function qwertyNoteOff(midi){
  if (!qwertyPhysicallyHeld.has(midi)) return;
  qwertyPhysicallyHeld.delete(midi);

  // The on-screen bar always stops growing (and starts flying off) the
  // instant the key is physically released — a pedal changes how long the
  // note *sounds*, never how long its waterfall bar is drawn.
  const info = qwertyHeldKeys.get(midi);
  if (info) {
    const ln = qwertyLiveNotes.find(n => n.id === info.liveId);
    if (ln) ln.held = false;
  }

  const heldByPedal = sustainOn || qwertySostenutoCaptured.has(midi);
  if (heldByPedal) return; // audio keeps ringing — bar itself already stopped growing

  qwertyStopNote(midi);
}

function updatePedalUI(){
  const setPressed = (id, on) => {
    const el = document.getElementById(id);
    if (el) el.classList.toggle('pedal-pressed', on);
  };
  setPressed('pedalSoft', softOn);
  setPressed('pedalSostenuto', sostenutoOn);
  setPressed('pedalSustain', sustainOn);
}

function setSustainPedal(on){
  if (sustainOn === on) return;
  sustainOn = on;
  updatePedalUI();
  if (!on) {
    // Cut every note that's only still ringing because of this pedal.
    for (const midi of Array.from(qwertyHeldKeys.keys())) {
      if (!qwertyPhysicallyHeld.has(midi) && !qwertySostenutoCaptured.has(midi)) {
        qwertyStopNote(midi);
      }
    }
  }
}

function setSostenutoPedal(on){
  if (sostenutoOn === on) return;
  sostenutoOn = on;
  updatePedalUI();
  if (on) {
    // Freeze exactly the notes that are physically down right now.
    for (const midi of qwertyPhysicallyHeld) qwertySostenutoCaptured.add(midi);
  } else {
    for (const midi of Array.from(qwertySostenutoCaptured)) {
      qwertySostenutoCaptured.delete(midi);
      if (!qwertyPhysicallyHeld.has(midi) && !sustainOn) {
        qwertyStopNote(midi);
      }
    }
  }
}

function setSoftPedal(on){
  softOn = on;
  updatePedalUI();
  // Retroactively soften whatever's already ringing through the fallback
  // oscillator synth (SoundFont notes only get the softer velocity on their
  // NEXT note-on — MIDI has no way to "turn down" a note already sounding).
  if (sharedAudioCtx) {
    const now = sharedAudioCtx.currentTime;
    for (const v of qwertySynthVoices.values()) {
      try {
        const base = v.baseGain !== undefined ? v.baseGain : 0.28;
        const target = softOn ? base * 0.55 : base;
        v.gain.gain.cancelScheduledValues(now);
        v.gain.gain.setValueAtTime(v.gain.gain.value, now);
        v.gain.gain.linearRampToValueAtTime(target, now + 0.06);
      } catch (e) {}
    }
  }
}

function qwertyReleaseAll(){
  qwertyPhysicallyHeld.clear();
  qwertySostenutoCaptured.clear();
  for (const midi of Array.from(qwertyHeldKeys.keys())) qwertyStopNote(midi);
  qwertyCodeToMidi.clear();
  sustainOn = false; sostenutoOn = false; softOn = false;
  updatePedalUI();
}

// Grows/flies/draws every live QWERTY note bar, reusing the same color,
// per-track gradient, note texture and outline settings as normal notes
// (all keyed off track 0), so every knob in the "Effects" panel applies.
function updateAndDrawQwertyLiveNotes(curT, dt){
  if (qwertyLiveNotes.length === 0) return;

  const startMidi = firstMidi + keyOffset;
  const endMidi = startMidi + visibleKeysCount - 1;
  const growSpeed = waterfallScale * noteSpeed * renderScale;
  const trCol0 = getQwertyNoteColor();
  const grad2 = qwertyNoteGradientEnabled ? qwertyNoteGradientColor2 : null;

  for (let i = qwertyLiveNotes.length - 1; i >= 0; i--) {
    const ln = qwertyLiveNotes[i];

    if (ln.held) {
      ln.height += growSpeed * dt;
    } else {
      ln.flyOffset += growSpeed * dt;
      // Fully off the top of the screen (plus margin) — done, drop it.
      if (ln.flyOffset > ln.height + canvas.height + 40) {
        qwertyLiveNotes.splice(i, 1);
        continue;
      }
    }

    if (ln.midi < startMidi || ln.midi > endMidi) continue;
    const kFull = keyMap[ln.midi - firstMidi];
    if (!kFull) continue;
    const localObj = keyByMidi.get(ln.midi);
    if (!localObj) continue;

    const isBlackKey = kFull.type === "black";
    let x = localObj.localWIdx * whiteW;
    let w = whiteW - 2;
    if (isBlackKey) {
      x += whiteW - blackW / 2 + blackKeyShift(kFull.note);
      w = blackW;
    }

    let h = Math.max(2 * renderScale, ln.height);
    const y = pianoY - h - ln.flyOffset;
    if (y + h < -20) continue; // above view, but keep updating (handled above)
    // Same fix as the file-driven notes: never draw past the top of the
    // keybed, or translucent keyboard styles let the bar show through.
    if (y + h > pianoY) h = Math.max(0, pianoY - y);
    if (h <= 0 || !(w > 0)) continue;

    let color = isBlackKey ? shadeColor(trCol0, nightMode ? -42 : -22) : (nightMode ? shadeColor(trCol0, 15) : trCol0);
    if (rainbowMode) color = rainbowColor(ln.midi * 12 + curT * 20);

    const rad = Math.max(0, Math.min(w / 2, h / 2, waterfallRadius * renderScale));

    if (noteGlowShadowEnabled) drawNoteGlowShadow(ctx, x, y, w, h, rad, color);
    ctx.save();
    ctx.globalAlpha = 1;
    const glowBrightness = ln.held ? 55 : 30;
    const brightColor = shadeColor(color, glowBrightness);
    ctx.shadowColor = shadeColor(color, glowBrightness + 20);
    ctx.shadowBlur = 14 * renderScale * sceneGlowStrength;
    if (grad2) {
      fillNoteShape(ctx, x, y, w, h, rad, brightColor, buildTwoColorGradient(ctx, x, brightColor, grad2, 0, pianoY));
    } else {
      fillNoteShape(ctx, x, y, w, h, rad, brightColor);
    }
    ctx.restore();

    if (noteTextureStyle === "refract") {
      drawRefractNoteTexture(ctx, x, y, w, h, rad, color, 1.0, ln.midi, grad2);
    } else if (noteTextureStyle === "custom") {
      drawCustomNoteTexture(ctx, x, y, w, h, rad, ln.midi);
    } else {
      const pattern = getNoteTexturePattern(noteTextureStyle);
      if (pattern) {
        ctx.save();
        ctx.globalAlpha = noteTextureStyle === "vfx" ? 0.6 : 0.35;
        ctx.fillStyle = pattern;
        traceNoteShapePath(ctx, x, y, w, h, rad);
        ctx.clip();
        ctx.fillRect(x, y, w, h);
        ctx.restore();
      }
    }

    // Outline: gradient top-to-bottom matching this note's own fill colors,
    // just brightened.
    if (noteOutlineWidth > 0) {
      ctx.save();
      const bottomBase = grad2 || brightColor;
      const glowGrad = ctx.createLinearGradient(x, y, x, y + h);
      glowGrad.addColorStop(0, shadeColor(brightColor, 45));
      glowGrad.addColorStop(1, shadeColor(bottomBase, 45));
      const outlineGrad = ctx.createLinearGradient(x, y, x, y + h);
      outlineGrad.addColorStop(0, shadeColor(brightColor, 55));
      outlineGrad.addColorStop(1, shadeColor(bottomBase, 55));

      ctx.shadowColor = shadeColor(bottomBase, 45);
      ctx.shadowBlur = Math.max(2, noteOutlineWidth * 2.2) * renderScale;
      strokeNoteShape(ctx, x, y, w, h, rad, glowGrad, Math.max(0.6, noteOutlineWidth * 0.5) * renderScale);
      strokeNoteShape(ctx, x, y, w, h, rad, outlineGrad, noteOutlineWidth * renderScale);
      ctx.restore();
    }

    // Drawn last so the side highlight sits in front of the note's own
    // fill/texture/outline instead of being painted over by them.
    if (note3DEnabled) draw3DShading(ctx, x, y, w, h, rad);
  }
}

function isTypingInField(){
  const tag = document.activeElement.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || document.activeElement.isContentEditable;
}

document.addEventListener('keydown', (e) => {
  if (isTypingInField()) return;

  if (e.code === "BracketLeft" || e.code === "BracketRight") {
    e.preventDefault();
    qwertyReleaseAll();
    qwertyOctaveShift += (e.code === "BracketRight" ? 1 : -1);
    qwertyOctaveShift = Math.max(-3, Math.min(3, qwertyOctaveShift));
    updateQwertyOctaveDisplay();
    return;
  }

  // Pedals — bottom-right row, left-to-right just like the real pedals:
  // Comma = soft (una corda), Period = sostenuto, Slash = sustain (damper).
  // Held down for as long as the key is held, exactly like a real pedal.
  if (e.code === "Comma" || e.code === "Period" || e.code === "Slash") {
    e.preventDefault();
    if (e.repeat) return;
    if (e.code === "Comma") setSoftPedal(true);
    else if (e.code === "Period") setSostenutoPedal(true);
    else setSustainPedal(true);
    return;
  }

  if (!qwertyPlayEnabled) return;
  if (e.repeat) return; // avoid OS auto-repeat retriggering the note
  const idx = QWERTY_WHITE_MAP[e.code];
  if (idx === undefined) return;
  e.preventDefault();

  const octaveNum = Math.floor(idx / 7);
  const degree = idx % 7;
  const wantsSharp = e.shiftKey && DEGREE_HAS_SHARP[degree];
  const semitone = DEGREE_SEMITONES[degree] + (wantsSharp ? 1 : 0);

  const midi = QWERTY_BASE_MIDI + (octaveNum + qwertyOctaveShift) * 12 + semitone;
  qwertyCodeToMidi.set(e.code, midi);
  qwertyNoteOn(midi);
});

document.addEventListener('keyup', (e) => {
  if (e.code === "Comma") { setSoftPedal(false); return; }
  if (e.code === "Period") { setSostenutoPedal(false); return; }
  if (e.code === "Slash") { setSustainPedal(false); return; }

  const midi = qwertyCodeToMidi.get(e.code);
  if (midi === undefined) return;
  qwertyCodeToMidi.delete(e.code);
  qwertyNoteOff(midi);
});

// Release everything if the tab loses focus/visibility so a stuck keyup
// (e.g. Alt-tabbing away mid-note) never leaves a note — or a pedal —
// stuck on forever.
window.addEventListener('blur', qwertyReleaseAll);
document.addEventListener('visibilitychange', () => { if (document.hidden) qwertyReleaseAll(); });

// On-screen pedal click toggles like a foot tap (stays down until tapped again), unlike the keyboard hold behavior.
function wirePedalClick(id, setter, getState){
  const el = document.getElementById(id);
  if (!el) return;
  el.addEventListener('click', () => setter(!getState()));
}
wirePedalClick('pedalSoft', setSoftPedal, () => softOn);
wirePedalClick('pedalSostenuto', setSostenutoPedal, () => sostenutoOn);
wirePedalClick('pedalSustain', setSustainPedal, () => sustainOn);

function updateQwertyOctaveDisplay(){
  const el = document.getElementById('qwertyOctaveDisplay');
  if (el) el.textContent = (qwertyOctaveShift > 0 ? "+" : "") + qwertyOctaveShift;
}

const qwertyPlayEnabledEl = document.getElementById('qwertyPlayEnabled');
if (qwertyPlayEnabledEl) {
  qwertyPlayEnabled = qwertyPlayEnabledEl.checked;
  qwertyPlayEnabledEl.onchange = e => {
    qwertyPlayEnabled = e.target.checked;
    if (!qwertyPlayEnabled) qwertyReleaseAll();
  };
}
updateQwertyOctaveDisplay();

const qwertyNoteColorEl = document.getElementById('qwertyNoteColor');
if (qwertyNoteColorEl) {
  qwertyNoteColorEl.value = getQwertyNoteColor();
  qwertyNoteColorEl.oninput = e => { qwertyNoteColor = e.target.value; };
}

const qwertyGradientColorEl = document.getElementById('qwertyGradientColor');
const qwertyGradientEnabledEl = document.getElementById('qwertyGradientEnabled');
if (qwertyGradientColorEl) {
  qwertyGradientColorEl.value = qwertyNoteGradientColor2;
  qwertyGradientColorEl.style.display = qwertyNoteGradientEnabled ? "inline-block" : "none";
  qwertyGradientColorEl.oninput = e => { qwertyNoteGradientColor2 = e.target.value; };
}
if (qwertyGradientEnabledEl) {
  qwertyGradientEnabledEl.checked = qwertyNoteGradientEnabled;
  qwertyGradientEnabledEl.onchange = e => {
    qwertyNoteGradientEnabled = e.target.checked;
    if (qwertyGradientColorEl) qwertyGradientColorEl.style.display = qwertyNoteGradientEnabled ? "inline-block" : "none";
  };
}

// ---- MIDI keyboard play: same pipeline as QWERTY play, fed by the Web MIDI API instead of key codes. ----

let midiPlayEnabled = true;
// Some MIDI pedals report polarity backwards (127=up, 0=down) if powered on already pressed.
// This flag flips which raw value counts as "down" to match the real state.
let invertPedalPolarity = false;
const midiConnectedInputs = new Set(); // input.id -> kept in sync via Set of names for display

function updateMidiStatus(){
  const el = document.getElementById('midiStatus');
  if (!el) return;
  if (!navigator.requestMIDIAccess) {
    el.textContent = "Web MIDI not supported in this browser (try Chrome or Edge)";
    return;
  }
  if (midiConnectedInputs.size === 0) {
    el.textContent = "No MIDI keyboard connected";
  } else {
    el.textContent = "Connected: " + Array.from(midiConnectedInputs).join(", ");
  }
}

function handleMidiMessage(e){
  if (!midiPlayEnabled) return;
  const data = e.data;
  if (!data || data.length < 2) return;
  const command = data[0] & 0xf0;
  const midi = data[1];
  const velocity = data.length > 2 ? data[2] : 0;

  if (command === 0x90 && velocity > 0) {
    qwertyNoteOn(midi, velocity);
  } else if (command === 0x80 || (command === 0x90 && velocity === 0)) {
    qwertyNoteOff(midi);
  } else if (command === 0xB0) {
    // Control Change — CC64/66/67 are the standard sustain / sostenuto /
    // soft (una corda) pedal numbers on virtually every MIDI keyboard and
    // controller, on/off at the halfway point (64), same as a real pedal.
    const pedalDown = invertPedalPolarity ? velocity < 64 : velocity >= 64;
    if (data[1] === 64) setSustainPedal(pedalDown);
    else if (data[1] === 66) setSostenutoPedal(pedalDown);
    else if (data[1] === 67) setSoftPedal(pedalDown);
  }
}

function wireMidiInput(input){
  input.onmidimessage = handleMidiMessage;
  midiConnectedInputs.add(input.name || "MIDI device");
  updateMidiStatus();
}

function unwireMidiInput(input){
  midiConnectedInputs.delete(input.name || "MIDI device");
  updateMidiStatus();
}

if (navigator.requestMIDIAccess) {
  navigator.requestMIDIAccess().then((access) => {
    for (const input of access.inputs.values()) wireMidiInput(input);
    access.onstatechange = (e) => {
      const port = e.port;
      if (!port || port.type !== "input") return;
      if (port.state === "connected") wireMidiInput(port);
      else { unwireMidiInput(port); qwertyReleaseAll(); }
    };
    updateMidiStatus();
  }).catch(() => updateMidiStatus());
} else {
  updateMidiStatus();
}

const midiPlayEnabledEl = document.getElementById('midiPlayEnabled');
if (midiPlayEnabledEl) {
  midiPlayEnabled = midiPlayEnabledEl.checked;
  midiPlayEnabledEl.onchange = e => {
    midiPlayEnabled = e.target.checked;
    if (!midiPlayEnabled) qwertyReleaseAll();
  };
}

const invertPedalPolarityEl = document.getElementById('invertPedalPolarity');
if (invertPedalPolarityEl) {
  invertPedalPolarity = invertPedalPolarityEl.checked;
  invertPedalPolarityEl.onchange = e => {
    invertPedalPolarity = e.target.checked;
    // Flipping this mid-hold would otherwise leave a pedal latched exactly
    // backwards until the next physical movement — force every pedal back
    // up right away so the change takes effect cleanly.
    setSustainPedal(false);
    setSostenutoPedal(false);
    setSoftPedal(false);
  };
}

const autoPedalFromMidiEl = document.getElementById('autoPedalFromMidi');
if (autoPedalFromMidiEl) {
  autoPedalFromMidi = autoPedalFromMidiEl.checked;
  autoPedalFromMidiEl.onchange = e => {
    autoPedalFromMidi = e.target.checked;
    // Turning it off mid-song shouldn't leave a pedal visually stuck down.
    if (!autoPedalFromMidi) {
      setSustainPedal(false);
      setSostenutoPedal(false);
      setSoftPedal(false);
    }
  };
}

// "No pedals" is now purely visual — hides the pedal bar graphics; pedal input still works underneath.
function applyPedalBarVisibility(){
  const bar = document.getElementById('pedalBar');
  if (bar) bar.style.display = disablePedals ? 'none' : '';
}
const disablePedalsEl = document.getElementById('disablePedals');
if (disablePedalsEl) {
  disablePedals = disablePedalsEl.checked;
  applyPedalBarVisibility();
  disablePedalsEl.onchange = e => {
    disablePedals = e.target.checked;
    applyPedalBarVisibility();
  };
}

// perf monitor state: must be declared BEFORE animate() runs for the first time (TDZ otherwise)
let perfAccumTime = 0;
let perfAccumFrames = 0;
let perfLastTick = 0;
let perfWarm = 0;
let perfBad = 0, perfGood = 0;

let lastFrameTime = performance.now();
function animate(){
  requestAnimationFrame(animate);
  const now = performance.now();
  const dt = Math.min(0.05, Math.max(0, (now - lastFrameTime) / 1000));
  lastFrameTime = now;

  if (isRendering) return;

  let curT = 0;
  if(playing && !paused){
    curT = (performance.now() / 1000) - startTime;
    curT = applySectionLoop(curT);
    if (practiceMode) curT = applyPracticeGate(curT, dt);
    // Note scheduling itself runs on its own background-safe interval (see
    // backgroundPlaybackTick below) so sound keeps going when this rAF loop
    // is throttled/paused by the browser in a hidden tab — only the visuals
    // are driven from here.
    drawWaterfall(curT, dt);
    perfMonitorTick(dt, true);
    if(curT > midiDuration + noteDelay + 1) stopWaterfall();
  } else {
    // Idle redraws capped to ~20fps to save CPU/GPU; full framerate resumes while QWERTY play is active.
    const qwertyActive = qwertyHeldKeys.size > 0 || qwertyLiveNotes.length > 0;
    const keysAnimating = view3DActive() && window.Piano3DScene.isAnimating && window.Piano3DScene.isAnimating();
    if (qwertyActive || keysAnimating || now - lastIdleDrawTime >= 50) {
      lastIdleDrawTime = now;
      drawWaterfall(0, dt);
      perfMonitorTick(dt, qwertyActive);
    }
  }
}
let lastIdleDrawTime = 0;
animate();

// Note-on/note-off scheduling and MIDI-driven pedals used to be driven only from inside the
// requestAnimationFrame loop above. Browsers throttle (often fully pause) rAF callbacks once
// the tab is hidden/backgrounded, which silently stopped playback the moment you switched away.
// setInterval is throttled too (down to ~1/sec in a long-backgrounded tab) but keeps firing,
// so audio keeps advancing instead of going silent — this is the actual audio "clock" now;
// the rAF loop above only draws.
setInterval(() => {
  if (!playing || paused || isRendering) return;
  let curT = (performance.now() / 1000) - startTime;
  curT = applySectionLoop(curT);
  if (practiceMode) curT = applyPracticeGate(curT, 1 / 60);
  triggerNotesForTime(curT);
  updatePedalsFromMidi(curT);
  if (curT > midiDuration + noteDelay + 1) stopWaterfall();
}, 30);

// Some browsers suspend the shared AudioContext (or otherwise stall audio) when a tab is
// hidden for a while; resume it the moment the tab becomes visible/audible again, and
// immediately catch the note-scheduling clock up so nothing feels delayed on return.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  unlockAudioContext();
  if (playing && !paused) {
    let curT = (performance.now() / 1000) - startTime;
    curT = applySectionLoop(curT);
    if (practiceMode) curT = applyPracticeGate(curT, 1 / 60);
    triggerNotesForTime(curT);
    updatePedalsFromMidi(curT);
  }
});

const SETTINGS_STORAGE_KEY = "betterPiano.settings.v2";

function collectSettings() {
  let _pb = null; try { _pb = (perfBase && perfSaved) ? perfBase : null; } catch (e) {}   // perfBase is declared further down (TDZ before that)
  const _pa = _pb ? _pb.particleAmount : particleAmount, _pbl = _pb ? _pb.particleBlur : particleBlur,
        _plag = _pb ? _pb.lagDisablerEnabled : lagDisablerEnabled, _pcol = _pb ? _pb.particleCollisionsEnabled : particleCollisionsEnabled;
  return {
    particleType, particleAmount: _pa, particleSize, particleSpeed, particleAlpha, particleLifetime,
    particleHelixAmount, helixEnabled, particleSideways,
    particleEmitterSize, particleSpiralSpeed,
    particleVelocityRandom, particleVelocitySpread, particleVelocityResponse,
    particleLifeRandom, particleSizeRandom, particleGlow,
    disableParticles, particleBlur: _pbl,
    pianoAlpha, keyLightAmt, nightMode, rainbowMode, ghostNotes, bounceParticles, particlesUp,
    gravity, turbulenceAmount, lagDisablerEnabled: _plag,
    particleDrag, vectorFieldScale, vectorFieldEvolutionSpeed, particlePhysicsTimeFactor,
    windStrength, windAngle, windGust,
    magnetStrength, magnetSource,
    wallBounceEnabled, particleCollisionsEnabled: _pcol,
    noteSpeed, noteDelay, tempoValue, markKeysNotes, autoPedalFromMidi, disablePedals, saberStyle, waterfallRadius, noteOutlineWidth, pianoHeightScale,
    saberEnabled, saberThickness, saberGlow, saberColor, saberPianoGlow,
    saberFlickerSpeed, saberWaveAmount, saberYOffset, saberEmbersEnabled, saberEmbersAmount, saberAdditiveBlend,
    noteTextureStyle, noteShapeStyle, note3DEnabled, noteGlowShadowEnabled, noteGlowShadowDepth, noteGlowShadowBlur, noteGlowShadowOpacity, noteGlowShadowStyle, noteGlowShadowUseAccent, noteGlowShadowColor, noteGlowShadowAutoAngle, noteGlowShadowAngle, sceneGlowStrength, vignetteEnabled, vignetteStrength, bloomEnabled, bloomStrength, keyTextureStyle, keyGlowStyle, keySpikeEnabled, keySpikeStyle, keySpikeScale, keySpikeSway, keySpikeIntensity, keySpikeFadeDuration, keySpikeFlickerSpeed, keySpikeGlow, keySpikeColorMix, keySpikeFireHeight, keySpikeFireCoreSize, keySpikeFireEmbers, keySpikeClassicRayLength, keySpikeClassicCoreSize, keySpikeClassicHaloSize, pianoStyle, refractZoom, refractStrength, refractFadeRate,
    bgColor, watermarkEnabled, watermarkText, watermarkPosition, watermarkStyle, watermarkFont, watermarkSize, watermarkColor, watermarkUseAccent, watermarkOpacity, watermarkAngle, watermarkBlend, watermarkReactive,
    bgImageFit, bgImageDim, bgVideoVolume,
    keysTotal, visibleKeysCount, keyOffset,
    trackColors, trackGradientEnabled, trackGradientColor2, autoQuality, maxParticles: _pb ? _pb.maxParticles : maxParticles,
    formatMode, sheetMusicMode, qwertyNoteColor, qwertyNoteGradientEnabled, qwertyNoteGradientColor2,
    view3D, view3DTilt, view3DParallax, povCam, povZoom
  };
}

let autosaveIndicatorTimer = null;
function flashAutosaveIndicator() {
  const el = document.getElementById('autosaveIndicator');
  if (!el) return;
  el.textContent = "saved ✓";
  el.classList.add('active');
  clearTimeout(autosaveIndicatorTimer);
  autosaveIndicatorTimer = setTimeout(() => {
    el.textContent = "settings saved";
    el.classList.remove('active');
  }, 1200);
}

function saveSettingsToStorage() {
  try {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(collectSettings()));
    flashAutosaveIndicator();
  } catch (err) {
    console.warn("Failed to save settings:", err);
  }
}

// Clamps a restored value into a safe range — guards against corrupted/stale saved settings that could spawn unbounded particles and lock the tab.
function clampNum(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function applySettings(preset) {
  if (!preset) return;

  const ALLOWED_PARTICLE_TYPES = ["ember","orb","smoke","spark","comet","ring","flake","spikes","star","swirl","square","bolt","diamond","bubble"];
  particleType = ALLOWED_PARTICLE_TYPES.includes(preset.particleType) ? preset.particleType : particleType;
  particleAmount = clampNum(preset.particleAmount, 0, 500, particleAmount);
  particleSize = clampNum(preset.particleSize, 0, 16, particleSize);
  particleSpeed = clampNum(preset.particleSpeed, 0, 3, particleSpeed);
  particleAlpha = clampNum(preset.particleAlpha, 0, 1, particleAlpha);
  particleLifetime = clampNum(preset.particleLifetime, 20, 80, particleLifetime);
  particleHelixAmount = clampNum(preset.particleHelixAmount, 0, 3, particleHelixAmount);
  helixEnabled = preset.helixEnabled ?? helixEnabled;
  particleSideways = clampNum(preset.particleSideways, 0, 3, particleSideways);
  particleEmitterSize = clampNum(preset.particleEmitterSize, 0, 100, particleEmitterSize);
  particleSpiralSpeed = clampNum(preset.particleSpiralSpeed, 0, 300, particleSpiralSpeed);
  particleVelocityRandom = clampNum(preset.particleVelocityRandom, 0, 100, particleVelocityRandom);
  particleVelocitySpread = clampNum(preset.particleVelocitySpread, 0, 100, particleVelocitySpread);
  particleVelocityResponse = clampNum(preset.particleVelocityResponse, 0, 100, particleVelocityResponse);
  particleLifeRandom = clampNum(preset.particleLifeRandom, 0, 100, particleLifeRandom);
  particleSizeRandom = clampNum(preset.particleSizeRandom, 0, 100, particleSizeRandom);
  particleGlow = clampNum(preset.particleGlow, 0, 20, particleGlow);
  disableParticles = preset.disableParticles ?? disableParticles;
  particleBlur = preset.particleBlur ?? particleBlur;

  pianoAlpha = clampNum(preset.pianoAlpha, 0, 1, pianoAlpha);
  keyLightAmt = clampNum(preset.keyLightAmt, 0, 1, keyLightAmt);
  nightMode = preset.nightMode ?? nightMode;
  rainbowMode = preset.rainbowMode ?? rainbowMode;
  ghostNotes = preset.ghostNotes ?? ghostNotes;
  bounceParticles = preset.bounceParticles ?? bounceParticles;
  particlesUp = preset.particlesUp ?? particlesUp;

  gravity = clampNum(preset.gravity, -0.5, 0.5, gravity);
  turbulenceAmount = clampNum(preset.turbulenceAmount, 0, 100, turbulenceAmount);
  lagDisablerEnabled = preset.lagDisablerEnabled ?? lagDisablerEnabled;
  particleDrag = clampNum(preset.particleDrag, 0, 100, particleDrag);
  vectorFieldScale = clampNum(preset.vectorFieldScale, 10, 300, vectorFieldScale);
  vectorFieldEvolutionSpeed = clampNum(preset.vectorFieldEvolutionSpeed, 0, 300, vectorFieldEvolutionSpeed);
  particlePhysicsTimeFactor = clampNum(preset.particlePhysicsTimeFactor, 10, 300, particlePhysicsTimeFactor);

  windStrength = clampNum(preset.windStrength, 0, 2, windStrength);
  windAngle = clampNum(preset.windAngle, 0, 360, windAngle);
  windGust = preset.windGust ?? windGust;
  magnetStrength = clampNum(preset.magnetStrength, -2, 2, magnetStrength);
  const ALLOWED_MAGNET_SOURCES = ["mouse","center","piano"];
  magnetSource = ALLOWED_MAGNET_SOURCES.includes(preset.magnetSource) ? preset.magnetSource : magnetSource;
  wallBounceEnabled = preset.wallBounceEnabled ?? wallBounceEnabled;
  particleCollisionsEnabled = preset.particleCollisionsEnabled ?? particleCollisionsEnabled;

  noteSpeed = clampNum(preset.noteSpeed, 0.3, 100, noteSpeed);
  noteDelay = clampNum(preset.noteDelay, 0, 10, noteDelay);
  tempoValue = clampNum(preset.tempoValue, 30, 220, tempoValue);
  markKeysNotes = preset.markKeysNotes ?? markKeysNotes;
  autoPedalFromMidi = preset.autoPedalFromMidi ?? autoPedalFromMidi;
  disablePedals = preset.disablePedals ?? disablePedals;
  applyPedalBarVisibility();
  const ALLOWED_SABER_STYLES = ["neon","gold","fire","toxic","violet","prism","dynamic","preset3"];
  saberStyle = ALLOWED_SABER_STYLES.includes(preset.saberStyle) ? preset.saberStyle : saberStyle;
  waterfallRadius = clampNum(preset.waterfallRadius, 0, 20, waterfallRadius);
  noteOutlineWidth = clampNum(preset.noteOutlineWidth, 0, 10, noteOutlineWidth);
  pianoHeightScale = clampNum(preset.pianoHeightScale, 0.5, 2.5, pianoHeightScale);

  saberEnabled = preset.saberEnabled ?? saberEnabled;
  saberThickness = clampNum(preset.saberThickness, 0.4, 2.5, saberThickness);
  saberGlow = clampNum(preset.saberGlow, 0, 2, saberGlow);
  saberColor = preset.saberColor ?? saberColor;
  saberPianoGlow = clampNum(preset.saberPianoGlow, 0, 2, saberPianoGlow);
  saberFlickerSpeed = clampNum(preset.saberFlickerSpeed, 0.1, 3, saberFlickerSpeed);
  saberWaveAmount = clampNum(preset.saberWaveAmount, 0, 3, saberWaveAmount);
  saberYOffset = clampNum(preset.saberYOffset, -60, 60, saberYOffset);
  saberEmbersEnabled = typeof preset.saberEmbersEnabled === "boolean" ? preset.saberEmbersEnabled : saberEmbersEnabled;
  saberEmbersAmount = clampNum(preset.saberEmbersAmount, 0, 3, saberEmbersAmount);
  saberAdditiveBlend = typeof preset.saberAdditiveBlend === "boolean" ? preset.saberAdditiveBlend : saberAdditiveBlend;

  const ALLOWED_NOTE_TEXTURES = ["none","classic","diagonal","carbon","grid","glass","scales","vfx","refract","custom"];
  noteTextureStyle = ALLOWED_NOTE_TEXTURES.includes(preset.noteTextureStyle) ? preset.noteTextureStyle : noteTextureStyle;
  noteShapeStyle = ["rect","diamond","capsule","hexagon","parallelogram","arrow","chevron","scallop","bone"].includes(preset.noteShapeStyle) ? preset.noteShapeStyle : noteShapeStyle;
  note3DEnabled = typeof preset.note3DEnabled === "boolean" ? preset.note3DEnabled : note3DEnabled;
  noteGlowShadowEnabled = typeof preset.noteGlowShadowEnabled === "boolean" ? preset.noteGlowShadowEnabled : noteGlowShadowEnabled;
  noteGlowShadowDepth = clampNum(preset.noteGlowShadowDepth, 0, 30, noteGlowShadowDepth);
  noteGlowShadowBlur = clampNum(preset.noteGlowShadowBlur, 0, 60, noteGlowShadowBlur);
  noteGlowShadowOpacity = clampNum(preset.noteGlowShadowOpacity, 0, 1, noteGlowShadowOpacity);
  noteGlowShadowStyle = ["glow","realistic","double"].includes(preset.noteGlowShadowStyle) ? preset.noteGlowShadowStyle : noteGlowShadowStyle;
  noteGlowShadowUseAccent = typeof preset.noteGlowShadowUseAccent === "boolean" ? preset.noteGlowShadowUseAccent : noteGlowShadowUseAccent;
  noteGlowShadowColor = preset.noteGlowShadowColor ?? noteGlowShadowColor;
  noteGlowShadowAutoAngle = typeof preset.noteGlowShadowAutoAngle === "boolean" ? preset.noteGlowShadowAutoAngle : noteGlowShadowAutoAngle;
  noteGlowShadowAngle = clampNum(preset.noteGlowShadowAngle, -60, 60, noteGlowShadowAngle);
  sceneGlowStrength = clampNum(preset.sceneGlowStrength, 0, 2, sceneGlowStrength);
  vignetteEnabled = typeof preset.vignetteEnabled === "boolean" ? preset.vignetteEnabled : vignetteEnabled;
  vignetteStrength = clampNum(preset.vignetteStrength, 0, 1, vignetteStrength);
  bloomEnabled = typeof preset.bloomEnabled === "boolean" ? preset.bloomEnabled : bloomEnabled;
  bloomStrength = clampNum(preset.bloomStrength, 0, 1, bloomStrength);
  const ALLOWED_KEY_TEXTURES = ["none","ivory","wood","marble","carbon","brushed","vfx","refract"];
  keyTextureStyle = ALLOWED_KEY_TEXTURES.includes(preset.keyTextureStyle) ? preset.keyTextureStyle : keyTextureStyle;
  const ALLOWED_KEY_GLOWS = ["track","gold","ice","fire","toxic","rainbow"];
  keyGlowStyle = ALLOWED_KEY_GLOWS.includes(preset.keyGlowStyle) ? preset.keyGlowStyle : keyGlowStyle;
  keySpikeEnabled = preset.keySpikeEnabled ?? keySpikeEnabled;
  keySpikeStyle = ["classic","fire"].includes(preset.keySpikeStyle) ? preset.keySpikeStyle : keySpikeStyle;
  keySpikeScale = clampNum(preset.keySpikeScale, 0.4, 2, keySpikeScale);
  keySpikeSway = clampNum(preset.keySpikeSway, 0, 2, keySpikeSway);
  keySpikeIntensity = clampNum(preset.keySpikeIntensity, 0.2, 2, keySpikeIntensity);
  keySpikeFadeDuration = clampNum(preset.keySpikeFadeDuration, 0.05, 1.5, keySpikeFadeDuration);
  keySpikeFlickerSpeed = clampNum(preset.keySpikeFlickerSpeed, 0.2, 3, keySpikeFlickerSpeed);
  keySpikeGlow = clampNum(preset.keySpikeGlow, 0, 2.5, keySpikeGlow);
  keySpikeColorMix = clampNum(preset.keySpikeColorMix, 0, 2, keySpikeColorMix);
  keySpikeFireHeight = clampNum(preset.keySpikeFireHeight, 1, 3.5, keySpikeFireHeight);
  keySpikeFireCoreSize = clampNum(preset.keySpikeFireCoreSize, 0.3, 0.9, keySpikeFireCoreSize);
  keySpikeFireEmbers = Math.round(clampNum(preset.keySpikeFireEmbers, 0, 8, keySpikeFireEmbers));
  keySpikeClassicRayLength = clampNum(preset.keySpikeClassicRayLength, 0.5, 2, keySpikeClassicRayLength);
  keySpikeClassicCoreSize = clampNum(preset.keySpikeClassicCoreSize, 0.5, 2, keySpikeClassicCoreSize);
  keySpikeClassicHaloSize = clampNum(preset.keySpikeClassicHaloSize, 0.5, 2, keySpikeClassicHaloSize);
  const ALLOWED_PIANO_STYLES = ["classic","modern","neon","vintage","glass","deluxe"];
  pianoStyle = ALLOWED_PIANO_STYLES.includes(preset.pianoStyle) ? preset.pianoStyle : pianoStyle;
  refractZoom = clampNum(preset.refractZoom, 1, 5, refractZoom);
  refractStrength = clampNum(preset.refractStrength, 0, 0.15, refractStrength);
  refractFadeRate = clampNum(preset.refractFadeRate, 3, 60, refractFadeRate);

  bgColor = preset.bgColor ?? bgColor;
  watermarkEnabled = preset.watermarkEnabled ?? watermarkEnabled;
  watermarkText = preset.watermarkText ?? watermarkText;
  watermarkPosition = preset.watermarkPosition ?? watermarkPosition;
  watermarkStyle = preset.watermarkStyle ?? watermarkStyle;
  watermarkFont = preset.watermarkFont ?? watermarkFont;
  watermarkSize = clampNum(preset.watermarkSize, 0.5, 2.5, watermarkSize);
  watermarkColor = preset.watermarkColor ?? watermarkColor;
  watermarkUseAccent = typeof preset.watermarkUseAccent === "boolean" ? preset.watermarkUseAccent : watermarkUseAccent;
  watermarkOpacity = clampNum(preset.watermarkOpacity, 0.1, 1, watermarkOpacity);
  watermarkAngle = clampNum(preset.watermarkAngle, -90, 90, watermarkAngle);
  watermarkBlend = preset.watermarkBlend ?? watermarkBlend;
  watermarkReactive = typeof preset.watermarkReactive === "boolean" ? preset.watermarkReactive : watermarkReactive;
  bgImageFit = preset.bgImageFit ?? bgImageFit;
  bgImageDim = clampNum(preset.bgImageDim, 0, 0.9, bgImageDim);
  bgVideoVolume = clampNum(preset.bgVideoVolume, 0, 1, bgVideoVolume);
  if (bgVideo) { bgVideo.volume = bgVideoVolume; bgVideo.muted = bgVideoVolume === 0; }

  const ALLOWED_KEY_COUNTS = [88, 128, 256];
  if (preset.keysTotal && ALLOWED_KEY_COUNTS.includes(preset.keysTotal) && preset.keysTotal !== keysTotal) {
    const sizeSel = document.getElementById('pianoKeysCount');
    if (sizeSel) sizeSel.value = String(preset.keysTotal);
    setKeysTotal(preset.keysTotal);
  }
  visibleKeysCount = Math.min(keysTotal, clampNum(preset.visibleKeysCount, 1, keysTotal, visibleKeysCount));
  keyOffset = Math.min(keysTotal - visibleKeysCount, clampNum(preset.keyOffset, 0, keysTotal, keyOffset));

  if (preset.trackColors && Array.isArray(preset.trackColors)) {
    trackColors = preset.trackColors.slice(0, 64);
  }
  if (preset.trackGradientEnabled && Array.isArray(preset.trackGradientEnabled)) {
    trackGradientEnabled = preset.trackGradientEnabled.slice(0, 64).map(v => !!v);
  }
  if (preset.trackGradientColor2 && Array.isArray(preset.trackGradientColor2)) {
    trackGradientColor2 = preset.trackGradientColor2.slice(0, 64);
  }
  qwertyNoteColor = preset.qwertyNoteColor ?? qwertyNoteColor;
  const qwertyNoteColorElApply = document.getElementById('qwertyNoteColor');
  if (qwertyNoteColorElApply) qwertyNoteColorElApply.value = getQwertyNoteColor();
  qwertyNoteGradientEnabled = preset.qwertyNoteGradientEnabled ?? qwertyNoteGradientEnabled;
  qwertyNoteGradientColor2 = preset.qwertyNoteGradientColor2 ?? qwertyNoteGradientColor2;
  { const geEl = document.getElementById('qwertyGradientEnabled'); if (geEl) geEl.checked = qwertyNoteGradientEnabled; }
  { const gcEl = document.getElementById('qwertyGradientColor'); if (gcEl) { gcEl.value = qwertyNoteGradientColor2; gcEl.style.display = qwertyNoteGradientEnabled ? "inline-block" : "none"; } }

  autoQuality = preset.autoQuality ?? autoQuality;
  // No hard UI slider caps maxParticles, but it still has to stay bounded —
  // this is the field spawnParticles()'s lag-disabler guard relies on.
  maxParticles = clampNum(preset.maxParticles, 0, 2000, maxParticles);

  formatMode = preset.formatMode ?? formatMode;
  sheetMusicMode = preset.sheetMusicMode ?? sheetMusicMode;
  view3D = (preset.view3D ?? view3D) && !!(window.Piano3DScene && window.Piano3DScene.available());
  view3DTilt = clampNum(preset.view3DTilt, 0, 89, view3DTilt);
  view3DParallax = clampNum(preset.view3DParallax, 0, 100, view3DParallax);
  povCam = !!(preset.povCam ?? povCam);
  povZoom = clampNum(preset.povZoom, 0, 100, povZoom);

  const setVal = (id, v) => { const el = document.getElementById(id); if (el && v !== undefined) el.value = v; };
  const setChecked = (id, v) => { const el = document.getElementById(id); if (el && v !== undefined) el.checked = v; };

  setChecked('autoQuality', autoQuality);

  setVal('particleType', particleType);
  setVal('particleAmount', particleAmount);
  setVal('particleSize', particleSize);
  setVal('particleSpeed', particleSpeed);
  setVal('particleAlpha', particleAlpha);
  setVal('particleLifetime', particleLifetime);
  setVal('particleHelix', particleHelixAmount);
  setChecked('helixEnabled', helixEnabled);
  setVal('particleSideways', particleSideways);
  setVal('particleEmitterSize', particleEmitterSize);
  setVal('particleSpiralSpeed', particleSpiralSpeed);
  setVal('particleVelocityRandom', particleVelocityRandom);
  setVal('particleVelocitySpread', particleVelocitySpread);
  setVal('particleVelocityResponse', particleVelocityResponse);
  setVal('particleLifeRandom', particleLifeRandom);
  setVal('particleSizeRandom', particleSizeRandom);
  setVal('particleGlow', particleGlow);
  setChecked('disableParticles', disableParticles);
  setChecked('particleBlur', particleBlur);

  setVal('pianoAlpha', pianoAlpha);
  setVal('keyLight', keyLightAmt);
  setChecked('nightMode', nightMode);
  setChecked('rainbowMode', rainbowMode);
  setChecked('ghostNotes', ghostNotes);
  setChecked('bounceParticles', bounceParticles);
  setChecked('particlesUp', particlesUp);

  setVal('gravity', gravity);
  setVal('turbulence', turbulenceAmount);
  setVal('particleDrag', particleDrag);
  setVal('vectorFieldScale', vectorFieldScale);
  setVal('vectorFieldEvolutionSpeed', vectorFieldEvolutionSpeed);
  setVal('particlePhysicsTimeFactor', particlePhysicsTimeFactor);
  setChecked('lagDisabler', lagDisablerEnabled);

  setVal('windStrength', windStrength);
  setVal('windAngle', windAngle);
  setChecked('windGust', windGust);
  setVal('magnetStrength', magnetStrength);
  setVal('magnetSource', magnetSource);
  setChecked('wallBounce', wallBounceEnabled);
  setChecked('particleCollisions', particleCollisionsEnabled);

  setVal('noteSpeed', noteSpeed);
  setVal('noteDelay', noteDelay);
  setVal('tempo', tempoValue);
  setChecked('markKeysNotes', markKeysNotes);
  setChecked('autoPedalFromMidi', autoPedalFromMidi);
  setChecked('disablePedals', disablePedals);
  setVal('saberStyle', saberStyle);
  setChecked('saberEnabled', saberEnabled);
  setVal('saberThickness', saberThickness);
  setVal('saberGlow', saberGlow);
  setVal('saberColor', saberColor);
  setVal('saberPianoGlow', saberPianoGlow);
  setVal('saberFlickerSpeed', saberFlickerSpeed);
  setVal('saberWaveAmount', saberWaveAmount);
  setVal('saberYOffset', saberYOffset);
  setChecked('saberEmbersEnabled', saberEmbersEnabled);
  setVal('saberEmbersAmount', saberEmbersAmount);
  setChecked('saberAdditiveBlend', saberAdditiveBlend);
  setVal('noteRoundness', waterfallRadius);
  setVal('noteOutlineWidth', noteOutlineWidth);
  document.getElementById('noteOutlineDisplay').textContent = noteOutlineWidth + 'px';
  setVal('pianoHeightScale', Math.round(pianoHeightScale * 100));
  document.getElementById('pianoHeightDisplay').textContent = Math.round(pianoHeightScale * 100) + '%';
  setVal('noteTextureStyle', noteTextureStyle);
  setVal('noteShapeStyle', noteShapeStyle);
  setChecked('note3DEnabled', note3DEnabled);
  setChecked('noteGlowShadowEnabled', noteGlowShadowEnabled);
  setVal('noteGlowShadowDepth', noteGlowShadowDepth);
  document.getElementById('noteGlowShadowDepthDisplay').textContent = noteGlowShadowDepth + 'px';
  setVal('noteGlowShadowBlur', noteGlowShadowBlur);
  document.getElementById('noteGlowShadowBlurDisplay').textContent = noteGlowShadowBlur + 'px';
  setVal('noteGlowShadowOpacity', noteGlowShadowOpacity);
  document.getElementById('noteGlowShadowOpacityDisplay').textContent = noteGlowShadowOpacity.toFixed(2);
  setVal('noteGlowShadowStyle', noteGlowShadowStyle);
  setChecked('noteGlowShadowUseAccent', noteGlowShadowUseAccent);
  setVal('noteGlowShadowColor', noteGlowShadowColor);
  { const row = document.getElementById('noteGlowShadowColorRow'); if (row) row.style.display = noteGlowShadowUseAccent ? "none" : ""; }
  setChecked('noteGlowShadowAutoAngle', noteGlowShadowAutoAngle);
  setVal('noteGlowShadowAngle', noteGlowShadowAngle);
  { const disp = document.getElementById('noteGlowShadowAngleDisplay'); if (disp) disp.textContent = Math.round(noteGlowShadowAngle) + '°'; }
  { const row = document.getElementById('noteGlowShadowAngleRow'); if (row) row.style.display = noteGlowShadowAutoAngle ? "none" : ""; }
  setVal('sceneGlowStrength', sceneGlowStrength);
  { const disp = document.getElementById('sceneGlowStrengthDisplay'); if (disp) disp.textContent = sceneGlowStrength.toFixed(1) + 'x'; }
  setVal('keyTextureStyle', keyTextureStyle);
  setVal('refractZoom', refractZoom);
  { const disp = document.getElementById('refractZoomDisplay'); if(disp) disp.textContent = refractZoom.toFixed(1) + "x"; }
  setVal('refractStrength', refractStrength);
  setVal('refractFadeRate', refractFadeRate);
  { const disp = document.getElementById('refractFadeRateDisplay'); if(disp) disp.textContent = String(Math.round(refractFadeRate)); }
  { const disp = document.getElementById('refractStrengthDisplay'); if(disp) disp.textContent = refractStrength.toFixed(3); }
  setVal('keyGlowStyle', keyGlowStyle);
  setChecked('keySpikeEnabled', keySpikeEnabled);
  setVal('keySpikeStyle', keySpikeStyle);
  setVal('keySpikeScale', keySpikeScale);
  { const disp = document.getElementById('keySpikeScaleDisplay'); if (disp) disp.textContent = keySpikeScale.toFixed(2) + 'x'; }
  setVal('keySpikeSway', keySpikeSway);
  { const disp = document.getElementById('keySpikeSwayDisplay'); if (disp) disp.textContent = keySpikeSway.toFixed(2) + 'x'; }
  setVal('keySpikeIntensity', keySpikeIntensity);
  { const disp = document.getElementById('keySpikeIntensityDisplay'); if (disp) disp.textContent = keySpikeIntensity.toFixed(2) + 'x'; }
  setVal('keySpikeFadeDuration', keySpikeFadeDuration);
  { const disp = document.getElementById('keySpikeFadeDurationDisplay'); if (disp) disp.textContent = keySpikeFadeDuration.toFixed(2) + 's'; }
  setVal('keySpikeFlickerSpeed', keySpikeFlickerSpeed);
  { const disp = document.getElementById('keySpikeFlickerSpeedDisplay'); if (disp) disp.textContent = keySpikeFlickerSpeed.toFixed(2) + 'x'; }
  setVal('keySpikeGlow', keySpikeGlow);
  { const disp = document.getElementById('keySpikeGlowDisplay'); if (disp) disp.textContent = keySpikeGlow.toFixed(2) + 'x'; }
  setVal('keySpikeColorMix', keySpikeColorMix);
  { const disp = document.getElementById('keySpikeColorMixDisplay'); if (disp) disp.textContent = keySpikeColorMix.toFixed(2) + 'x'; }
  setVal('keySpikeFireHeight', keySpikeFireHeight);
  { const disp = document.getElementById('keySpikeFireHeightDisplay'); if (disp) disp.textContent = keySpikeFireHeight.toFixed(2) + 'x'; }
  setVal('keySpikeFireCoreSize', keySpikeFireCoreSize);
  { const disp = document.getElementById('keySpikeFireCoreSizeDisplay'); if (disp) disp.textContent = keySpikeFireCoreSize.toFixed(2) + 'x'; }
  setVal('keySpikeFireEmbers', keySpikeFireEmbers);
  { const disp = document.getElementById('keySpikeFireEmbersDisplay'); if (disp) disp.textContent = keySpikeFireEmbers; }
  setVal('keySpikeClassicRayLength', keySpikeClassicRayLength);
  { const disp = document.getElementById('keySpikeClassicRayLengthDisplay'); if (disp) disp.textContent = keySpikeClassicRayLength.toFixed(2) + 'x'; }
  setVal('keySpikeClassicCoreSize', keySpikeClassicCoreSize);
  { const disp = document.getElementById('keySpikeClassicCoreSizeDisplay'); if (disp) disp.textContent = keySpikeClassicCoreSize.toFixed(2) + 'x'; }
  setVal('keySpikeClassicHaloSize', keySpikeClassicHaloSize);
  { const disp = document.getElementById('keySpikeClassicHaloSizeDisplay'); if (disp) disp.textContent = keySpikeClassicHaloSize.toFixed(2) + 'x'; }
  if (typeof updateKeySpikeStyleRows === 'function') updateKeySpikeStyleRows();
  setVal('pianoStyle', pianoStyle);

  setVal('bgColor', bgColor);
  setChecked('watermarkEnabled', watermarkEnabled);
  setVal('watermarkText', watermarkText);
  setVal('watermarkPosition', watermarkPosition);
  setVal('watermarkStyle', watermarkStyle);
  setVal('watermarkFont', watermarkFont);
  setVal('watermarkSize', watermarkSize);
  const wmSizeDisp = document.getElementById('watermarkSizeDisplay');
  if (wmSizeDisp) wmSizeDisp.textContent = watermarkSize.toFixed(1) + 'x';
  setVal('watermarkColor', watermarkColor);
  setChecked('watermarkUseAccent', watermarkUseAccent);
  setVal('watermarkOpacity', watermarkOpacity);
  const wmOpDisp = document.getElementById('watermarkOpacityDisplay');
  if (wmOpDisp) wmOpDisp.textContent = watermarkOpacity.toFixed(2);
  setVal('watermarkAngle', watermarkAngle);
  const wmAngleDisp = document.getElementById('watermarkAngleDisplay');
  if (wmAngleDisp) wmAngleDisp.textContent = Math.round(watermarkAngle) + '°';
  setVal('watermarkBlend', watermarkBlend);
  setChecked('watermarkReactive', watermarkReactive);
  setVal('bgImageFit', bgImageFit);
  setVal('bgImageDim', bgImageDim);
  setVal('bgVideoVolume', bgVideoVolume);
  setChecked('vignetteEnabled', vignetteEnabled);
  setVal('vignetteStrength', vignetteStrength);
  { const disp = document.getElementById('vignetteStrengthDisplay'); if (disp) disp.textContent = vignetteStrength.toFixed(2); }
  { const row = document.getElementById('vignetteStrengthRow'); if (row) row.style.display = vignetteEnabled ? "" : "none"; }
  setChecked('bloomEnabled', bloomEnabled);
  setVal('bloomStrength', bloomStrength);
  { const disp = document.getElementById('bloomStrengthDisplay'); if (disp) disp.textContent = bloomStrength.toFixed(2); }
  { const row = document.getElementById('bloomStrengthRow'); if (row) row.style.display = bloomEnabled ? "" : "none"; }

  setVal('formatMode', formatMode);
  setChecked('sheetMusicMode', sheetMusicMode);
  setChecked('view3D', view3D);
  setVal('view3DTilt', view3DTilt);
  setVal('view3DParallax', view3DParallax);
  setChecked('povCam', povCam);
  setVal('povZoom', povZoom);
  syncView3DUi();

  setVal('visibleKeys', visibleKeysCount);
  document.getElementById('keyCountDisplay').textContent = visibleKeysCount;
  const offsetSlider = document.getElementById('keyOffset');
  offsetSlider.max = keysTotal - visibleKeysCount;
  offsetSlider.value = keyOffset;
  document.getElementById('keyOffsetDisplay').textContent = keyOffset;

  if (trackCount > 0) renderColorPickers(trackCount);

  updatePianoSize();
}

function loadSettingsFromStorage() {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return;
    applySettings(JSON.parse(raw));
  } catch (err) {
    console.warn("Failed to load saved settings:", err);
  }
}

let settingsSaveDebounce = null;
function scheduleSettingsSave() {
  clearTimeout(settingsSaveDebounce);
  settingsSaveDebounce = setTimeout(saveSettingsToStorage, 600);
}
document.getElementById('ui').addEventListener('input', scheduleSettingsSave);
document.getElementById('ui').addEventListener('change', scheduleSettingsSave);

document.getElementById('resetSettingsBtn').onclick = () => {
  if (!confirm("Reset all settings to defaults? This will erase your saved configuration.")) return;
  localStorage.removeItem(SETTINGS_STORAGE_KEY);
  location.reload();
};

const UI_COLLAPSED_KEY = "betterPiano.uiCollapsed.v1";
const uiPanelEl = document.getElementById('ui');
const hideUiBtnEl = document.getElementById('hideUiBtn');
const showUiBtnEl = document.getElementById('showUiBtn');

function setUiCollapsed(collapsed){
  uiPanelEl.classList.toggle('ui-hidden', collapsed);
  showUiBtnEl.classList.toggle('visible', collapsed);
  try { localStorage.setItem(UI_COLLAPSED_KEY, collapsed ? "1" : "0"); } catch(e) {}
}

hideUiBtnEl.onclick = () => setUiCollapsed(true);
showUiBtnEl.onclick = () => setUiCollapsed(false);

try {
  const storedCollapsed = localStorage.getItem(UI_COLLAPSED_KEY);
  // First visit on mobile starts with the menu collapsed; later choices are remembered via storedCollapsed.
  const collapsedDefault = storedCollapsed !== null ? storedCollapsed === "1" : window.innerWidth <= 640;
  setUiCollapsed(collapsedDefault);
} catch(e) {}

loadSettingsFromStorage();

const PERF_TIERS = {
  low:  { particleAmount: 15, maxParticles: 80,  particleBlur: false, lagDisablerEnabled: true  },
  mid:  { particleAmount: 40, maxParticles: 260, particleBlur: false, lagDisablerEnabled: true  },
  high: { particleAmount: 70, maxParticles: 500, particleBlur: true,  lagDisablerEnabled: false }
};
// Auto quality never goes below this, so particles never disappear completely.
const PERF_FLOOR = { particleAmount: 25, maxParticles: 120 };
let currentPerfTier = "mid";
let perfDetectedLabel = "Medium";
// perfBase = what the USER chose (the ceiling Auto quality climbs back to).
// perfSaved = the flags Auto quality switched off while degrading (restored on recovery).
// While degraded, collectSettings() writes perfBase, so a bad moment is never saved as the user's setting.
let perfBase = null;
let perfSaved = null;
let perfTargetFps = 60;

function perfSnapshotBase() {
  perfBase = { particleAmount, maxParticles, particleBlur, lagDisablerEnabled, particleCollisionsEnabled };
  perfSaved = null;
}

function perfSyncUI() {
  const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
  const setChecked = (id, v) => { const el = document.getElementById(id); if (el) el.checked = v; };
  setVal('particleAmount', particleAmount);
  setChecked('particleBlur', particleBlur);
  setChecked('lagDisabler', lagDisablerEnabled);
  setChecked('particleCollisions', particleCollisionsEnabled);
}

function perfRestoreBase() {
  if (!perfBase) return;
  particleAmount = perfBase.particleAmount;
  maxParticles = perfBase.maxParticles;
  particleBlur = perfBase.particleBlur;
  lagDisablerEnabled = perfBase.lagDisablerEnabled;
  particleCollisionsEnabled = perfBase.particleCollisionsEnabled;
  perfSaved = null;
  perfSyncUI();
}

// Best of a few short runs: a single 60 ms run during page load often lands on a busy moment and wrongly reports "low".
function detectPerformanceTier() {
  const cores = navigator.hardwareConcurrency || 4;
  const mem = navigator.deviceMemory || 4;
  const dpr = window.devicePixelRatio || 1;

  const testCanvas = document.createElement('canvas');
  testCanvas.width = 400; testCanvas.height = 300;
  const tctx = testCanvas.getContext('2d');
  let best = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    const start = performance.now();
    let iterations = 0;
    while (performance.now() - start < 40) {
      for (let i = 0; i < 40; i++) {
        const g = tctx.createRadialGradient(200, 150, 0, 200, 150, 30);
        g.addColorStop(0, '#fff');
        g.addColorStop(1, 'rgba(0,0,0,0)');
        tctx.fillStyle = g;
        tctx.beginPath();
        tctx.arc(Math.random() * 400, Math.random() * 300, 20, 0, Math.PI * 2);
        tctx.fill();
      }
      iterations++;
    }
    if (iterations > best) best = iterations;
  }

  let score = 0;
  score += Math.min(cores, 16) * 2;
  score += Math.min(mem, 16);
  score += best * 4.5;               // 40 ms instead of 60 ms, so scaled to the old budget (x1.5) and a bit more
  if (dpr > 1.5) score -= 4;

  if (score >= 55) return "high";
  if (score >= 26) return "mid";
  return "low";
}

// Screen refresh rate (30/50/60/75/120/144 Hz...): "smooth" is judged against it, not against a fixed 60.
function measureRefreshRate(cb) {
  const ts = [];
  function f(t) {
    ts.push(t);
    if (ts.length < 40) { requestAnimationFrame(f); return; }
    const d = [];
    for (let i = 1; i < ts.length; i++) d.push(ts[i] - ts[i - 1]);
    d.sort((x, y) => x - y);
    const med = d[d.length >> 1] || 16.7;
    cb(Math.max(24, Math.min(240, 1000 / med)));
  }
  requestAnimationFrame(f);
}

function updatePerfStatus(extra) {
  const el = document.getElementById('perfStatus');
  if (!el) return;
  const labels = { low: "Low-end", mid: "Mid-range", high: "High-end" };
  const base = `Detected: ${labels[currentPerfTier] || currentPerfTier}`;
  el.textContent = extra ? `${base} · ${extra}` : (autoQuality ? base : `${base} · Auto quality off`);
}

document.getElementById('autoQuality').onchange = e => {
  autoQuality = !!e.target.checked;
  if (autoQuality) {
    perfSnapshotBase();       // whatever the user has set now is the ceiling
    perfBad = perfGood = 0;
  } else {
    perfRestoreBase();        // switching it off gives the user their own values back
  }
  updatePerfStatus();
  scheduleSettingsSave();
};

function notifyManualPerfOverride() {
  if (!autoQuality) return;
  autoQuality = false;
  perfSaved = null;           // the user's hand-set value stays as it is
  const cb = document.getElementById('autoQuality');
  if (cb) cb.checked = false;
  updatePerfStatus("switched to manual after a setting was changed by hand");
}


function perfMonitorTick(dt, isPlayingNow) {
  const now = performance.now();
  if (!isPlayingNow || document.hidden) { perfLastTick = 0; return; }
  // A pause, a seek, a hidden tab or a freshly started song: skip the first 2.5 s (soundfont decoding, video seek, GC)
  // so a one-off hitch is not mistaken for a slow computer.
  if (!perfLastTick || now - perfLastTick > 500) { perfWarm = 2.5; perfAccumTime = 0; perfAccumFrames = 0; }
  perfLastTick = now;
  if (perfWarm > 0) { perfWarm -= dt; return; }
  perfAccumTime += dt;
  perfAccumFrames++;
}

function stepQualityDown() {
  if (!perfBase) perfSnapshotBase();
  if (!perfSaved) perfSaved = true;
  const fa = Math.min(perfBase.particleAmount, PERF_FLOOR.particleAmount);
  const fm = Math.min(perfBase.maxParticles, PERF_FLOOR.maxParticles);
  particleAmount = Math.max(fa, Math.round(particleAmount * 0.8));
  maxParticles = Math.max(fm, Math.round(maxParticles * 0.8));
  particleBlur = false;
  lagDisablerEnabled = true;
  // Particle-vs-particle collisions are the most expensive optional physics feature, so they go first.
  particleCollisionsEnabled = false;
  if (particleAmount <= fa + 2) currentPerfTier = "low";
  perfSyncUI();
}

function stepQualityUp() {
  if (!perfBase || !perfSaved) return;                 // nothing was taken away: nothing to give back
  particleAmount = Math.min(perfBase.particleAmount, Math.round(particleAmount * 1.2) + 2);
  maxParticles = Math.min(perfBase.maxParticles, Math.round(maxParticles * 1.2) + 10);
  if (particleAmount >= perfBase.particleAmount && maxParticles >= perfBase.maxParticles) {
    perfRestoreBase();                                 // fully recovered: blur / collisions / lag-disabler come back too
    currentPerfTier = "high";
    return;
  }
  perfSyncUI();
}

setInterval(() => {
  if (perfAccumTime < 1.5) {                           // not enough fresh data (paused / warming up)
    updatePerfStatus();
    return;
  }
  const fps = perfAccumFrames / perfAccumTime;
  perfAccumTime = 0;
  perfAccumFrames = 0;

  if (!autoQuality) { updatePerfStatus(`~${Math.round(fps)} fps`); return; }

  const target = Math.min(60, perfTargetFps);
  if (fps < target * 0.72) {                           // clearly struggling, twice in a row (~5 s)
    perfGood = 0;
    if (++perfBad >= 2) { perfBad = 0; stepQualityDown(); updatePerfStatus(`~${Math.round(fps)} fps · lowering detail`); }
    else updatePerfStatus(`~${Math.round(fps)} fps`);
  } else if (fps > target * 0.92) {
    perfBad = 0;
    if (perfSaved && ++perfGood >= 2) { perfGood = 0; stepQualityUp(); updatePerfStatus(`~${Math.round(fps)} fps · restoring detail`); }
    else updatePerfStatus(`~${Math.round(fps)} fps · smooth`);
  } else {
    perfBad = 0; perfGood = 0;
    updatePerfStatus(`~${Math.round(fps)} fps`);
  }
}, 2500);

// Wait until the page has settled, then detect. The user's saved settings are NOT overwritten:
// they are the ceiling. Only a clearly weak machine starts slightly lower (never below the floor).
setTimeout(() => {
  measureRefreshRate(hz => { perfTargetFps = hz; });
  currentPerfTier = detectPerformanceTier();
  perfSnapshotBase();
  if (autoQuality && currentPerfTier === "low") {
    const t = PERF_TIERS.low;
    particleAmount = Math.max(PERF_FLOOR.particleAmount, Math.min(particleAmount, t.particleAmount * 2));
    maxParticles = Math.max(PERF_FLOOR.maxParticles, Math.min(maxParticles, t.maxParticles * 2));
    particleBlur = false;
    perfSaved = true;
    perfSyncUI();
  }
  updatePerfStatus();
}, 1500);

const DISCORD_INVITE_URL = "https://discord.gg/mDRtvENSxQ";
const DISCORD_POPUP_SEEN_KEY = "betterPiano.discordPopupSeen.v1";
const DISCORD_POPUP_DELAY_MS = 4000;

const discordOverlayEl = document.getElementById('discordPopupOverlay');
const discordCloseBtnEl = document.getElementById('discordPopupClose');
const discordDismissBtnEl = document.getElementById('discordPopupDismiss');
const discordLinkEl = document.getElementById('discordPopupLink');

function hasSeenDiscordPopup() {
  try { return localStorage.getItem(DISCORD_POPUP_SEEN_KEY) === "1"; }
  catch (e) { return false; }
}

function markDiscordPopupSeen() {
  try { localStorage.setItem(DISCORD_POPUP_SEEN_KEY, "1"); } catch (e) {}
}

function hideDiscordPopup() {
  if (discordOverlayEl) discordOverlayEl.classList.remove('visible');
}

function showDiscordPopup() {
  if (!discordOverlayEl) return;
  discordOverlayEl.classList.add('visible');
}

if (discordOverlayEl) {
  if (discordCloseBtnEl) discordCloseBtnEl.onclick = () => { markDiscordPopupSeen(); hideDiscordPopup(); };
  if (discordDismissBtnEl) discordDismissBtnEl.onclick = () => { markDiscordPopupSeen(); hideDiscordPopup(); };
  if (discordLinkEl) discordLinkEl.onclick = () => { markDiscordPopupSeen(); };
  discordOverlayEl.addEventListener('click', (e) => {
    if (e.target === discordOverlayEl) { markDiscordPopupSeen(); hideDiscordPopup(); }
  });

  // (no more automatic popup: the Discord invite is a normal button now, see below)
}

// "Join to our Discord!" button instead of the popup: next to the Menu link, or a small fixed button if that one is missing.
(function addDiscordButton(){
  if (document.getElementById('discordBtn')) return;
  const b = document.createElement('button');
  b.id = 'discordBtn'; b.type = 'button'; b.textContent = 'Join to our Discord!';
  b.onclick = () => window.open(DISCORD_INVITE_URL, '_blank', 'noopener');
  const anchor = document.getElementById('menuBtn');
  if (anchor && anchor.parentNode) {
    b.className = 'primary';
    anchor.parentNode.insertBefore(b, anchor.nextSibling);
  } else {
    b.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:50;cursor:pointer;padding:8px 14px;border-radius:8px;border:1px solid rgba(255,255,255,.25);background:rgba(10,11,13,.85);color:#fff;font:inherit;';
    document.body.appendChild(b);
  }
})();

// Player menu: no horizontal scrolling. The header row wraps instead, and any
// ancestor of the Discord button that could scroll sideways is clamped.
(function noHorizontalScrollInMenu(){
  const b = document.getElementById('discordBtn');
  if (!b || !b.parentElement) return;
  const row = b.parentElement;
  row.style.flexWrap = 'wrap';
  row.style.minWidth = '0';
  b.style.maxWidth = '100%';
  b.style.whiteSpace = 'normal';
  for (let el = row; el && el !== document.body; el = el.parentElement) {
    const cs = getComputedStyle(el);
    if (cs.overflowX === 'auto' || cs.overflowX === 'scroll') {
      el.style.overflowX = 'hidden';
    }
  }
})();