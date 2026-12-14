(function () {
  "use strict";

  const STORAGE_KEY = "betterPiano.hands.v1";
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const NATURAL = true;   // lookahead fingering + timed strikes (see "NATURAL PLAYING MODEL")

  const SEG3 = [0.44, 0.28, 0.28], FLEX3 = [1.25, 1.45, 0.90];
  const SEG2 = [0.54, 0.46], FLEX2 = [1.05, 1.30];
  const FING = [
    { thumb: true, seg: SEG2, flex: FLEX2, cmax: 0.55, mcp: [-1.85, 2.05], rest: [-2.05, -0.75], len: 3.45, wBase: 0.78, wTip: 0.66, nail: 0.59, stag: 2.5, minA: -1.35, maxA: 0.8, bend: -1.0, ext: 0.6, pref: 0.55 },
    { seg: SEG3, flex: FLEX3, cmax: 0.42, mcp: [-0.98, 0.12], rest: [-0.98, -2.85], len: 3.6, wBase: 0.62, wTip: 0.52, nail: 0.47, stag: 0.4, minA: -0.95, maxA: 0.8, bend: -0.5, ext: 0.7, pref: 0.10 },
    { seg: SEG3, flex: FLEX3, cmax: 0.42, mcp: [0.00, 0.00], rest: [0.00, -3.15], len: 3.95, wBase: 0.62, wTip: 0.5, nail: 0.45, stag: 0.0, minA: -0.85, maxA: 0.85, bend: 0.0, ext: 0.7, pref: 0.00 },
    { seg: SEG3, flex: FLEX3, cmax: 0.42, mcp: [0.96, 0.22], rest: [0.96, -2.90], len: 3.7, wBase: 0.6, wTip: 0.5, nail: 0.45, stag: 0.4, minA: -0.85, maxA: 0.95, bend: 0.5, ext: 0.7, pref: 0.12 },
    { seg: SEG3, flex: FLEX3, cmax: 0.42, mcp: [1.85, 0.95], rest: [1.90, -1.55], len: 3.0, wBase: 0.52, wTip: 0.43, nail: 0.39, stag: 1.7, minA: -0.8, maxA: 1.15, bend: 1.0, ext: 0.7, pref: 0.45 },
  ];
  const PALM = [
    [-1.40, 0.20], [-0.70, -0.20], [0.00, -0.28], [0.85, -0.20], [1.60, 0.10],
    [2.10, 0.80], [2.08, 2.00], [1.75, 3.30], [1.35, 4.20], [0.20, 4.55],
    [-0.85, 4.30], [-1.45, 3.60], [-2.00, 2.80], [-2.30, 1.90], [-1.95, 1.00],
  ];
  const PIV = 4.3;
  const SKIN_BASE = {
    light: [241, 201, 165],
    medium: [224, 172, 130],
    tan: [198, 142, 94],
    brown: [141, 90, 59],
    dark: [92, 58, 40],
  };
  const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
  const css = (c, a) => (a === undefined || a >= 1)
    ? "rgb(" + c[0] + "," + c[1] + "," + c[2] + ")"
    : "rgba(" + c[0] + "," + c[1] + "," + c[2] + "," + a + ")";

  const palCache = {};
  function palette(name) {
    if (palCache[name]) return palCache[name];
    let p;
    if (name === "glove") {
      p = { glove: true, base: [255, 255, 255], shade: [214, 219, 228], deep: [170, 178, 192], hi: [255, 255, 255], nail: null, edge: [130, 139, 156] };
    } else {
      const base = SKIN_BASE[name] || SKIN_BASE.light;
      p = {
        glove: false, base,
        shade: mix(base, [90, 42, 20], 0.26),
        deep: mix(base, [58, 26, 12], 0.45),
        hi: mix(base, [255, 255, 255], 0.26),
        nail: mix(base, [255, 232, 226], 0.55),
        edge: mix(base, [58, 26, 12], 0.55),
      };
    }
    palCache[name] = p;
    return p;
  }

  // ----------------------------------------------------------
  // FINGER KINEMATICS + GEOMETRY
  // ----------------------------------------------------------
  const smooth = (t) => t * t * (3 - 2 * t);

  // projected length (fraction of full length) of a finger with curl c
  function projLen(f, c) {
    let a = 0, s = 0;
    for (let i = 0; i < f.seg.length; i++) { a += f.flex[i] * c; s += f.seg[i] * Math.cos(a); }
    return s;
  }
  FING.forEach((f) => { f.rMin = projLen(f, f.cmax); });

  // curl needed so the projected length equals r (bisection, projLen is monotonic)
  function solveCurl(f, r) {
    r = clamp(r, f.rMin, 1);
    let lo = 0, hi = f.cmax;
    for (let i = 0; i < 14; i++) {
      const m = (lo + hi) / 2;
      if (projLen(f, m) > r) lo = m; else hi = m;
    }
    return (lo + hi) / 2;
  }

  // ----------------------------------------------------------
  // Settings (read from the panel every frame; remembered in localStorage)
  // ----------------------------------------------------------
  const IDS = {
    enabled: "handsEnabled", skin: "handsSkin", assign: "handsAssign",
    size: "handsSize", pos: "handsPosition", opacity: "handsOpacity", shadow: "handsShadow",
    speed: "handsSpeed", sleeve: "handsSleeve", lift: "handsLift",
  };
  // Elementy panelu istnieją na stałe, a readCfg()/maybeSave() pytają o ~10 z nich w KAŻDEJ klatce:
  // pamiętamy znalezione, żeby nie robić tylu getElementById na klatkę.
  const _elCache = new Map();
  const el = (id) => {
    let e = _elCache.get(id);
    if (!e) { e = document.getElementById(id); if (e) _elCache.set(id, e); }
    return e;
  };

  function readCfg() {
    const num = (id, d) => { const e = el(id); const v = e ? parseFloat(e.value) : NaN; return Number.isFinite(v) ? v : d; };
    const e0 = el(IDS.enabled), sh = el(IDS.shadow), sk = el(IDS.skin), as = el(IDS.assign), sl = el(IDS.sleeve);
    return {
      enabled: e0 ? e0.checked : true,
      skin: sk && sk.value ? sk.value : "light",
      assign: as && as.value ? as.value : "auto",
      size: clamp(num(IDS.size, 100), 50, 180) / 100,
      pos: -clamp(num(IDS.pos, -15), -100, 100) / 100,   // slider LEFT = hands LOW (toward the player), RIGHT = hands HIGH; internally pos > 0 = low, pos < 0 = up the keyboard
      opacity: clamp(num(IDS.opacity, 100), 10, 100) / 100,
      shadow: sh ? sh.checked : true,
      speed: clamp(num(IDS.speed, 100), 50, 250) / 100,
      sleeve: sl && sl.value ? sl.value : "none",
      lift: clamp(num(IDS.lift, 100), 0, 250) / 100,   // how high hands / fingers hover above the keys
    };
  }

  function restoreSaved() {
    try {
      // "Reset to Defaults" in script.js only clears its own key, so only honour
      // our saved values while that main settings entry still exists.
      if (typeof SETTINGS_STORAGE_KEY !== "undefined" && localStorage.getItem(SETTINGS_STORAGE_KEY) === null) {
        localStorage.removeItem(STORAGE_KEY);
        return;
      }
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const s = JSON.parse(raw);
      const put = (id, v, isCheck) => {
        const e = el(id);
        if (!e || v === undefined || v === null) return;
        if (isCheck) e.checked = !!v; else e.value = v;
      };
      put(IDS.enabled, s.enabled, true);
      put(IDS.shadow, s.shadow, true);
      put(IDS.skin, s.skin);
      put(IDS.assign, s.assign);
      put(IDS.size, s.size);
      put(IDS.pos, s.posv === 2 ? s.pos : (s.pos === undefined || s.pos === null ? s.pos : -parseFloat(s.pos)));   // older saves used the opposite direction
      put(IDS.opacity, s.opacity);
      put(IDS.speed, s.speed);
      put(IDS.sleeve, s.sleeve);
      put(IDS.lift, s.lift);
      // let sliders.js / label code refresh their displays
      for (const id of [IDS.size, IDS.pos, IDS.opacity, IDS.speed, IDS.lift]) {
        const e = el(id);
        if (e) e.dispatchEvent(new Event("input", { bubbles: true }));
      }
    } catch (err) { /* storage unavailable — fine */ }
  }

  let lastSaved = "";
  function maybeSave() {
    try {
      const s = {
        enabled: el(IDS.enabled) ? el(IDS.enabled).checked : true,
        shadow: el(IDS.shadow) ? el(IDS.shadow).checked : true,
        skin: el(IDS.skin) ? el(IDS.skin).value : "light",
        assign: el(IDS.assign) ? el(IDS.assign).value : "auto",
        size: el(IDS.size) ? el(IDS.size).value : "100",
        posv: 2,
        pos: el(IDS.pos) ? el(IDS.pos).value : "-15",
        opacity: el(IDS.opacity) ? el(IDS.opacity).value : "100",
        speed: el(IDS.speed) ? el(IDS.speed).value : "100",
        sleeve: el(IDS.sleeve) ? el(IDS.sleeve).value : "none",
        lift: el(IDS.lift) ? el(IDS.lift).value : "100",
      };
      const j = JSON.stringify(s);
      if (j !== lastSaved) { lastSaved = j; localStorage.setItem(STORAGE_KEY, j); }
    } catch (err) { /* ignore */ }
  }

  // ----------------------------------------------------------
  // Hand state
  // ----------------------------------------------------------
  function newHand(side) {
    return {
      side, sx: side === "R" ? 1 : -1,
      ox: null, oy: null, vx: 0, vy: 0, // hand origin (middle knuckle) + velocity
      ax: 0, avx: 0,                    // forearm far-end anchor (lags behind => arm swings)
      rot: 0, vrot: 0,                  // hand rotation around the wrist
      roll: 0, vroll: 0,                // forearm roll toward the playing finger (-1 thumb side .. +1 pinky side)
      act: 0.1, cf: 0, sh: 0, spd: 0,   // collision avoidance filters (busyness, note proximity, shift, speed)
      er: 0, ver: 0, lean: 0,           // edge roll (thumb / pinky on a black key or wide octave) + run lean, smoothed
      gx: 0, gvx: 0, gy: 0, gvy: 0, rf: 0, rvf: 0,   // stage 0: glide filter (removes steps/jumps of the raw target)
      tx: 0, tvx: 0, ty: 0, tvy: 0, tr: 0, tvr: 0, // pre-filtered targets (3rd-order smoothing => no velocity jumps)
      hh: 0.6, vhh: 0, pm: 0, vpm: 0, bkw: 0, vbkw: 0,   // smoothed hover height + pressure (drive the 3D wrist height / pitch)
      ph: side === "R" ? 0 : 2.1,
      tips: [0, 1, 2, 3, 4].map((i) => ({
        x: 0, y: 0, vx: 0, vy: 0, lift: 0.5, vl: 0, press: 0, vp: 0,
        ph: i * 1.7 + (side === "R" ? 0 : 0.9), // phase for idle micro-motion
      })),
      assign: {}, sig: "",
      fp: [], fpMap: new Map(), bTo: -1e9, bAt: -1e9, useBrain: false, recs: {}, st: 1, vst: 0, boost: 1, over: [],
    };
  }
  const HANDS = { R: newHand("R"), L: newHand("L") };
  let lastT = -1e9, lastSceneSig = "";

  function keyInfo(midi) {
    const k = keyByMidi.get(midi);
    if (!k) return null;
    if (k.type === "black") {
      const bx = k.localWIdx * whiteW + whiteW - blackW / 2 + blackKeyShift(k.note);
      return { x: bx + blackW / 2, black: true };
    }
    return { x: k.localWIdx * whiteW + whiteW / 2, black: false };
  }

  // Which hand plays this note?
  // ----------------------------------------------------------
  // HANDS FOLLOW THEIR OWN TRACK
  // With 2+ MIDI tracks a note's hand is decided by its track and nothing else, for the whole piece:
  // the higher of the first two tracks -> right hand, the lower -> left hand (when they are equal: first = right), every further track goes whole to the hand whose
  // track is nearest in register. No pitch split, no AI, no handing notes over to the other hand.
  // Override from the console if your file is the other way round:  HAND_TRACKS = { R: [1], L: [0, 2] }
  // ----------------------------------------------------------
  let thKey = null, thMap = null;
  function trackMode(mode) {
    return mode === "auto" && (!!window.HAND_TRACKS || (typeof handTracks !== "undefined" && handTracks.length >= 2));
  }
  function trackHand(track) {
    const ov = window.HAND_TRACKS;
    if (ov) { if (ov.R && ov.R.indexOf(track) >= 0) return "R"; if (ov.L && ov.L.indexOf(track) >= 0) return "L"; }
    if (typeof handTracks === "undefined" || handTracks.length < 2) return null;
    const key = handTracks.join(",") + "|" + notes.length;
    if (thKey !== key || !thMap) {
      thKey = key; thMap = new Map();
      const sum = new Map(), cnt = new Map();
      for (const n of notes) { sum.set(n.track, (sum.get(n.track) || 0) + n.midi); cnt.set(n.track, (cnt.get(n.track) || 0) + 1); }
      const mean = (t) => (sum.get(t) || 0) / (cnt.get(t) || 1);
      // Many MIDI files put the LEFT hand (bass) in the first track. The first track is the right hand only when it is not clearly
      // lower than the second one; otherwise the two are swapped, so the left hand can never end up on the right side of the keyboard.
      const swap = mean(handTracks[0]) + 3 < mean(handTracks[1]);
      const tR = swap ? handTracks[1] : handTracks[0], tL = swap ? handTracks[0] : handTracks[1], mR = mean(tR), mL = mean(tL);
      handTracks.forEach((t) => thMap.set(t, t === tR ? "R" : t === tL ? "L" : (Math.abs(mean(t) - mR) <= Math.abs(mean(t) - mL) ? "R" : "L")));
    }
    return thMap.get(track) || null;
  }

  function sideFor(midi, track, live, mode, x) {
    if (mode === "auto" && !live) { const th = trackHand(track); if (th) return th; }
    const hiR = mode === "smart" ? 72 : 66, loL = mode === "smart" ? 48 : 54;    // smart: a wider middle zone decided by which hand is closer
    if (midi >= hiR) return "R";
    if (midi <= loL) return "L";
    // middle zone: whichever hand is already closer (avoids flicker around middle C)
    const R = HANDS.R, L = HANDS.L;
    if (R.ox !== null && L.ox !== null) return Math.abs(x - R.ox) <= Math.abs(x - L.ox) ? "R" : "L";
    return midi >= 60 ? "R" : "L";
  }

  function firstNoteIndex(t0min) {
    let lo = 0, hi = notes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (notes[mid].t0 < t0min) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  // Notes each hand should be reaching for: what is sounding now, what is
  // about to start, and (if idle) the next group of notes so the hand
  // travels there ahead of time.
  const LOOK = NATURAL ? 0.36 : 0.24, PREP = 0.85;
  function buildPlans(T, mode) {
    const maps = { R: new Map(), L: new Map() };

    for (const [midi, d] of activeNotesNow) {
      const ki = keyInfo(midi);
      if (!ki) continue;
      const live = d.velocity === undefined;
      const sd = (NATURAL && !live && (recSide(midi, T - ((typeof noteDelay === "number") ? noteDelay : 0)) || sideByIndex(midi, d.t0))) || sideFor(midi, d.track, live, mode, ki.x);
      maps[sd].set(midi, { midi, x: ki.x, black: ki.black, active: true });
    }

    const nd = (typeof noteDelay === "number") ? noteDelay : 0;
    // activeNotesNow holds ONE entry per pitch, so a unison played by both hands lost one of them: add the missing
    // hand's note from the note list (only where the planner gave that note to the other hand)
    if (NATURAL) {
      const Tn = T - nd;
      for (let i = firstNoteIndex(Tn - 4); i < notes.length; i++) {
        const n = notes[i];
        if (n.t0 > Tn) break;
        if (n.t0 + n.dur < Tn) continue;
        const sd = SIDE.get(i);
        if (!sd || maps[sd].has(n.midi) || !(maps.R.has(n.midi) || maps.L.has(n.midi))) continue;
        const ki = keyInfo(n.midi); if (!ki) continue;
        maps[sd].set(n.midi, { midi: n.midi, x: ki.x, black: ki.black, active: true });
      }
    }
    const prep = { R: { e: Infinity, list: [] }, L: { e: Infinity, list: [] } };
    for (let i = firstNoteIndex(T - nd + 1e-6); i < notes.length; i++) {
      const n = notes[i];
      const onset = n.t0 + nd - T;
      if (onset > PREP) break;
      if (onset <= 0) continue;
      const ki = keyInfo(n.midi);
      if (!ki) continue;
      const side = NATURAL ? noteSide(i, n, ki, mode) : sideFor(n.midi, n.track, false, mode, ki.x);
      const m = maps[side];
      if (m.has(n.midi)) { if (onset < 0.09) m.get(n.midi).retrig = true; continue; }
      const entry = { midi: n.midi, x: ki.x, black: ki.black, active: false };
      if (onset <= LOOK) { m.set(n.midi, entry); continue; }
      const pr = prep[side];
      if (onset < pr.e) { pr.e = onset; pr.list = [entry]; }
      else if (onset <= pr.e + 0.05) pr.list.push(entry);
    }
    for (const side of ["R", "L"]) {
      if (maps[side].size === 0) for (const e of prep[side].list) maps[side].set(e.midi, e);
    }

    const sorted = (sd) => Array.from(maps[sd].values()).sort((a, b) => a.midi - b.midi);
    const xfer = !trackMode(mode);
    while (xfer && maps.R.size > 5 && maps.L.size < 5) { const lo = sorted("R")[0]; maps.R.delete(lo.midi); maps.L.set(lo.midi, lo); }
    while (xfer && maps.L.size > 5 && maps.R.size < 5) { const a = sorted("L"), hi = a[a.length - 1]; maps.L.delete(hi.midi); maps.R.set(hi.midi, hi); }

    const out = {};
    for (const side of ["R", "L"]) {
      let arr = Array.from(maps[side].values()).sort((a, b) => a.midi - b.midi);
      if (arr.length > 5) {   // more notes than fingers: extremes + even spread, chosen in MIRRORED order for the left hand
        // exactly like pick5() does in the planner - the old unmirrored pick differed for 6/7-note chords, the finger
        // record of a note was then missing and the whole hand fell back to the local search ("plays the wrong note")
        arr = pick5(side === "L" ? arr.slice().reverse() : arr).slice().sort((a, b) => a.midi - b.midi);
      }
      out[side] = arr;
    }
    return out;
  }

  // ----------------------------------------------------------
  // NATURAL PLAYING MODEL
  //
  // 1) Fingering by lookahead: a beam search over the next ~2.4 s of each
  //    hand's notes picks fingers with piano-technique costs (thumb under,
  //    hand "positions", weak fingers, black keys, reach, tempo).
  // 2) The hand glides toward where the NEXT notes are (time-weighted),
  //    instead of snapping to each key.
  // 3) Every finger follows a timed choreography: release -> hover ->
  //    wind-up -> accelerating strike that lands exactly on the onset
  //    (harder notes = higher wind-up, faster strike).
  // Set NATURAL = false to get the old behaviour back.
  // ----------------------------------------------------------
  const BR = {
    LA: 2.4,        // seconds of lookahead
    LOCK: 0.6,      // fingering of notes closer than this is frozen
    GROUP: 0.04,    // notes starting within 40 ms = one chord
    BEAM: 40,
    W_PREF: 0.2, W_FIT: 1.6, W_SHIFT: 1.3, SHIFT_TEMPO: 0.15, BUSY: 6, CROSS: 7.0,   // CROSS: penalty for a non-thumb finger jumping over/under another (e.g. 3 over 4) - anatomically impossible, must beat any prior
    W_NN: 1.5,      // weight of the learned fingering prior (hands-ai.js) in the beam search; 0 = ignore it
    W_HABIT: 0.8,   // human habit: a figure (same two intervals around a note) that the piece keeps repeating gets the same fingering each time; cost of deviating from the piece's own majority choice. 0 = off
    W_BLKHELD: 0.5, // extra cost per white key still held when a black key is played with thumb or pinky (hand has to tilt)
    W_MOM: 0.02, MOM_FREE: 10, MOM_CAP: 3, MOM_DT: 0.05, MOM_REV: 1.0, MOM_REV_V: 4,   // wrist momentum: change of hand velocity (key units/s) beyond MOM_FREE is penalised, capped; a sharp reversal at speed costs MOM_REV
    SAME_F: 4.0,    // extra cost when ONE finger plays two different pitches less than 0.25 s apart (a finger cannot walk along the keys that fast)
    THUMBX: [0, 0, 0.4, 3, 5],   // thumb passing UNDER finger 3 / 4 / 5 in a run (rising in the mirrored space = up for the right hand, down for the left)
    OVERX: [0, 0, 0.8, 3.5, 5],  // finger 3 / 4 / 5 crossing OVER the thumb the other way round
    W_STRETCH: 2.0, // per semitone beyond 4 between fingers 2-3 and 3-4 (index-middle, middle-ring)
    W_NND: 0.5,     // cost of leaving the finger that the sequence-level beam decoding in hands-ai.js (HandsAI.decode, width 8) chose; 0 = ignore it
  };
  window.BR = BR;   // live tuning from the console, e.g. BR.W_MOM = 0

  // ---- GEOMETRIC HAND MODEL -------------------------------------------------------------------------------
  // Anatomical limits shared by the fingering beam search AND the pose solver, so the search avoids fingerings
  // that would force the hand into a splayed / twisted shape, and the solver can never bend it past a human limit.
  BR.W_GEO = 0.8;       // cost per semitone beyond the comfortable span of a finger pair
  BR.GEO_HARD = 8;      // extra cost when the span is beyond what a hand can do at all (practical limit)
  const GEO = {
    ST_MAX: 1.3,        // max hand "stretch" factor (was 1.9 => fingers fanned out to +-54 deg)
    ROT_MAX: 0.20,      // max hand rotation around the wrist, rad (was 0.34, then 0.26: the hand still looked crooked / twisted)
    YAW_REL: 0.30,      // max extra splay between two neighbouring fingers (index-middle, middle-ring, ring-pinky) at the knuckles, rad (0.30 = 17 deg; was 0.42 = 24 deg). Try 0.26..0.35 (15..20 deg)
  };
  window.GEO = GEO;
  // Parncutt et al. (1997) - same table as generate_dataset.py: [minPrac, minComf, minRel, maxRel, maxComf, maxPrac]
  // in semitones for fingers a < b (0 = thumb .. 4 = pinky); d = pitch(b) - pitch(a) on the MIRRORED pitch axis.
  const SPANS = [[], [], [], [], []];
  [[0, 1, -5, -3, 1, 5, 8, 10], [0, 2, -4, -2, 3, 7, 10, 12], [0, 3, -3, -1, 5, 9, 12, 14], [0, 4, -2, 0, 7, 10, 12, 14],
   [1, 2, 1, 1, 1, 2, 3, 5], [1, 3, 1, 1, 3, 4, 5, 7], [1, 4, 2, 2, 5, 6, 8, 10],
   [2, 3, 1, 1, 1, 2, 2, 4], [2, 4, 1, 1, 3, 4, 5, 7], [3, 4, 1, 1, 1, 2, 3, 5]].forEach((r) => { SPANS[r[0]][r[1]] = r.slice(2); });
  function geoSpan(a, b, d) {                                        // finger a (lower) and b (higher) playing d semitones apart
    const q = SPANS[a][b];
    let c = 0;
    if (d > q[4]) c += BR.W_GEO * (d - q[4]); else if (d < q[1]) c += BR.W_GEO * (q[1] - d);
    if (d > q[5] || d < q[0]) { c += BR.GEO_HARD; _geoHard++; }
    if (d > 4 && ((a === 1 && b === 2) || (a === 2 && b === 3))) c += BR.W_STRETCH * (d - 4);   // index-middle / middle-ring cannot fan out wider than ~4 semitones
    return c;
  }
  const COMBOS = [[], [], [], [], [], []];
  for (let m = 1; m < 32; m++) { const c = []; for (let b = 0; b < 5; b++) if ((m >> b) & 1) c.push(b); COMBOS[c.length].push(c); }
  const SIDE = new Map();                    // note index -> hand (decided once, ~2 s before the onset)
  let brainKey = "", brainNotes = null;

  // ----------------------------------------------------------
  // HAND ASSIGNMENT AI (for scores without separate left/right-hand tracks)
  //
  // Instead of a fixed split at middle C, a beam search over the next ~3 s decides for every chord which
  // lowest notes go to the left hand and which to the right. It minimises: hand span wider than a real hand
  // can stretch, fast leaps, hands crossing, and playing in an unnatural register (right hand low / left
  // hand high). So a melody wandering below middle C stays in the right hand, a bass line that climbs
  // stays in the left, and a hand that is busy elsewhere does not get handed a far-away note.
  // With MIDI tracks the track is the AI's strongest signal (HAND_AI.TRACK = cost of giving a note to the other
  // hand than its track's): notes stay on their track's hand unless one hand physically cannot play the chord
  // (more than 5 notes, or a stretch wider than ~a tenth), and then only the surplus notes are shared.
  // HAND_AI.TRACK = 1e6 makes tracks strict; HAND_AI.on = false skips the AI (track, then split at middle C).
  // ----------------------------------------------------------
  const HAND_AI = { on: true, HORIZON: 3.0, COMMIT: 2.2, BEAM: 24, REACH: 5, SPAN: 12, MOVE: 0.10, CROSS: 2.5, REG: 0.06, NEAR: 0.05, HOLD: 1.2, SWITCH: 0.8, TRACK: 60, HARD: 200, SMART_SPAN: 13, SMART_SWITCH: 2.2 };
  let haSpan = HAND_AI.SPAN, haSmart = false;   // set by smartSides(): "Smart AI Split" limits a hand to ~13 semitones and sticks to its voices harder
  window.HAND_AI = HAND_AI;

  // ----------------------------------------------------------
  // QUALITY PROFILES: preview vs. render
  //
  // Playing a MIDI file, live MIDI keyboard and QWERTY are only a PREVIEW: it has to run in real time on whatever
  // machine the user has, so the hands use a light search (short lookahead, small beams, no neural prior, no
  // hand-assignment AI). Live / QWERTY notes have no future at all, so they are always the local, reactive model.
  // During video RENDER (window.isRendering) there is no real-time limit, so the AI plans everything properly:
  // which hand plays what (HAND_AI over a long horizon), which finger plays when (wide beam search over a long
  // lookahead, geometric span costs, neural prior) and the hand is steered exactly along that plan.
  // Automatic; force one for testing from the console: HANDS_QUALITY = "render" | "preview" | "auto".
  // Tune live with e.g. QUAL.render.BEAM = 128.
  // ----------------------------------------------------------
  const QUAL = {
    // LA: seconds planned ahead | REPLAN: re-plan every N s (0 = only when the plan runs out) | LOCK: s before a note
    // its finger is frozen | BEAM / HBEAM: beam widths (fingers / hands) | WIDEN: how many times the finger beam may
    // be doubled when the best plan still contains an impossible grip (measured: no gain at BEAM 48, and unavoidable
    // grips make it 2-3x slower, so it is off; QUAL.render.WIDEN = 2 turns it on) | HORIZON, COMMIT: hand assignment AI
    preview: { LA: 1.6, REPLAN: 0,   LOCK: 0.6, BEAM: 10, HBEAM: 8,  WIDEN: 0, HORIZON: 1.5, COMMIT: 1.2, SMART: true,  NN: true  },
    render:  { LA: 5.0, REPLAN: 1.0, LOCK: 1.0, BEAM: 48, HBEAM: 48, WIDEN: 0, HORIZON: 8.0, COMMIT: 4.5, SMART: true,  NN: true  },
  };
  window.QUAL = QUAL;
  let Q = QUAL.preview, qualityNow = "";
  let _geoHard = 0;                      // impossible spans met by the current brStep (see geoSpan)
  function curQuality() {
    const o = window.HANDS_QUALITY;
    if (o === "render" || o === "preview") return o;
    return (typeof isRendering !== "undefined" && isRendering) ? "render" : "preview";
  }

  // cost of `hand` playing `part` (sorted by pitch, items {m: midi, e: end time}) at t0, given its state `st`
  function haCost(hand, st, part, t0) {
    const lo = part[0].m, hi = part[part.length - 1].m, c = (lo + hi) / 2, span = hi - lo;
    let cost = 0;
    if (span > haSpan) cost += (span - haSpan) * (haSmart ? 2.5 : 0.8);     // wider than a hand can stretch
    if (span > 9) cost += (span - 9) * 0.15;                          // uncomfortable stretch
    if (span > 17) cost += HAND_AI.HARD + (span - 17) * 5;            // physically impossible stretch
    if (part.length > 5) cost += (part.length - 5) * HAND_AI.HARD;    // more notes than fingers: impossible
    const dt = Math.max(0, t0 - st.t), dist = Math.abs(c - st.c);
    cost += HAND_AI.MOVE * Math.max(0, dist - HAND_AI.REACH) * (1 + 0.8 / (dt + 0.12));   // leaps, worse when fast
    cost += HAND_AI.NEAR * Math.min(dist, 12) / (1 + dt);            // tie-break: the hand that was just playing nearby keeps the line
    let hlo = lo, hhi = hi;                                            // keys this hand is still holding down: it cannot leave them
    for (const p of st.hl) if (p.e > t0 + 0.05) { if (p.m < hlo) hlo = p.m; if (p.m > hhi) hhi = p.m; }
    if (hhi - hlo > haSpan) cost += (hhi - hlo - haSpan) * HAND_AI.HOLD;
    for (const p of part) cost += hand === "R" ? HAND_AI.REG * Math.max(0, 55 - p.m) : HAND_AI.REG * Math.max(0, p.m - 65);
    return cost;
  }
  function haNext(st, part, t0) {                                      // hand state after playing `part`
    const hl = st.hl.filter((p) => p.e > t0 + 0.05);
    for (const p of part) hl.push(p);
    return { c: (part[0].m + part[part.length - 1].m) / 2, t: t0, hl };
  }

  function smartSides(i0, mode) {
    const base = notes[i0];
    if (!base) return;
    haSmart = mode === "smart"; haSpan = haSmart ? HAND_AI.SMART_SPAN : HAND_AI.SPAN;     // "smart": tracks are ignored, voices and hand centres decide
    const HZ = haSmart ? Math.max(Q.HORIZON, 2.5) : Q.HORIZON, CM = haSmart ? Math.max(Q.COMMIT, 1.6) : Q.COMMIT;
    const L0 = { c: 48, t: -1e9, hl: [] }, R0 = { c: 72, t: -1e9, hl: [] };   // start: from the nearest already-decided notes
    let needL = true, needR = true;
    for (let j = i0 - 1, k = 0; j >= 0 && k < 80; j--, k++) {
      const sd = SIDE.get(j), n = notes[j];
      if (!sd) continue;
      const h = sd === "L" ? L0 : R0, e = n.t0 + (n.dur || 0);
      if (sd === "L" ? needL : needR) { h.c = n.midi; h.t = n.t0; if (sd === "L") needL = false; else needR = false; }
      if (e > base.t0 + 0.05) h.hl.push({ m: n.midi, e });
    }
    const tm = !haSmart && trackMode("auto"), groups = [];
    for (let i = i0; i < notes.length; i++) {
      const n = notes[i];
      if (n.t0 > base.t0 + HZ) break;
      if (!keyInfo(n.midi)) continue;
      const g = groups[groups.length - 1], e = { i, m: n.midi, e: n.t0 + (n.dur || 0), pref: tm ? trackHand(n.track) : null };
      if (g && n.t0 - g.t0 <= BR.GROUP) g.ns.push(e); else groups.push({ t0: n.t0, ns: [e] });
    }
    for (const g of groups) g.ns.sort((a, b) => a.m - b.m);

    let beam = [{ L: L0, R: R0, cost: 0, parent: null, toL: null, lh: null, lm: 0, lt: -1e9 }];
    for (const g of groups) {
      const k = g.ns.length;
      // candidate assignments: every split by pitch (lowest notes left, rest right), plus - when the notes have tracks -
      // the assignment the tracks ask for, and that assignment repaired for chords one hand cannot play
      const cands = [], seen = new Set();
      const add = (toL) => { const key = toL.map((x) => (x ? 1 : 0)).join(""); if (!seen.has(key)) { seen.add(key); cands.push(toL); } };
      for (let sp = 0; sp <= k; sp++) add(g.ns.map((_, j) => j < sp));
      if (g.ns.every((x) => x.pref)) {
        const toL = g.ns.map((x) => x.pref === "L");
        add(toL);
        const nl = toL.filter(Boolean).length, nr = k - nl;
        if (nr > 5) { const t = toL.slice(); let need = nr - 5; for (let j = 0; j < k && need > 0; j++) if (!t[j]) { t[j] = true; need--; } add(t); }
        if (nl > 5) { const t = toL.slice(); let need = nl - 5; for (let j = k - 1; j >= 0 && need > 0; j--) if (t[j]) { t[j] = false; need--; } add(t); }
      }
      let ok = cands.filter((toL) => g.ns.every((x, j) => { const f = SIDE.get(x.i); return !f || (f === "L") === toL[j]; }));   // notes that already have a hand stay there
      if (!ok.length) ok = cands;
      const next = [];
      for (const b of beam) for (const toL of ok) {
        let cost = b.cost, L = b.L, R = b.R;
        const pl = g.ns.filter((_, j) => toL[j]), pr = g.ns.filter((_, j) => !toL[j]);
        if (pl.length) { cost += haCost("L", L, pl, g.t0); L = haNext(L, pl, g.t0); }
        if (pr.length) { cost += haCost("R", R, pr, g.t0); R = haNext(R, pr, g.t0); }
        g.ns.forEach((x, j) => { if (x.pref && x.pref !== (toL[j] ? "L" : "R")) cost += HAND_AI.TRACK; });   // leaving the note's own track
        if (L.c > R.c - 1) cost += HAND_AI.CROSS + 0.2 * (L.c - R.c + 1);   // hands crossing
        let lh = null, lm = b.lm;                                          // a line that moves in small steps should not hop between hands
        if (!pl.length || !pr.length) {
          lh = pl.length ? "L" : "R";
          lm = (g.ns[0].m + g.ns[k - 1].m) / 2;
          if (b.lh && b.lh !== lh && Math.abs(lm - b.lm) <= (haSmart ? 10 : 7) && g.t0 - b.lt < (haSmart ? 1.2 : 0.8)) cost += haSmart ? HAND_AI.SMART_SWITCH : HAND_AI.SWITCH;   // voice continuity
        }
        next.push({ L, R, cost, parent: b, toL, lh: lh || b.lh, lm, lt: lh ? g.t0 : b.lt });
      }
      next.sort((a, b) => a.cost - b.cost);
      beam = next.length > Q.HBEAM ? next.slice(0, Q.HBEAM) : next;
    }
    const picks = [];
    for (let nd = beam[0]; nd && nd.parent; nd = nd.parent) picks.push(nd.toL);
    picks.reverse();
    groups.forEach((g, gi) => {
      if (gi > 0 && g.t0 > base.t0 + CM) return;       // the far end is decided later, with more context
      g.ns.forEach((x, j) => { if (!SIDE.has(x.i)) SIDE.set(x.i, picks[gi][j] ? "L" : "R"); });
    });
  }

  function noteSide(i, n, ki, mode) {
    let s = SIDE.get(i);
    if (!s) {
      if (mode === "smart" || (HAND_AI.on && Q.SMART && mode === "auto")) smartSides(i, mode);                     // the AI always decides; with tracks, the track is its strongest signal
      s = SIDE.get(i) || sideFor(n.midi, n.track, false, mode, ki.x);       // (AI off / pitch mode: track, then pitch)
      SIDE.set(i, s);
    }
    return s;
  }
  // Whole-piece pre-plan: before a render every note gets its hand (SIDE) and finger once, looking 8 s ahead of
  // every decision, and the result is replayed frame by frame instead of being re-searched in 5 s windows.
  const PRE = { key: "", valid: false, busy: false, building: false, notes: null, fid: new Map(), side: new Map(), nn: { R: null, L: null }, habit: null, stats: null, warned: false };
  function preKey(cfg) {
    const cb = document.getElementById("handsNeural"), A = window.HandsAI;
    const ai = !!(A && A.ready && true);
    return [notes.length, notes.length ? notes[0].t0.toFixed(3) + "/" + notes[notes.length - 1].t0.toFixed(3) : "", cfg.assign,
      cfg.size.toFixed(3), ai ? 1 : 0, ai ? A.temp : 0, BR.W_NN, BR.W_HABIT, BR.W_FIT, BR.W_SHIFT, BR.BUSY, BR.CROSS].join("|");
  }
  function brainReset() {
    SIDE.clear();
    if (PRE.valid || PRE.building) for (const [i, s] of PRE.side) SIDE.set(i, s);
    for (const k of ["R", "L"]) { const h = HANDS[k]; h.fp = []; h.fpMap = new Map(); h.bTo = -1e9; h.bAt = -1e9; h.useBrain = false; h.recs = {}; h.sig = ""; }
  }
  // Hand that was decided for a sounding note, looked up by its index in `notes` (SIDE is what the upcoming-note
  // planner used). Without this, a note whose finger record is missing fell back to sideFor() (pitch/track only) and
  // could flip to the OTHER hand the moment it started sounding - that hand then "reached" for a note that was not hers.
  function sideByIndex(midi, t0) {
    if (t0 === undefined) return null;
    for (let i = firstNoteIndex(t0 - 1e-6); i < notes.length && notes[i].t0 <= t0 + 1e-6; i++) {
      if (notes[i].midi === midi) { const s = SIDE.get(i); if (s) return s; }
    }
    return null;
  }
  function recSide(midi, Tf) {
    for (const k of ["R", "L"]) for (const r of HANDS[k].fp) if (r.midi === midi && r.t0 <= Tf + 0.05 && r.t1 >= Tf - 0.05) return k;
    return null;
  }
  function findRec(h, midi, Tf) {
    let best = null;
    for (const r of h.fp) if (r.midi === midi && r.fid >= 0 && r.t1 >= Tf - 0.03 && (!best || r.t0 < best.t0)) best = r;
    return best;
  }
  function pick5(rs) {
    if (rs.length <= 5) return rs;
    const keep = [rs[0]];
    for (let k = 1; k <= 3; k++) keep.push(rs[Math.round(k * (rs.length - 1) / 4)]);
    keep.push(rs[rs.length - 1]);
    return Array.from(new Set(keep));
  }

  // one beam transition: give the notes of group g the fingers in `combo` (ascending = left->right in mirrored space)
  function brStep(prev, g, rs, combo) {
    const on = g.t0, k = rs.length, fl = prev.fl.slice(), rr = [], used = [false, false, false, false, false];
    let cost = 0, xh = 0; _geoHard = 0;
    const pk = prev.km || {}, km = {};                                // which finger played which key in the last second
    for (const key in pk) if (on - pk[key].t < 1.0) km[key] = pk[key];
    const rep0 = k === 1 && prev.k === 1 && rs[0].midi === prev.lastMidi;
    let heldW = 0;                                                    // white keys still held by fingers that are not playing now
    for (let f = 0; f < 5; f++) { const L = prev.fl[f]; if (L && !L.b && L.end > on + 0.03 && combo.indexOf(f) < 0) heldW++; }
    for (let j = 0; j < k; j++) {
      const r = rs[j], f = combo[j], P = FING[f], L = prev.fl[f];
      used[f] = true;
      if (!rep0 && km[r.midi] && km[r.midi].f !== f) cost += 1.5;      // a key keeps its finger: coming back to it with a different one is clumsy
      if (L && L.end > on + 0.03) cost += BR.BUSY;                  // finger still holds another key
      cost += BR.W_PREF * P.pref;
      if (r.nnc) cost += BR.W_NN * r.nnc[f]; if (r.nnd !== undefined && r.nnd !== f) cost += BR.W_NND;                        // neural prior: -log p(finger | musical context), learned from annotated fingerings
      if (r.habit !== undefined && r.habit !== f) cost += BR.W_HABIT;   // pianists finger a repeated figure the same way every time
      if (r.black) { cost += f === 0 ? 0.7 : f === 4 ? 0.3 : f === 3 ? 0.08 : 0; if (f === 0 || f === 4) cost += BR.W_BLKHELD * Math.min(heldW, 3); }
      rr.push(r.X - P.rest[0]);
      fl[f] = { X: r.X, end: r.t1, b: r.black ? 1 : 0, m: r.m };
    }
    for (let f = 0; f < 5; f++) if (!used[f]) {                      // fingers still holding keys shape the hand too
      const L = prev.fl[f];
      if (L && L.end > on + 0.03) {
        rr.push(L.X - FING[f].rest[0]);
        for (let j = 0; j < k; j++) if (L.X !== rs[j].X && (f < combo[j]) !== (L.X < rs[j].X)) cost += 2.5;
      }
    }
    // geometric span check: every pair of keys that are down together must be reachable by that pair of fingers
    for (let j = 0; j < k; j++) for (let j2 = j + 1; j2 < k; j2++) cost += geoSpan(combo[j], combo[j2], rs[j2].m - rs[j].m);
    for (let f = 0; f < 5; f++) if (!used[f]) {                      // ...including keys still held by the other fingers
      const L = prev.fl[f];
      if (L && L.m !== undefined && L.end > on + 0.03) for (let j = 0; j < k; j++) cost += f < combo[j] ? geoSpan(f, combo[j], rs[j].m - L.m) : geoSpan(combo[j], f, L.m - rs[j].m);
    }
    let c = 0; for (const v of rr) c += v; c /= rr.length;
    let mis = 0; for (const v of rr) mis += (v - c) * (v - c);
    cost += BR.W_FIT * mis;                                          // how far the chord shape is from a relaxed hand
    const rep1 = k === 1 && prev.k === 1 && rs[0].midi === prev.lastMidi;   // repeated note: the hand stays put, only the finger changes
    const chain = rep1 ? [combo[0]].concat(prev.chain || []).slice(0, 8) : [combo[0]];   // fingers used so far on this repeated key
    if (prev.c !== null && !rep1) cost += BR.W_SHIFT * Math.abs(c - prev.c) * (1 + BR.SHIFT_TEMPO / (Math.max(0.03, on - prev.t0) + 0.1));
    let hv = rep1 ? (prev.v === undefined ? null : prev.v) : null;   // wrist momentum: a hand has mass, so the beam prefers smooth velocity changes
    if (prev.c !== null && !rep1) {
      hv = (c - prev.c) / Math.max(BR.MOM_DT, on - prev.t0);
      if (prev.v != null) {
        let m = BR.W_MOM * Math.pow(Math.max(0, Math.abs(hv - prev.v) - BR.MOM_FREE), 2);
        if (hv * prev.v < 0 && Math.min(Math.abs(hv), Math.abs(prev.v)) > BR.MOM_REV_V) m += BR.MOM_REV;
        cost += Math.min(m, BR.MOM_CAP);
      }
    }
    if (k === 1 && prev.k === 1) {
      const r = rs[0], f = combo[0], dF = f - prev.lastF, dt = on - prev.t0;
      if (r.midi === prev.lastMidi) {                                // repeated note: a finger cannot re-strike a key quickly, so fast repeats alternate fingers
        if (dF === 0) cost += dt < 0.12 ? 2.0 : dt < 0.2 ? 0.8 : 0;
        else cost += dt < 0.25 ? 0 : 0.2;
        if (dt < 0.3) { const nd = new Set(chain).size; if (nd > 2) cost += 3.0 * (nd - 2); }   // a real hand alternates two fingers on a key, it does not rotate through four
      }
      else if (dF === 0) cost += Math.abs(r.X - prev.lastX) <= 4 ? 3.0 : 0.35;   // one finger cannot walk along neighbouring keys (leaps are fine)
      else if ((r.X - prev.lastX) * dF < 0) { if (f === 0 || prev.lastF === 0) { const o = f === 0 ? prev.lastF : f; cost += o === 1 ? 1.5 : o === 4 ? 2.5 : 0.2; } else { cost += BR.CROSS; xh++; } }  // thumb under/over is normal, 3-over-4 is not
      if (r.midi !== prev.lastMidi) {                                  // anatomical run rules (BR.SAME_F / THUMBX / OVERX)
        if (dF === 0 && dt < 0.25) cost += BR.SAME_F;
        else if (dF !== 0 && dt < 0.8) { const up = r.X > prev.lastX; if (f === 0 && up) cost += BR.THUMBX[prev.lastF]; else if (prev.lastF === 0 && !up) cost += BR.OVERX[f]; }
      }
      if (dF !== 0 && r.midi !== prev.lastMidi) {                     // melodic jump between two different fingers: can that finger pair span it?
        const w = dt < 0.3 ? 1 : dt < 0.8 ? 0.5 : 0.15, dm = r.m - prev.lastM;   // slow passages leave time to re-position the hand
        cost += w * (f > prev.lastF ? geoSpan(prev.lastF, f, dm) : geoSpan(f, prev.lastF, -dm));
      }
    }
    return { cost: prev.cost + cost, hard: (prev.hard || 0) + _geoHard + xh, parent: prev, g, rs, combo, fl, c: rep1 && prev.c !== null ? prev.c : c, v: hv, t0: on, k, lastF: combo[0], lastX: rs[0].X, lastM: rs[0].m, lastMidi: rs[0].midi, chain, km: (() => { for (let j = 0; j < k; j++) km[rs[j].midi] = { f: combo[j], t: on }; return km; })() };
  }

  function brainPlan(h, Tf, mode, u) {
    const list = [], i0 = firstNoteIndex(Tf - 4);
    for (let i = i0; i < notes.length; i++) {
      const n = notes[i];
      if (n.t0 > Tf + Q.LA) break;
      if (n.t0 + n.dur < Tf - 0.4) continue;
      const ki = keyInfo(n.midi); if (!ki) continue;
      if (noteSide(i, n, ki, mode) !== h.side) continue;
      list.push({ i, midi: n.midi, m: h.sx * n.midi, x: ki.x, X: h.sx * ki.x / u, black: ki.black, t0: n.t0, t1: n.t0 + n.dur, vel: n.velocity === undefined ? 0.7 : n.velocity, fid: -1 });
    }
    for (const i of Array.from(h.fpMap.keys())) if (i < i0) h.fpMap.delete(i);
    if (PRE.valid) for (const r of list) { const f = PRE.fid.get(r.i); if (f !== undefined) { h.fpMap.set(r.i, f); r.pre = true; } }
    if (PRE.habit && (PRE.valid || PRE.building)) for (const r of list) { const hf = PRE.habit.get(r.i); if (hf !== undefined) r.habit = hf; }
    {
      const nnWhole = (PRE.valid || PRE.building) ? PRE.nn[h.side] : null;
      if (nnWhole) { for (const r of list) { const c = nnWhole.get(r.i); if (c) { r.nnc = c; if (c.d !== undefined) r.nnd = c.d; } } }   // costs from the whole-piece read of the network
      else { const cb = document.getElementById("handsNeural"); if (Q.NN && window.HandsAI && window.HandsAI.ready && true) window.HandsAI.annotate(list, h.side); }   // adds r.nnc to every note of this hand
    }
    const groups = [];
    for (const r of list) {
      const g = groups[groups.length - 1];
      if (g && r.t0 - g.t0 <= BR.GROUP) g.rs.push(r); else groups.push({ t0: r.t0, rs: [r] });
    }
    for (const g of groups) { g.rs.sort((a, b) => a.X - b.X); g.rs5 = pick5(g.rs); }
    h.over = groups.filter((g) => g.rs.length > 5);

    let node = { cost: 0, parent: null, fl: [null, null, null, null, null], c: null, v: null, t0: 0, k: 0 }, gi = 0;
    for (; gi < groups.length; gi++) {                               // frozen prefix (already being acted on)
      const g = groups[gi];
      if ((g.t0 > Tf + Q.LOCK && !g.rs5.every((r) => r.pre)) || !g.rs5.every((r) => h.fpMap.has(r.i))) break;
      const combo = g.rs5.map((r) => h.fpMap.get(r.i));
      if (combo.some((f, j) => j && f <= combo[j - 1])) break;
      node = brStep(node, g, g.rs5, combo);
      g.rs5.forEach((r, j) => { r.fid = combo[j]; });
    }
    const first = gi, base = node.hard || 0;
    const search = (W) => {
      let beam = [node];
      for (let q = first; q < groups.length; q++) {
        const g = groups[q], k = g.rs5.length, next = [];
        for (const b of beam) for (const combo of COMBOS[k]) next.push(brStep(b, g, g.rs5, combo));
        next.sort((a, b) => a.cost - b.cost);
        beam = next.length > W ? next.slice(0, W) : next;
      }
      return beam[0];
    };
    let best = search(Q.BEAM);
    // render: if the best plan still has an impossible grip (span no hand can make, non-thumb finger crossing),
    // search again with a doubled beam; keep the wider result only while it actually gets rid of some of them
    for (let t = 0, W = Q.BEAM; t < Q.WIDEN && (best.hard || 0) > base; t++) {
      W *= 2;
      const alt = search(W);
      if ((alt.hard || 0) < (best.hard || 0)) best = alt; else { if ((alt.hard || 0) === (best.hard || 0) && alt.cost < best.cost) best = alt; break; }
    }
    for (let nd = best; nd && nd.rs; nd = nd.parent) {
      nd.rs.forEach((r, j) => { r.fid = nd.combo[j]; h.fpMap.set(r.i, r.fid); });
    }
    h.fp = list.filter((r) => r.fid >= 0);
    h.bTo = Tf + Q.LA; h.bAt = Tf;
  }

  // plans both hands; chords with more than 5 notes in one hand hand their extreme notes over to the other
  // hand (if it has free fingers) so that every key gets a finger
  function brainRefresh(Tf, mode, u) {
    const R = HANDS.R, L = HANDS.L;
    const due = Q.REPLAN > 0 && (Tf - R.bAt >= Q.REPLAN || Tf - L.bAt >= Q.REPLAN || Tf < R.bAt || Tf < L.bAt);
    if (!due && Tf + 1.0 < R.bTo && Tf + 1.0 < L.bTo) return;
    brainPlan(R, Tf, mode, u); brainPlan(L, Tf, mode, u);
    let changed = false;
    for (const h of [R, L]) {
      if (trackMode(mode)) break;                                   // each hand stays on its own track: never hand notes over
      const o = h === R ? L : R;
      for (const g of h.over) {
        let cnt = 0; for (const r of o.fp) if (Math.abs(r.t0 - g.t0) <= BR.GROUP) cnt++;
        const move = Math.min(5 - cnt, g.rs.length - 5);
        for (let j = 0; j < move; j++) { SIDE.set(g.rs[j].i, o.side); h.fpMap.delete(g.rs[j].i); changed = true; }
      }
    }
    if (changed) { brainPlan(R, Tf, mode, u); brainPlan(L, Tf, mode, u); }
  }

  // finger slots for the current plan, taken from the lookahead; null = fall back to the local search
  function brainAssign(h, plan, Tf) {
    const res = {}, recs = {}, used = [false, false, false, false, false], rl = [];
    for (const p of plan) {
      const r = findRec(h, p.midi, Tf);
      if (!r) return null;
      rl.push([p, r]);
    }
    rl.sort((a, b) => a[1].t0 - b[1].t0);                            // a finger can only target one key: the earlier note wins
    for (const [p, r] of rl) {
      if (used[r.fid]) continue;
      used[r.fid] = true;
      res[p.midi] = h.side === "R" ? r.fid : 4 - r.fid; recs[p.midi] = r;
    }
    h.recs = recs;
    return res;
  }

  // latest started / next upcoming note of every finger
  function brainTimeline(h, Tf) {
    const prev = [null, null, null, null, null], next = [null, null, null, null, null];
    for (const r of h.fp) { if (r.t0 <= Tf) prev[r.fid] = r; else if (!next[r.fid]) next[r.fid] = r; }
    return { prev, next };
  }

  // where the hand should be: time-weighted mean of the "hand origins" the next notes imply, but only of notes
  // within one hand position (never an average of two distant places), with early departure for big leaps
  function brainGlide(h, S) {
    const u = S.u, org = (r) => r.x - h.sx * FING[r.fid].rest[0] * u;
    const groupOrigin = (r0) => { let s = 0, n = 0; for (const r of h.fp) if (r.t0 >= r0.t0 && r.t0 <= r0.t0 + BR.GROUP) { s += org(r); n++; } return s / n; };
    let cur = null, first = null;
    for (const r of h.fp) { if (r.t0 <= S.Tf) { if (r.t1 > S.Tf) cur = r; } else { first = r; break; } }
    const nxtO = first ? groupOrigin(first) : null, curO = cur ? groupOrigin(cur) : null;
    let primary = null, leap = false;
    // A person does not drift away from the keys right after a strike: the hand stays where it is and leaves just in
    // time to ARRIVE at the next onset. Travel time grows with the distance (long leap = earlier departure).
    const trT = (d) => clamp(0.30 + 0.035 * d / u, 0.32, 0.75);   // includes the ~0.15 s the smoothing springs need to catch up
    if (cur) {
      primary = curO;
      const d = first ? Math.abs(nxtO - curO) : 0;
      if (first && d > 4 * u && S.Tf > cur.t0 + 0.07 && S.Tf >= first.t0 - trT(d)) { primary = nxtO; leap = true; }   // time to go
    } else if (first) {
      const d = h.ox !== null ? Math.abs(nxtO - h.ox) : 0;
      if (h.ox !== null && d > 4 * u && S.Tf < first.t0 - trT(d)) return h.ox;   // far away and still early: stay put
      primary = nxtO; leap = h.ox !== null && d > 4 * u;
    }
    if (primary === null) return null;
    let sw = 0, sxs = 0;
    for (const r of h.fp) {
      const tau = r.t0 - S.Tf;
      if (tau > 0.5) break;
      const o = org(r);
      if (Math.abs(o - primary) > 5 * u) continue;
      let w;
      if (tau < -0.12) { if (r.t1 <= S.Tf) continue; w = 0.45; }
      else w = Math.exp(-(((tau - 0.10) / 0.24) ** 2));
      sw += w; sxs += w * o;
    }
    h.boost = leap ? clamp(0.32 / Math.max(first.t0 - S.Tf - 0.02, 0.1), 1, 2.6) : 1;
    if (leap) return primary;
    return sw > 0.02 ? sxs / sw : (cur || h.ox === null ? primary : null);
  }

  // ----------------------------------------------------------
  // HUMAN FEEL - tweak these to taste
  // ----------------------------------------------------------
  const HUMAN = {
    free: [0.20, 0.27, 0.29, 0.25, 0.20], // relaxed hover height of idle fingers (thumb..pinky); lower = closer to keys
    couple: 0.12,   // (legacy, no longer used - see sympathy)
    sympathy: 0.22, // tendon coupling: a free finger next to a pressing finger dips by up to this fraction (0.15..0.25) of its hover height; ring/pinky link strongest (LINK)
    handGap: 1.2,   // minimum distance between the two wrists, in palm widths (1.1..1.3): closer than that and the hands are pushed apart
    crossNear: 1.5, // hands count as "crossing" when their notes are this many keys apart or less (1..2)
    crossLift: 0.7, // extra wrist height (hover units) of the hand that passes over the other one
    restFloor: 0.08,// a free finger never sinks below this lift (stays slightly above the keys instead of lying on them)
    restCurl: [0.9, 1.0, 1.1, 1.2, 1.3], // arch of a hovering finger per finger (thumb..pinky): outer fingers curl more
    vary: 0.14,     // per-note random variation of strike height (0 = every strike identical)
    curve: 0.50,    // minimum knuckle curl of hovering fingers (rad) - fingers are never ruler-straight
    settle: 0.18,   // how much a held key "relaxes" after bottoming out
    anticip: 1.0,   // seconds before its note that an idle finger starts drifting over the key
    anticipAmt: 0.45,// how far (0..1) it gets before the strike window takes over
    slideMin: 0.50, // a finger resting on a key slides sideways at only this fraction of normal speed (it lifts first, then moves)
    tipCurl: 0.95,  // fingertip curl of relaxed hovering fingers (0.55 = straight-ish, higher = more curled)
    fstr: [0.90, 1.00, 1.04, 0.92, 0.84], // strike amplitude per finger (thumb..pinky): weak fingers lift less
    restBob: 1.6,   // seconds of rest after which the hand is fully raised (shorter rests = it stays low, no bobbing)
    roll: 0.07,     // how far the forearm rolls toward the playing finger (rad; pinky side dips when the pinky plays)
    bkRaise: 0.35,  // extra wrist height while the current/next chord contains black keys (the hand rises so the fingers can reach the shorter, higher keys without buckling)
    bkTilt: 0.14,   // extra forward attack angle (rad) for the same situation
    edgeRoll: 0.06, // forearm roll (rad, ~3.5 deg) when the thumb / pinky reaches onto a black key or the edge of a wide octave: weight moves to that side
    moveLean: 0.14, // max lean of the hand (rad, ~8 deg) in the direction of a fast wrist move (long runs); 0 = off
    swing: 0.04,    // hand swings a little toward the finger that is playing (rad)
    life: 1,        // 0 = a perfectly still wrist (robot); 1 = the hand/forearm breathes and drifts a little, like a person (visual only, 0..2)
    glide: 18,      // stiffness of the extra smoothing stage on the hand target (lower = softer/rounder travel, higher = hand arrives sooner). Try 12..30
  };
  window.HUMAN = HUMAN;   // live tuning: open the browser console and type e.g. HUMAN.couple = 0
  // Playing-style presets. "elegant" (default) = calmer, rounder, more legato hands: less random strike variation,
  // fingers hover a little lower and more curved, a touch more wrist roll/swing toward the playing finger.
  // "classic" = the previous look, "lively" = bigger, more energetic strikes. Switch live with setHandsStyle("classic").
  const HUMAN_STYLES = {
    classic: { free: [0.20, 0.27, 0.29, 0.25, 0.20], couple: 0.12, vary: 0.14, curve: 0.50, settle: 0.18, anticipAmt: 0.45, tipCurl: 0.95, roll: 0.07, swing: 0.04 },
    elegant: { free: [0.17, 0.23, 0.25, 0.21, 0.17], couple: 0.14, vary: 0.08, curve: 0.56, settle: 0.22, anticipAmt: 0.55, tipCurl: 1.02, roll: 0.09, swing: 0.055 },
    // "pro": how a trained pianist moves - fingers stay close to the keys and curved, almost no random variation, the hand glides
    // legato and arrives early (long anticipation), keys sink a little and relax, the wrist follows the line without swinging
    pro:     { free: [0.12, 0.18, 0.20, 0.16, 0.12], couple: 0.16, vary: 0.04, curve: 0.62, settle: 0.26, anticip: 0.8, anticipAmt: 0.5, tipCurl: 1.08, roll: 0.085, swing: 0.045, glide: 13 },
    lively:  { free: [0.24, 0.32, 0.34, 0.29, 0.23], couple: 0.10, vary: 0.20, curve: 0.46, settle: 0.14, anticipAmt: 0.40, tipCurl: 0.90, roll: 0.10, swing: 0.07 },
  };
  window.setHandsStyle = function (name) {
    const st = HUMAN_STYLES[name];
    if (!st) { console.warn("[Hands] unknown style \"" + name + "\"; use " + Object.keys(HUMAN_STYLES).join(", ")); return false; }
    Object.assign(HUMAN, st, { free: st.free.slice() });
    try { localStorage.setItem("bp_hands_style", name); } catch (e) {}
    return true;
  };
  { let saved = null; try { saved = localStorage.getItem("bp_hands_style"); } catch (e) {} window.setHandsStyle(HUMAN_STYLES[saved] && saved !== "elegant" ? saved : "pro"); }   // "elegant" was the old default: everyone moves up to "pro" (pick another with setHandsStyle("classic"|"lively"))
  const LINK = [0.5, 0.9, 1.2, 1.3];        // coupling strength thumb-index, index-middle, middle-ring, ring-pinky
  const nrand = (i) => { const x = Math.sin(i * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };
  // slow, non-repeating wander (three incommensurate sines) instead of one obvious sine
  const wob = (t, ph) => 0.55 * Math.sin(t + ph) + 0.30 * Math.sin(t * 2.3 + ph * 2.1 + 1.3) + 0.15 * Math.sin(t * 3.9 + ph * 0.7);

  // finger height above the key (0 = on the key) around one strike
  function strikeLift(tau, avail, sinceRel, vel, jit) {
    avail = clamp(avail, 0.03, 0.9);
    const b = lerp(0.16, 0.42, clamp(avail / 0.6, 0, 1));            // fast passages: fingers stay close to the keys
    const D = Math.min(lerp(0.16, 0.07, clamp(vel, 0, 1)), 0.5 * avail);
    const peak = (b + (0.08 + 0.5 * vel) * clamp(avail / 0.45, 0.2, 1)) * (1 + (jit || 0));
    const Wup = Math.min(0.22, Math.max(0, 0.6 * (avail - D)));
    if (tau <= D) { const s = Math.max(0, tau) / D; return peak * s * s; }   // accelerating strike
    const rise = sinceRel === Infinity ? 1 : smooth(clamp(sinceRel / 0.2, 0, 1));   // gentle lift off the previous key
    const hov = b * rise;
    if (tau <= D + Wup) return lerp(peak, hov, smooth((tau - D) / Wup));
    return hov;
  }

  // ----------------------------------------------------------
  // Fingering: pick which finger slot (0..4, left -> right on screen)
  // plays which note. Cost = misfit of the chord shape + hand travel
  // + finger preference + a penalty for changing a finger mid-note.
  // ----------------------------------------------------------
  const SLOT_PREF = (side, s) => FING[side === "R" ? s : 4 - s].pref;
  const slotRestX = (side, s) => side === "R" ? FING[s].rest[0] : -FING[4 - s].rest[0];

  function chooseSlots(h, plan, u) {
    const n = plan.length;
    const res = {};
    if (!n) return res;
    const MU = 0.5;
    const A = h.ox !== null ? h.ox / u : null;
    let best = null, bestCost = Infinity;
    const combo = [];

    function evaluate() {
      let sumR = 0;
      const r = new Array(n);
      for (let i = 0; i < n; i++) { r[i] = plan[i].x / u - slotRestX(h.side, combo[i]); sumR += r[i]; }
      const c = (sumR + (A !== null ? MU * A : 0)) / (n + (A !== null ? MU : 0));
      let cost = 0;
      for (let i = 0; i < n; i++) {
        cost += (r[i] - c) * (r[i] - c);
        const id = h.side === "R" ? combo[i] : 4 - combo[i];
        cost += FING[id].pref;
        if (plan[i].black && (id === 0 || id === 4)) cost += 0.5;
        const prev = h.assign[plan[i].midi];
        if (prev !== undefined && prev !== combo[i]) cost += 0.35;
      }
      if (A !== null) cost += MU * (c - A) * (c - A);
      if (cost < bestCost) { bestCost = cost; best = combo.slice(); }
    }
    (function rec(start, depth) {
      if (depth === n) { evaluate(); return; }
      for (let s = start; s <= 5 - (n - depth); s++) { combo[depth] = s; rec(s + 1, depth + 1); }
    })(0, 0);

    for (let i = 0; i < n; i++) res[plan[i].midi] = best[i];
    return res;
  }

  // ----------------------------------------------------------
  // Motion: critically-damped springs (smooth accelerate/decelerate,
  // no instant snapping), hand rotation, arm swing, finger limits
  // ----------------------------------------------------------
  // ---- sync probe: how late does a fingertip actually reach its key, compared with the note onset? ----
  // Sound and key highlight come from the MIDI clock (that stays the source of truth, so exported audio stays exact).
  // The hand is the part that has to keep up: every struck note is measured (time from onset until the fingertip is
  // down on the key; 0 if it was already there) and the aim-ahead of the NEXT strikes (h.lead, default 20 ms) is
  // nudged by that error. Live numbers: window.HANDS_SYNC = { n, late, emaMs, leadL, leadR }.
  const SYNC = { n: 0, late: 0, emaMs: 0, leadL: 0.02, leadR: 0.02 };
  if (typeof window !== "undefined") window.HANDS_SYNC = SYNC;
  function syncProbe(h, t, rec, Tf) {
    if (t.mi === rec.i) return;                                   // this note was already measured
    const since = Tf - rec.t0;
    if (since < 0) return;
    if (since > 0.4) { t.mi = rec.i; return; }                    // seek / missed window: ignore
    if (t.mf !== rec.i) { t.mf = rec.i; t.mpre = t.lift <= 0.12; }
    if (t.lift > 0.12) return;                                    // fingertip not on the key yet
    const lag = t.mpre ? 0 : since;
    t.mi = rec.i;
    SYNC.n++; if (lag > 0.03) SYNC.late++;
    SYNC.emaMs += (lag * 1000 - SYNC.emaMs) * 0.05;
    h.lead = clamp((h.lead || 0.02) + (lag > 0.015 ? 0.25 * lag : lag < 0.008 ? -0.002 : 0), 0.02, 0.10);
    SYNC[h.side === "L" ? "leadL" : "leadR"] = h.lead;
  }
  // Contact shadow: ONE smooth, blurred ellipse per fingertip (and one under each palm), pushed slightly toward the player
  // (+Y on the screen). Opacity stays subtle: 0.06 while the finger hovers -> 0.28 when it presses a key; it widens and
  // softens as the finger lifts. No allocations.
  function setShadow(bl, t, u, s, bk) {
    const lf = clamp(t.lift, 0, 1.2);
    const touch = smooth(clamp(Math.max(clamp(t.press, 0, 1), 1 - lf / 0.3), 0, 1));       // 1 = fingertip on the key, 0 = hovering
    bl.position.set(t.x + 0.05 * u, 0.4 * s + bk, t.y + (0.22 + 0.25 * lf) * u);
    bl.scale.set((1.7 + 1.0 * lf - 0.3 * touch) * u, 1, (1.2 + 0.8 * lf - 0.2 * touch) * u);
    bl.material.opacity = 0.06 + 0.22 * touch;
  }
  function palmShadow(pm, c, h, u, s) {                       // the palm's shadow: darker and tighter the lower the hand is
    const lo = 1 - clamp(h.hh / 1.2, 0, 1), k = lo * lo * (3 - 2 * lo);
    pm.position.set(c[0] + 0.08 * u, 0.38 * s, c[1] + 0.45 * u);
    pm.scale.set((3.6 + 0.9 * (1 - k)) * u, 1, (4.4 + 1.1 * (1 - k)) * u);
    pm.material.opacity = 0.05 + 0.10 * k;
  }
  // Lean in the direction of travel: a fast run makes the hand tip (roll about the depth axis) toward the way it is going,
  // like a real pianist's hand follows the forearm. Smoothed per hand, nothing below ~5 key-units/s.
  function moveLean(h, u, dt) {
    const v = h.vx / u, a = Math.abs(v), k = clamp((a - 5) / 11, 0, 1);            // 0 below 5 u/s, full at 16 u/s
    const tgt = -Math.sign(v) * HUMAN.moveLean * k * k * (3 - 2 * k);              // rotation.z < 0 tips the top of the hand toward +x
    const e = 1 - Math.exp(-Math.max(0, dt || 0) * 9);
    h.lean = (h.lean || 0) + (tgt - (h.lean || 0)) * (isFinite(e) ? e : 1);
    return h.lean;
  }
  function spr(o, k, vk, target, w, z, dt) {
    const n = Math.max(1, Math.ceil(dt * 240)), h = dt / n;
    for (let i = 0; i < n; i++) {
      o[vk] += (w * w * (target - o[k]) - 2 * z * w * o[vk]) * h;
      o[k] += o[vk] * h;
    }
  }

  // hand-local point (right-hand coords) -> canvas px, with mirror + wrist rotation
  function toWorld(h, u, q) {
    const lx = h.sx * q[0] * u, ly = (q[1] - PIV) * u;
    const c = Math.cos(h.rot), s = Math.sin(h.rot);
    return [h.ox + lx * c - ly * s, h.oy + PIV * u + lx * s + ly * c];
  }

  function contactY(p, id, S) {
    const st = FING[id].stag, u = S.u;
    if (p.black) return Math.min(pianoY + blackH * 0.9, pianoY + blackH * 0.35 + st * u * 0.2) - S.up;
    return Math.min(pianoY + whiteH * (window.HANDS_VIEW3D ? 0.80 : 0.93), S.whiteBase + st * u * 0.5);   // 3D view: keep the tip on the key, never over its front edge
  }

  // keep a fingertip anatomically reachable: sideways angle + reach (curl limit)
  function limitTip(h, f, u, x, y) {
    const m = toWorld(h, u, f.mcp), sx = h.sx;
    const vx = x - m[0], vy = y - m[1];
    const st = h.st || 1, a = clamp((Math.atan2(vx, -vy) - h.rot) * sx, f.minA * st, f.maxA * st);
    const L = f.len * u;
    const r = clamp(Math.hypot(vx, vy) / L, f.rMin, 1.08 + 0.1 * (st - 1));
    const wa = h.rot + sx * a;
    return [m[0] + Math.sin(wa) * r * L, m[1] - Math.cos(wa) * r * L];
  }

  function stepHand(h, S, plan, dt, snap, clock) {
    const u = S.u, sx = h.sx, sp = S.speed;

    const sig = plan.map((p) => p.midi).join(",");
    const tl = NATURAL ? brainTimeline(h, S.Tf) : null;
    if (sig !== h.sig) {
      const as = NATURAL ? brainAssign(h, plan, S.Tf) : null;
      h.assign = as || chooseSlots(h, plan, u); h.useBrain = !!as; h.sig = sig;
    }

    const tgt = [null, null, null, null, null];
    let sumX = 0, sumY = 0, cnt = 0, nAct = 0;
    // record mode: every finger presses exactly the notes the lookahead gave it (newest note wins),
    // so no key is skipped just because the local plan ran out of fingers
    const recMode = NATURAL && h.useBrain && h.fp.length > 0;
    if (recMode) {
      for (let id = 0; id < 5; id++) {
        const pv = tl.prev[id], nx = tl.next[id];
        let r = null, act = false;
        if (pv && S.Tf <= pv.t1) { r = pv; act = true; }
        else if (nx && nx.t0 - S.Tf <= LOOK) r = nx;
        else if (pv && S.Tf - pv.t1 < 0.12) r = pv;
        if (!r) continue;
        const cy = contactY(r, id, S);
        tgt[id] = { x: r.x, y: cy + (act ? 0.07 * u : 0), active: act, rec: r, black: !!r.black, m: r.midi };
        sumX += r.x - sx * FING[id].rest[0] * u; sumY += cy - FING[id].rest[1] * u; cnt++;
        if (act) nAct++;
      }
    }
    for (const p of recMode ? [] : plan) {
      const slot = h.assign[p.midi];
      if (slot === undefined) continue;
      const id = h.side === "R" ? slot : 4 - slot;
      const f = FING[id];
      const cy = contactY(p, id, S);
      const act = p.active && !p.retrig;
      tgt[id] = { x: p.x, y: cy + (act ? 0.07 * u : 0), active: act, rec: h.useBrain ? h.recs[p.midi] : null, black: !!p.black, m: p.midi };
      sumX += p.x - sx * f.rest[0] * u;
      sumY += cy - f.rest[1] * u;
      cnt++;
    }

    const restOy = S.whiteBase - FING[2].rest[1] * u;
    let targetOx, targetOy;
    if (cnt) { targetOx = sumX / cnt; targetOy = sumY / cnt; }
    else {
      targetOx = h.ox !== null ? h.ox : canvas.width * (h.side === "R" ? 0.56 : 0.42);
      targetOy = h.oy !== null ? h.oy : restOy;
      if (h.oy !== null) targetOy = restOy; // relax back to a calm height (slowly, see below)
    }

    // ---- hand-to-hand collision avoidance ----
    // (1) the wrists keep HUMAN.handGap palm widths between them: both hands give way, the idle one (or the one with fewer
    //     notes) gives way most. Computed from the RAW targets of both hands (an idle hand is held at the spot where it went
    //     idle), so there is no feedback loop and nothing to oscillate; the existing springs below smooth the shift.
    // (2) when the notes of the two hands cross or come within HUMAN.crossNear keys, the horizontal push fades out (the hands
    //     really have to overlap) and one hand rises so it passes ABOVE the other: the faster mover, the right hand by default.
    let crossLift = 0;
    {
      // Everything that used to flip with a single note on/off (how busy a hand is, whether the notes are close, who is the
      // faster mover) now goes through a low-pass filter, and the final shift is filtered too: the hands glide, they never twitch.
      if (h.ox === null) { h.hold = null; h.act = 0.1; h.cf = 0; h.sh = 0; h.spd = 0; }
      let x0 = 1e9, x1 = -1e9;
      for (let id = 0; id < 5; id++) if (tgt[id]) { x0 = Math.min(x0, tgt[id].x); x1 = Math.max(x1, tgt[id].x); }
      const rawX = cnt ? targetOx : (h.hold != null ? h.hold : (h.hold = targetOx));
      if (cnt) h.hold = null;
      h.rawOx = rawX; h.cx0 = cnt ? x0 : null; h.cx1 = cnt ? x1 : null;
      const lp = (tau) => { const k = 1 - Math.exp(-Math.max(0, dt || 0) / tau); return isFinite(k) ? k : 1; };
      h.act += ((nAct > 0 ? 1 : (cnt ? 0.5 : 0.1)) - h.act) * lp(0.35);       // how busy this hand is (slow): the busier one moves less
      h.spd += (Math.abs(h.vx) - h.spd) * lp(0.4);                              // smoothed speed
      const isR = h.side === "R", o = isR ? HANDS.L : HANDS.R;
      const ok = o.ox !== null && o.rawOx !== undefined && isFinite(o.rawOx);
      let cT = 0;                                                               // 0 = notes far apart .. 1 = notes cross / overlap
      if (ok && cnt && o.cx0 != null) {
        const dk = isR ? x0 - o.cx1 : o.cx0 - x1;                               // lowest right-hand note minus highest left-hand note
        cT = smooth(clamp(1 - dk / (HUMAN.crossNear * u), 0, 1));
      }
      h.cf += (cT - h.cf) * lp(cT > h.cf ? 0.12 : 0.5);                         // rises quickly, falls slowly: no flicker when the notes change
      const c = h.cf;
      let shiftT = 0;
      if (ok) {
        const minGap = HUMAN.handGap * (FING[4].mcp[0] - FING[1].mcp[0]) * u;
        const need = Math.min(clamp(minGap - (isR ? rawX - o.rawOx : o.rawOx - rawX), 0, minGap), 0.6 * minGap) * (1 - c);   // never push further than ~2 key widths
        shiftT = (isR ? 1 : -1) * need * o.act / (h.act + o.act);
        if (c > 0.02) {
          const w = clamp(0.5 + (isR ? 0.25 : -0.25) + (h.spd - o.spd) / (20 * u), 0, 1);
          crossLift = HUMAN.crossLift * c * smooth(clamp((w - 0.3) / 0.4, 0, 1));
        }
      }
      h.sh += (shiftT - h.sh) * lp(0.15);                                       // the shift itself is smoothed as well
      targetOx = rawX + h.sh;
    }

    h.boost = 1;
    if (NATURAL && h.useBrain && h.fp.length) { const gx = brainGlide(h, S); if (gx !== null) targetOx = gx; }
    if (!recMode) for (const p of plan) if (p.active) nAct++;
    if (cnt) { const hd = nAct; targetOy += 0.10 * u * Math.min(1, hd / 2); }
    // Reach guard: if a note is sounding / about to sound and the hand is still too far from where its fingers must be, the
    // fingers cannot touch the key (limitTip) and it is not pressed. Never let a late departure cause that: go there now, fast.
    if (cnt) {
      const need = sumX / cnt;
      let soon = false;
      for (let id = 0; id < 5; id++) { const q = tgt[id]; if (q && (q.active || (q.rec && q.rec.t0 - S.Tf < 0.2))) { soon = true; break; } }
      if (soon && Math.abs(need - targetOx) > 1.2 * u) { targetOx = need; h.boost = Math.max(h.boost, 1.8); }
    }

    // hand rotation: follows the forearm swing + tilts to fit chords on mixed white/black keys
    const farDist = (14 - PIV) * u;
    // The forearm swings but the hand stays nearly parallel to the keys, and the more the hand travels the less it twists
    // (the lagging forearm anchor used to yaw the whole hand by up to ~15 deg in every leap = the "crooked" look).
    const trv = clamp(Math.abs(h.vx) / (12 * u), 0, 1);
    let rotT = 0.45 * (1 - 0.6 * trv) * Math.atan2((h.ox !== null ? h.ox : targetOx) - h.ax, farDist);
    if (cnt >= 2) {
      const xs = [], ys = [];
      for (let id = 0; id < 5; id++) {
        if (!tgt[id]) continue;
        xs.push(sx * FING[id].rest[0] * u);
        ys.push(tgt[id].y - (targetOy + FING[id].rest[1] * u));
      }
      const mxv = xs.reduce((a, b) => a + b, 0) / xs.length, myv = ys.reduce((a, b) => a + b, 0) / ys.length;
      let num = 0, den = 0;
      for (let i = 0; i < xs.length; i++) { num += (ys[i] - myv) * (xs[i] - mxv); den += (xs[i] - mxv) * (xs[i] - mxv); }
      if (den > 0.6 * u * u) rotT += clamp(0.35 * num / den, -0.12, 0.12);
    }
    if (cnt) {                                                // pivot about the wrist toward the active finger (pinky -> outward, thumb -> inward)
      let sw = 0, sc = 0;
      for (let id = 0; id < 5; id++) if (tgt[id] && tgt[id].active) { sc += (id - 2) / 2; sw++; }
      if (sw) rotT += HUMAN.swing * sx * sc / sw;
    }
    rotT = clamp(rotT, -GEO.ROT_MAX, GEO.ROT_MAX);

    // idle: slow breathing sway so a resting hand never looks frozen
    if (!cnt) {
      targetOy += 0.05 * u * Math.sin(clock * 0.9 + h.ph);
      targetOx += 0.06 * u * Math.sin(clock * 0.6 + h.ph * 1.7);
      rotT += 0.025 * Math.sin(clock * 0.7 + h.ph);
    }

    if (h.ox === null) { h.ox = targetOx; h.oy = targetOy; h.ax = targetOx; snap = true; }
    if (snap) {
      h.ox = h.tx = h.gx = targetOx; h.oy = h.ty = h.gy = targetOy; h.vx = h.vy = h.tvx = h.tvy = h.gvx = h.gvy = 0;
      h.rf = 0; h.rvf = 0;
      h.ax = h.ox; h.avx = 0;
      h.rot = h.tr = 0; h.vrot = h.tvr = 0; h.st = 1; h.vst = 0;
      h.hh = 0.6; h.vhh = 0; h.pm = 0; h.vpm = 0; h.er = 0; h.ver = 0;
    } else {
      // two chained critically-damped springs per axis: the target is eased first, then the hand
      // follows the eased target => smooth S-curve start/stop instead of an abrupt push
      h.bs = (h.bs || 1) + (h.boost - (h.bs || 1)) * Math.min(1, dt * 25);
      // stage 0: the raw targets (brainGlide / chord centre / chord tilt) are piecewise: they JUMP whenever the
      // active chord, the leap decision or the weighting window changes. Feeding them straight into stiff springs
      // is what made the hand look crooked/jerky. Round them off first.
      const gl = (HUMAN.glide || 18) * sp;
      spr(h, "gx", "gvx", targetOx, gl * h.bs, 1, dt);
      spr(h, "gy", "gvy", targetOy, (cnt ? gl * 0.9 : 8 * sp), 1, dt);
      spr(h, "rf", "rvf", rotT, 9 * sp, 1, dt);
      spr(h, "tx", "tvx", h.gx, 26 * sp * h.bs, 1, dt);
      spr(h, "ty", "tvy", h.gy, (cnt ? 26 : 5) * sp, 1, dt);
      spr(h, "tr", "tvr", h.rf, 16 * sp, 1, dt);
      spr(h, "ox", "vx", h.tx, 30 * sp * h.bs, 1, dt);
      spr(h, "oy", "vy", h.ty, (cnt ? 30 : 5) * sp, 1, dt);
      spr(h, "ax", "avx", h.ox, 5 * sp, 1, dt);
      spr(h, "rot", "vrot", h.tr, 20 * sp, 1, dt);
    }

    // hand height above the keys (3D): hovers high when idle, rises in an ARC while the hand
    // travels sideways, settles low while keys are held
    const held = nAct;
    const arc = Math.min(1, Math.abs(h.vx) / (16 * u));
    let idleH = 0.95;                                          // hand hover during a rest: short rests keep the hand close to the keys
    if (!cnt && NATURAL && h.useBrain && h.fp.length) {
      let gap = 9; for (const r of h.fp) if (r.t0 > S.Tf) { gap = r.t0 - S.Tf; break; }
      idleH = lerp(0.35, 0.95, smooth(clamp((gap - 0.4) / HUMAN.restBob, 0, 1)));
    }
    // black keys in the current / upcoming chord: raise the wrist and steepen the attack angle (like a real pianist)
    let bkN = 0; for (let id = 0; id < 5; id++) if (tgt[id] && tgt[id].black) bkN++;
    const bkT = cnt ? clamp(bkN / 2, 0, 1) : 0;                // one black key = half effect, two or more = full
    const hhT = (cnt ? (held ? 0.0 : 0.28) : idleH) + 0.85 * arc * arc * (3 - 2 * arc) + HUMAN.bkRaise * bkT + crossLift;   // crossLift: this hand passes over the other
    let pmT = 0; for (const t of h.tips) pmT = Math.max(pmT, t.press);
    if (snap) { h.hh = hhT; h.vhh = 0; h.pm = pmT; h.vpm = 0; h.bkw = bkT; h.vbkw = 0; }
    else {
      spr(h, "hh", "vhh", hhT, 13 * sp, 1, dt);
      spr(h, "bkw", "vbkw", bkT, 10 * sp, 1, dt);
      spr(h, "pm", "vpm", pmT, 26 * sp, 1, dt);
    }

    if (NATURAL) {                                             // wide chords: the hand spreads (stretches) to reach all keys
      let md = 0;
      for (let id = 0; id < 5; id++) if (tgt[id]) md = Math.max(md, Math.abs(tgt[id].x - (h.ox + sx * FING[id].rest[0] * u)) / u);
      if (!snap) spr(h, "st", "vst", clamp(1 + (md - 0.7) * 0.5, 1, GEO.ST_MAX), 14 * sp, 1, dt);
    }
    {                                                          // forearm roll: the hand tilts toward the finger that is pressing
      let sw = 0, sc = 0;
      for (let id = 0; id < 5; id++) { const p = clamp(h.tips[id].press, 0, 1); sw += p; sc += p * (id - 2) / 2; }
      const rt = sw > 0.05 ? sc / sw : 0;
      if (snap) { h.roll = rt; h.vroll = 0; } else spr(h, "roll", "vroll", rt, 9 * sp, 1, dt);
    }
    {                                                          // pronation / supination: thumb or pinky reaching onto a black key (or the edge of a wide octave) moves the weight to that side
      const th = tgt[0], pk = tgt[4];
      let ex0 = 1e9, ex1 = -1e9;
      for (let id = 0; id < 5; id++) if (tgt[id]) { if (tgt[id].x < ex0) ex0 = tgt[id].x; if (tgt[id].x > ex1) ex1 = tgt[id].x; }
      const wide = th && pk ? clamp(((ex1 - ex0) / u - 6) / 4, 0, 1) : 0;     // thumb..pinky further apart than about an octave
      let erT = 0;                                              // -1 = thumb side .. +1 = pinky side
      if (th && th.black) erT -= th.active ? 1 : 0.6;
      if (pk && pk.black) erT += pk.active ? 1 : 0.6;
      erT = clamp(erT + 0.5 * wide, -1, 1);
      if (snap) { h.er = erT; h.ver = 0; } else spr(h, "er", "ver", erT, 8 * sp, 1, dt);
    }
    // ---- finger pass 1: where each finger wants to go, how high, how hard ----
    const GL = [], FL = [0, 0, 0, 0, 0], PT = [0, 0, 0, 0, 0], LW = [34, 34, 34, 34, 34], LZ = [0.85, 0.85, 0.85, 0.85, 0.85];
    const nb = (j) => (tgt[j] && tgt[j].active ? 1 : 0);
    const claim = new Map();                                         // for each upcoming key, the one finger that will play it first
    if (NATURAL && h.useBrain) for (let j = 0; j < 5; j++) {
      const q = tl.next[j];
      if (!q || tgt[j]) continue;
      const c = claim.get(q.midi);
      if (!c || q.t0 < c.t0 - 1e-6) claim.set(q.midi, { id: j, t0: q.t0 });
    }
    const keyTaken = (x) => tgt.some((q) => q && Math.abs(q.x - x) < 0.3 * u);   // some finger is already on / heading to this key
    const travel = Math.min(0.45, Math.abs(h.vx) / (22 * u));       // fingers curl up while the hand jumps
    for (let id = 0; id < 5; id++) {
      const f = FING[id], t = h.tips[id], g = tgt[id];
      const rp = toWorld(h, u, f.rest);
      const idleX = rp[0] + 0.05 * u * wob(clock * 1.0, t.ph);
      const idleY = rp[1] + 0.06 * u * wob(clock * 1.2, t.ph * 1.3);
      let gx = g ? g.x : idleX, gy = g ? g.y : idleY;
      if (!g && NATURAL && h.useBrain) {                           // idle finger drifts over the key it will play next
        const nx = tl.next[id], lead = nx ? nx.t0 - S.Tf : 9;
        const cl = nx ? claim.get(nx.midi) : null;
        if (lead > 0 && lead < HUMAN.anticip && cl && cl.id === id && !keyTaken(nx.x) && Math.abs(nx.x - rp[0]) < 3.2 * u) {   // out of reach = the whole hand will move, the finger must not fan out alone
          const w = HUMAN.anticipAmt * smooth(1 - lead / HUMAN.anticip);
          gx = lerp(gx, nx.x, w); gy = lerp(gy, contactY(nx, id, S), w);
        }
      }
      GL[id] = limitTip(h, f, u, gx, gy);
      const freeLift = HUMAN.free[id] + 0.06 * wob(clock * 0.8, t.ph + id) - 0.10 * (nb(id - 1) + nb(id + 1));
      let liftT = (g ? (g.active ? 0 : 0.30) : freeLift) + (g && g.active ? 0 : travel);
      let pressT = g && g.active ? 1 : 0, liftW = 34, liftZ = 0.85, nat = false;
      if (NATURAL && h.useBrain) {
        const pv = tl.prev[id];
        if (g && g.active) { liftT = 0; nat = true; }
        else {
          const nx = g && g.rec && g.rec.t0 > S.Tf ? g.rec : tl.next[id];
          if (nx && (g || nx.t0 - S.Tf < 0.4)) {
            const rel = pv && pv !== nx ? pv.t1 : -1e9, since = rel > -1e8 ? Math.max(0, S.Tf - rel) : Infinity;
            const avail = rel > -1e8 ? nx.t0 - rel : 0.9;
            const tau = nx.t0 - S.Tf - (h.lead || 0.02);              // the finger spring lags ~20 ms: aim early so contact lands on the onset (h.lead adapts, see syncProbe)
            const jit = (nrand(nx.i) - 0.5) * HUMAN.vary + HUMAN.fstr[id] - 1;           // every strike is a little different
            liftT = strikeLift(tau, avail, since, nx.vel, jit) + travel * 0.5 * clamp((tau - 0.1) / 0.15, 0, 1);
            nat = true;
            liftW = tau < 0.2 ? 100 : 48;                           // snappy only for the actual strike, soft while preparing
          } else if (pv && S.Tf - pv.t1 >= 0 && S.Tf - pv.t1 < 0.3) {   // just released: drift up off the key
            const q = smooth(clamp((S.Tf - pv.t1) / 0.2, 0, 1));
            liftT = HUMAN.free[id] * q; nat = true; liftW = 60;
          }
        }
        if (nat) { liftZ = 1; if (g && g.active) liftW = 100; }
        if (g && g.active && g.rec) {                                // harder notes press deeper, then the key relaxes a touch
          const sett = smooth(clamp((S.Tf - g.rec.t0) / 0.3, 0, 1));
          pressT = (0.7 + 0.35 * g.rec.vel) * (1 - HUMAN.settle * sett);
        }
      }
      FL[id] = liftT; PT[id] = pressT; LW[id] = liftW; LZ[id] = liftZ;
    }

    // ---- arch: a finger that is NOT on a key but sits between two fingers that are spreads evenly between them. ----
    // Otherwise it stays at its rest offset next to the hand centre, so in a wide chord (e.g. thumb + pinky a ninth apart)
    // the free fingers bunch up beside one outer finger and the hand looks like a claw.
    for (let id = 1; id < 4; id++) {
      if (tgt[id]) continue;
      let a = -1, b = -1;
      for (let j = id - 1; j >= 0; j--) if (tgt[j]) { a = j; break; }
      for (let j = id + 1; j < 5; j++) if (tgt[j]) { b = j; break; }
      if (a < 0 || b < 0) continue;
      const ex = lerp(tgt[a].x, tgt[b].x, (id - a) / (b - a));
      GL[id] = limitTip(h, FING[id], u, lerp(GL[id][0], ex, 0.85), GL[id][1]);
    }

    // ---- finger coupling: tendons link neighbouring fingers, so a free finger next to a striking one
    // is pulled down a little (and up a little when its neighbour winds up) ----
    const dn = h.tips.map((t) => Math.max(clamp(t.press, 0, 1), clamp(1 - t.lift / 0.2, 0, 1)));
    const upw = h.tips.map((t) => clamp((t.lift - 0.45) / 0.4, 0, 1));
    for (let id = 0; id < 5; id++) {
      if (tgt[id]) continue;
      let d = 0, w = 0;
      if (id > 0) { d += LINK[id - 1] * dn[id - 1]; w += LINK[id - 1] * upw[id - 1]; }
      if (id < 4) { d += LINK[id] * dn[id + 1]; w += LINK[id] * upw[id + 1]; }
      const k = HUMAN.sympathy, nrm = 1 / LINK[3];                           // LINK normalised: ring-pinky = 1, thumb-index ~0.4
      const dip = clamp(d * nrm, 0, 1.2) * k, rise = clamp(w * nrm, 0, 1) * 0.5 * k;
      FL[id] = clamp(FL[id] * (1 - dip + rise), HUMAN.restFloor, 1.2);       // relative dip (15..25 %), never down on the keys
    }

    // ---- finger pass 2: springs ----
    const pressedNow = new Map();   // midi -> press depth of the keys a fingertip is REALLY pressing right now (see window.HANDS_PRESSED)
    for (let id = 0; id < 5; id++) {
      const t = h.tips[id], g = tgt[id], goal = GL[id];
      if (snap) {
        t.x = goal[0]; t.y = goal[1]; t.vx = t.vy = 0;
        t.lift = FL[id]; t.vl = 0; t.press = PT[id]; t.vp = 0;
      } else {
        const lg = g && g.active ? 1 : HUMAN.slideMin + (1 - HUMAN.slideMin) * smooth(clamp(t.lift / 0.2, 0, 1));
        spr(t, "x", "vx", goal[0], (g ? 44 : 20) * sp * lg, 1, dt);
        spr(t, "y", "vy", goal[1], (g ? 44 : 20) * sp * lg, 1, dt);
        spr(t, "lift", "vl", FL[id], LW[id] * sp, LZ[id], dt);
        spr(t, "press", "vp", PT[id], 80 * sp, 0.92, dt);
      }
      if (!snap && g && g.active && g.rec) syncProbe(h, t, g.rec, S.Tf);
      t.press = clamp(t.press, 0, 1.05);
      const q = limitTip(h, FING[id], u, t.x, t.y);
      t.x = q[0];
      t.y = window.HANDS_VIEW3D ? Math.min(q[1], pianoY + whiteH * 0.86) : q[1];   // 3D view: a fingertip (thumb!) must not hang past the front edge of the keys
      // a key counts as pressed only while the finger assigned to it is over it and pushed down (hysteresis: it stays down a bit longer)
      if (g && g.active && g.m !== undefined) {
        const was = h.pressed && h.pressed.has(g.m);
        if (t.press >= (was ? 0.15 : 0.3) && Math.abs(t.x - g.x) <= 0.7 * u) pressedNow.set(g.m, t.press);
      }
    }
    h.pressed = pressedNow;

    // neighbouring fingers cannot occupy the same spot (pressed ones hold their place)
    const ord = sx > 0 ? [1, 2, 3, 4] : [4, 3, 2, 1];
    const minGap = 0.55 * u;
    for (let k = 0; k < 3; k++) {
      const a = h.tips[ord[k]], b = h.tips[ord[k + 1]];
      const gap = b.x - a.x;
      if (gap < minGap && Math.abs(a.y - b.y) < 0.9 * u) {
        const wa = 1 / (1 + 4 * a.press), wb = 1 / (1 + 4 * b.press), push = minGap - gap;
        a.x -= push * wa / (wa + wb);
        b.x += push * wb / (wa + wb);
      }
    }
  }

  // ----------------------------------------------------------
  // True-3D renderer. It reuses ALL the motion
  // above (plans, fingering, springs): the 2D state (hand origin/rotation,
  // fingertip x/y, lift, press) drives a real 3D hand that three.js draws
  // into an offscreen WebGL canvas, lit from the upper left, with soft
  // shadows on the keys, and then composites over the piano.
  // World: x = canvas x, z = canvas y (down the screen), y = height above keys.
  // The hand model is built in centimetres (1 key = 2.35 cm) and scaled.
  // ----------------------------------------------------------
  const K2 = 2.35;
  let G3 = null, g3Broken = false, threeState = 0;
  // Błąd renderu (utrata kontekstu WebGL, chwilowy brak CDN, rozmiar canvasu 0 px...) NIE wyłącza już rąk na stałe:
  // po krótkiej przerwie budujemy renderer od nowa (przerwa rośnie z 1,5 s do 10 s przy kolejnych błędach).
  let g3RetryAt = 0, g3Fails = 0;
  const nowMs = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
  function g3Fail(why) {
    g3Fails++;
    g3Broken = true;
    g3RetryAt = nowMs() + Math.min(10000, 1500 * g3Fails);
    if (typeof console !== "undefined") console.warn("3D hands failed (retry soon):", why);
    try { if (G3 && G3.env && G3.env.dispose) G3.env.dispose(); } catch (e) { /* ignore */ }
    try { if (G3 && G3.r) { G3.r.dispose(); if (G3.r.forceContextLoss) G3.r.forceContextLoss(); } } catch (e) { /* ignore */ }
    G3 = null; // g3Init() zbuduje wszystko od nowa (renderer, materiały, model glb)
  }

  function ensureThree() {
    if (typeof THREE !== "undefined") return true;
    if (threeState === 0) {
      threeState = 1;
      try {
        const sc = document.createElement("script");
        sc.src = "https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.min.js";
        sc.onerror = () => { try { sc.remove(); } catch (e) { /* ignore */ } threeState = 0; g3Fail("three.js did not load"); };
        document.head.appendChild(sc);
      } catch (e) { threeState = 0; g3Fail(e); }
    }
    return false;
  }

  const NSG = 20, NAG = 14;
  const sstep = (e0, e1, x) => { const t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t); };
  const segD = (px, pz, ax, az, bx, bz) => {
    const dx = bx - ax, dz = bz - az, l2 = dx * dx + dz * dz || 1, t = clamp(((px - ax) * dx + (pz - az) * dz) / l2, 0, 1);
    return Math.hypot(px - (ax + dx * t), pz - (az + dz * t));
  };

  // palm = smooth "pillow" built from the 2D outline, with real knuckle bumps,
  // metacarpal ridges, a thumb mound, and vertex colours for veins / blush
  function g3PalmGeo(sx) {
    const T = THREE, M = 72, K = 14, TH = 1.28;
    const ol = new T.CatmullRomCurve3(PALM.map((p) => new T.Vector3(p[0] * K2 * sx * 1.07, 0, (p[1] - 2.1) * K2)), true, "catmullrom", 0.5).getPoints(M).slice(0, M);
    let cx = 0, cz = 0; for (const p of ol) { cx += p.x / M; cz += p.z / M; }
    const kn = FING.slice(1).map((f) => [f.mcp[0] * K2 * sx, (f.mcp[1] - 2.1) * K2]);
    const top = (x, z) => {
      let h = 0;
      for (const k of kn) {
        h += 0.42 * Math.exp(-((x - k[0]) ** 2 + (z - k[1] - 0.4) ** 2) / (2 * 0.75 * 0.75));
        const d = segD(x, z, k[0], k[1] + 0.6, k[0] * 0.55, 3.4); h += 0.20 * Math.exp(-d * d / (2 * 0.32 * 0.32));
      }
      return h + 0.45 * Math.exp(-((x + 2.5 * sx) ** 2 + (z - 1.2) ** 2) / (2 * 1.5 * 1.5));
    };
    const veins = [[[-0.5 * sx, -3.2], [-1.0 * sx, 0.5], [-0.3 * sx, 4.6]], [[1.6 * sx, -3.0], [1.4 * sx, 0.8], [0.7 * sx, 4.4]]];
    const nv = (2 * K + 1) * M, pos = new Float32Array(nv * 3), col = new Float32Array(nv * 3), uv = new Float32Array(nv * 2), ix = [];
    for (let i = 0; i <= 2 * K; i++) {
      const t = i / K, k = t <= 1 ? t : 2 - t, side = t <= 1 ? 1 : -1;
      for (let j = 0; j < M; j++) {
        const p = ol[j], x = cx + (p.x - cx) * k, z = cz + (p.z - cz) * k, w = 1 - k * k;
        const y = side * TH * Math.sqrt(Math.max(0, 1 - Math.pow(k, 3.2))) * (side > 0 ? 1 : 0.85) + (side > 0 ? top(x, z) * w : 0);
        const v = (i * M + j) * 3; pos[v] = x; pos[v + 1] = y; pos[v + 2] = z;
        uv[(i * M + j) * 2] = x / 9; uv[(i * M + j) * 2 + 1] = z / 9;
        let cr = 1, cg = 1, cb = 1;
        if (side > 0) {
          for (const vn of veins) { const d = Math.min(segD(x, z, vn[0][0], vn[0][1], vn[1][0], vn[1][1]), segD(x, z, vn[1][0], vn[1][1], vn[2][0], vn[2][1])); const q = 0.16 * Math.exp(-d * d / (2 * 0.22 * 0.22)); cr -= q * 0.9; cg -= q * 0.5; cb -= q * 0.1; }
          for (const k2 of kn) { const b = Math.exp(-((x - k2[0]) ** 2 + (z - k2[1] - 0.4) ** 2) / (2 * 0.9 * 0.9)); cg -= 0.05 * b; cb -= 0.06 * b; }
        }
        col[v] = cr; col[v + 1] = cg; col[v + 2] = cb;
      }
    }
    for (let i = 0; i < 2 * K; i++) for (let j = 0; j < M; j++) {
      const a = i * M + j, b = i * M + (j + 1) % M, c = (i + 1) * M + j, d = (i + 1) * M + (j + 1) % M;
      ix.push(a, c, b, b, c, d);
    }
    const geo = new T.BufferGeometry();
    geo.setAttribute("position", new T.BufferAttribute(pos, 3)); geo.setAttribute("color", new T.BufferAttribute(col, 3)); geo.setAttribute("uv", new T.BufferAttribute(uv, 2));
    geo.setIndex(ix); geo.computeVertexNormals();
    return geo;
  }

  const withColor = (g) => { g.setAttribute("color", new THREE.BufferAttribute(new Float32Array(g.attributes.position.count * 3).fill(1), 3)); return g; };

  function g3ArmGeo(rTop, rBot) {
    const g = new THREE.CylinderGeometry(rTop, rBot, 1, 28, 10, true).rotateX(Math.PI / 2), p = g.attributes.position;
    for (let i = 0; i < p.count; i++) { const t = p.getZ(i) + 0.5, f = 1 + 0.10 * Math.sin(Math.PI * Math.min(1, t * 1.15)); p.setX(i, p.getX(i) * f); p.setY(i, p.getY(i) * f); }
    g.computeVertexNormals(); return withColor(g);
  }

  function g3Hand(side) {
    const T = THREE, sx = side === "R" ? 1 : -1, g = new T.Group();
    g.rotation.order = "YXZ"; G3.scene.add(g);
    const palm = new T.Mesh(g3PalmGeo(sx), G3.skin); palm.castShadow = true; palm.frustumCulled = false; g.add(palm);
    // (no separate wrist piece: the forearm itself starts inside the heel of the hand and widens)

    const fing = FING.map((f) => {
      const total = f.len * K2 * 1.10, fr = f.thumb ? [0.42, 0.32, 0.26] : f.seg, L = fr.map((q) => q * total), r0 = f.wBase * K2 / 2 * 1.22;
      const root = new T.Group(); root.position.set(f.mcp[0] * K2 * sx, f.thumb ? 0.0 : 0.5, (f.mcp[1] - 2.1) * K2); g.add(root);
      const nv = (NSG + 1) * NAG, geo = new T.BufferGeometry(), uv = new Float32Array(nv * 2), ix = [];
      for (let i = 0; i <= NSG; i++) for (let j = 0; j < NAG; j++) { uv[(i * NAG + j) * 2] = j / NAG * 1.5; uv[(i * NAG + j) * 2 + 1] = i / NSG * 4; }
      for (let i = 0; i < NSG; i++) for (let j = 0; j < NAG; j++) {
        const a = i * NAG + j, b = i * NAG + (j + 1) % NAG, c = (i + 1) * NAG + j, d = (i + 1) * NAG + (j + 1) % NAG;
        ix.push(a, c, b, b, c, d);
      }
      geo.setAttribute("position", new T.BufferAttribute(new Float32Array(nv * 3), 3));
      geo.setAttribute("color", new T.BufferAttribute(new Float32Array(nv * 3).fill(1), 3));
      geo.setAttribute("uv", new T.BufferAttribute(uv, 2)); geo.setIndex(ix);
      const tube = new T.Mesh(geo, G3.skin); tube.castShadow = true; tube.frustumCulled = false; root.add(tube);
      const nail = new T.Mesh(G3.sph, G3.nail); nail.frustumCulled = false; root.add(nail);
      const blob = new T.Mesh(new T.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), new T.MeshBasicMaterial({ map: G3.blobTex, transparent: true, depthWrite: false, opacity: 0.3 }));
      blob.frustumCulled = false; G3.scene.add(blob);
      return { root, tube, nail, blob, L, f, r0, a1: 0, be: 0, baseY: f.thumb ? 0.0 : 0.5 };
    });

    const arm = new T.Mesh(g3ArmGeo(3.4, 2.25), G3.skin); arm.castShadow = true; G3.scene.add(arm);
    const sleeve = new T.Mesh(new T.CylinderGeometry(3.7, 3.24, 1, 28).rotateX(Math.PI / 2), G3.sleeve); sleeve.castShadow = true; G3.scene.add(sleeve);
    const cuff = new T.Mesh(new T.CylinderGeometry(3.9, 3.5, 0.8, 28).rotateX(Math.PI / 2), G3.sleeve); cuff.castShadow = true; G3.scene.add(cuff);
    const palmSh = new T.Mesh(new T.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), new T.MeshBasicMaterial({ map: G3.blobTex, transparent: true, depthWrite: false, opacity: 0.1 }));
    palmSh.frustumCulled = false; G3.scene.add(palmSh);
    return { g, fing, arm, sleeve, cuff, palmSh };
  }

  // rebuild one finger as a single smooth tube along its (bent) spine
  function g3Tube(F, press, glove) {
    const T = THREE, [l1, l2, l3] = F.L, th = [F.a1, F.a1 + F.be, F.a1 + 1.55 * F.be], r0 = F.r0, Lt = l1 + l2 + l3, J1 = l1, J2 = l1 + l2;
    const P = [new T.Vector3(0, 0, 0)];
    [l1, l2, l3].forEach((l, i) => { const q = P[i]; P.push(new T.Vector3(0, q.y - l * Math.sin(th[i]), q.z - l * Math.cos(th[i]))); });
    const back = new T.Vector3(0, Math.sin(th[0]) * 0.8, Math.cos(th[0]) * 0.8);
    const curve = new T.CatmullRomCurve3([back, P[0], P[1], P[2], P[3]], false, "centripetal");
    const pts = curve.getSpacedPoints(NSG), pos = F.tube.geometry.attributes.position, col = F.tube.geometry.attributes.color;
    const rt = r0 * 0.78;
    for (let i = 0; i <= NSG; i++) {
      const a = pts[Math.max(0, i - 1)], b = pts[Math.min(NSG, i + 1)], ty = b.y - a.y, tz = b.z - a.z, tl = Math.hypot(ty, tz) || 1;
      const ny = -tz / tl, nz = ty / tl;
      const sR = i / NSG * (Lt + 0.8) - 0.8;
      let r = sR <= 0 ? r0 : sR <= J1 ? r0 + (r0 * 0.92 - r0) * sR / J1 : sR <= J2 ? r0 * 0.92 + (r0 * 0.84 - r0 * 0.92) * (sR - J1) / l2 : r0 * 0.84 + (r0 * 0.77 - r0 * 0.84) * (sR - J2) / l3;
      const g2 = (x, c, w) => Math.exp(-(((x - c) / w) ** 2));
      // bony joint heads + skin folds on the back, flatter folded pad underneath
      const dors = 1 + 0.055 * g2(sR, J1 - 0.12, 0.32) + 0.05 * g2(sR, J2 - 0.1, 0.28) - 0.055 * (g2(sR, J1 + 0.24, 0.08) + g2(sR, J2 + 0.22, 0.07));
      const vent = 1.03 - 0.06 * (g2(sR, J1, 0.1) + g2(sR, J2, 0.09)) + 0.03 * g2(sR, J1 / 2, 0.8) + 0.03 * g2(sR, (J1 + J2) / 2, 0.5);
      const sd = sR - (Lt - rt); if (sd > 0) r *= Math.pow(Math.max(0, 1 - Math.pow(sd / rt, 2.4)), 1 / 2.4);   // blunt, pad-like tip
      const w = sstep(Lt - 1.7, Lt - 0.2, sR), wF = 1 + 0.12 * press * w, hF = 0.9 * (1 - 0.2 * press * w);
      // colour: knuckle blush, joint creases, warm fingertip that blanches under pressure
      let cr = 1, cg = 1, cb = 1;
      const kb = Math.exp(-(((sR + 0.1) / 0.8) ** 2)); cg -= 0.05 * kb; cb -= 0.06 * kb;
      for (const J of [J1, J2]) {
        const c1 = Math.exp(-(((sR - J) / 0.13) ** 2)), c2 = Math.exp(-(((sR - J - 0.3) / 0.1) ** 2)) + Math.exp(-(((sR - J + 0.3) / 0.1) ** 2));
        const q = 0.13 * c1 + 0.05 * c2; cr -= q; cg -= q * 1.1; cb -= q * 1.1;
      }
      const tipW = sstep(Lt - 1.7, Lt - 0.3, sR) * (1 - 0.85 * press); cg -= 0.11 * tipW; cb -= 0.13 * tipW;
      for (let j = 0; j < NAG; j++) {
        const ph = j / NAG * Math.PI * 2, cs = Math.cos(ph), sn = Math.sin(ph), v = (i * NAG + j) * 3;
        const hh = sn < 0 ? hF * 0.92 : hF, rr = r * (sn >= 0 ? dors : vent);
        pos.array[v] = cs * rr * wF; pos.array[v + 1] = pts[i].y + ny * sn * rr * hh; pos.array[v + 2] = pts[i].z + nz * sn * rr * hh;
        const bed = sn > 0.25 ? 0.05 * g2(sR, Lt - 1.2, 0.7) * (sn - 0.25) / 0.75 : 0;   // pinker nail bed
        col.array[v] = cr; col.array[v + 1] = cg - bed; col.array[v + 2] = cb - bed * 0.8;
      }
    }
    pos.needsUpdate = true; col.needsUpdate = true; F.tube.geometry.computeVertexNormals();
    // nail: sits on top of the last phalanx, follows the bend
    const ni = clamp(Math.round((Lt - 0.95 + 0.8) / (Lt + 0.8) * NSG), 1, NSG - 1), a = pts[ni - 1], b = pts[ni + 1];
    const ty = b.y - a.y, tz = b.z - a.z, tl = Math.hypot(ty, tz) || 1, ny = -tz / tl, nz = ty / tl;
    F.nail.visible = !glove;
    F.nail.position.set(0, pts[ni].y + ny * rt * 0.9, pts[ni].z + nz * rt * 0.86);
    F.nail.quaternion.setFromRotationMatrix(new T.Matrix4().makeBasis(new T.Vector3(1, 0, 0), new T.Vector3(0, ny, nz), new T.Vector3(0, -ty / tl, -tz / tl)));
    F.nail.scale.set(rt * 0.86, rt * 0.15, l3 * 0.40);
  }

  // ---- Hand lighting: user-adjustable, saved in localStorage (bp_handslight), read every frame -------------------------------
  // key = main (warm) light that casts the shadows, fill = cooler soft light from the other side, rim = back light that outlines
  // fingers, ambient = sky/room light, warmth 0..1 = colour temperature (cool white -> tungsten), shadow = darkness of the
  // contact shadow on the keys, exposure = overall brightness of the hands.
  const LIGHT_KEY = "bp_handslight";
  const LIGHT_DEF = { exposure: 1, key: 1, fill: 1, rim: 1, ambient: 1, warmth: 0.35, shadow: 1 };
  const HL = window.HANDS_LIGHT = Object.assign({}, LIGHT_DEF);
  try { const sv = JSON.parse(localStorage.getItem(LIGHT_KEY) || "{}"); for (const k in LIGHT_DEF) if (Number.isFinite(sv[k])) HL[k] = sv[k]; } catch (e) { /* ignore */ }
  window.HANDS_STRICT = true;     // keys go down only under a fingertip that really presses them (no UI option; HANDS_STRICT = false in the console = keys follow the MIDI)
  window.resetHandsLight = () => { Object.assign(HL, LIGHT_DEF); try { localStorage.setItem(LIGHT_KEY, JSON.stringify(HL)); } catch (e) { /* ignore */ } syncLightUI(); };
  function applyLight() {
    if (!G3) return;
    const w = clamp(HL.warmth, 0, 1), mixc = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
    const COOL = [0.82, 0.90, 1.0], WARM = [1.0, 0.76, 0.54], NEUT = [1, 1, 1];
    const kc = mixc(COOL, WARM, w), fc = mixc(WARM, COOL, w), rc = mixc(NEUT, COOL, 0.35);
    G3.sun.color.setRGB(kc[0], kc[1], kc[2]);  G3.sun.intensity = 2.4 * clamp(HL.key, 0, 3);
    G3.fill.color.setRGB(fc[0], fc[1], fc[2]); G3.fill.intensity = 1.3 * clamp(HL.fill, 0, 3);
    G3.rim.color.setRGB(rc[0], rc[1], rc[2]);  G3.rim.intensity = 0.8 * clamp(HL.rim, 0, 3);
    G3.hemi.intensity = 2.6 * clamp(HL.ambient, 0, 3); G3.amb.intensity = 0.55 * clamp(HL.ambient, 0, 3);
    G3.ground.material.opacity = clamp(0.22 * HL.shadow, 0, 0.7);
  }
  const LIGHT_UI = [["exposure", "Hands exposure", 0.5, 1.5, 0.01], ["key", "Key light", 0, 2, 0.01], ["fill", "Fill light", 0, 2, 0.01],
    ["rim", "Rim light", 0, 2, 0.01], ["ambient", "Ambient light", 0, 2, 0.01], ["warmth", "Light warmth", 0, 1, 0.01], ["shadow", "Shadow strength", 0, 2, 0.01]];
  const lightInputs = {};
  function syncLightUI() { for (const k in lightInputs) lightInputs[k].value = HL[k]; }
  function buildLightUI() {
    const hd = document.getElementById("handsDim");
    if (!hd || document.getElementById("handsLightBox")) return;
    const det = document.createElement("details"); det.id = "handsLightBox"; det.style.cssText = "margin:8px 0;";
    const sum = document.createElement("summary"); sum.textContent = "Hand lighting"; sum.style.cssText = "cursor:pointer;font-weight:600;margin-bottom:6px;"; det.appendChild(sum);
    const box = document.createElement("div"); box.style.cssText = "display:grid;gap:6px;margin-top:6px;"; det.appendChild(box);
    for (const [k, label, mn, mx, st] of LIGHT_UI) {
      const row = document.createElement("label"); row.style.cssText = "display:flex;align-items:center;gap:8px;justify-content:space-between;";
      const t = document.createElement("span"); t.textContent = label + ":";
      const inp = document.createElement("input"); inp.type = "range"; inp.min = mn; inp.max = mx; inp.step = st; inp.value = HL[k]; inp.style.flex = "1";
      inp.oninput = () => { const v = parseFloat(inp.value); if (Number.isFinite(v)) { HL[k] = v; try { localStorage.setItem(LIGHT_KEY, JSON.stringify(HL)); } catch (e) { /* ignore */ } } };
      lightInputs[k] = inp; row.appendChild(t); row.appendChild(inp); box.appendChild(row);
    }
    const rb = document.createElement("button"); rb.type = "button"; rb.textContent = "Reset hand light"; rb.onclick = window.resetHandsLight; box.appendChild(rb);
    const anchor = hd.closest("label") || hd.parentNode; anchor.parentNode.insertBefore(det, anchor.nextSibling);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", buildLightUI); else buildLightUI();

  function g3Init() {
    const T = THREE, r = new T.WebGLRenderer({ alpha: true, antialias: true, premultipliedAlpha: true });
    r.setPixelRatio(1); r.setClearColor(0x000000, 0);
    r.shadowMap.enabled = true; r.shadowMap.type = T.PCFSoftShadowMap;
    const scene = new T.Scene();
    const hemi = new T.HemisphereLight(0xfff3ea, 0x9a8a82, 2.6); scene.add(hemi);
    const amb = new T.AmbientLight(0xffe9dc, 0.55); scene.add(amb);
    const rim = new T.DirectionalLight(0xfff0e6, 0.8); scene.add(rim, rim.target);
    const sun = new T.DirectionalLight(0xffffff, 2.4); sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048); sun.shadow.bias = -0.0006; sun.shadow.radius = 4; scene.add(sun, sun.target);
    const ground = new T.Mesh(new T.PlaneGeometry(1, 1), new T.ShadowMaterial({ opacity: 0.22 }));
    ground.rotation.x = -Math.PI / 2; ground.receiveShadow = true; scene.add(ground);
    const nc = document.createElement("canvas"); nc.width = nc.height = 128;
    const nx = nc.getContext("2d"), nd = nx.createImageData(128, 128);
    for (let i = 0; i < 128 * 128; i++) { const v = 128 + ((Math.random() - 0.5) * 120 | 0); nd.data[i * 4] = nd.data[i * 4 + 1] = nd.data[i * 4 + 2] = v; nd.data[i * 4 + 3] = 255; }
    nx.putImageData(nd, 0, 0);
    const bump = new T.CanvasTexture(nc); bump.wrapS = bump.wrapT = T.RepeatWrapping;
    const fill = new T.DirectionalLight(0xffe2d2, 1.3); scene.add(fill, fill.target);
    // soft studio environment (no HDRI file needed): skin and nails get believable reflections instead of looking flat
    let env = null;
    try {
      const pm = new T.PMREMGenerator(r), es = new T.Scene();
      const dome = new T.Mesh(new T.SphereGeometry(40, 32, 20), new T.MeshBasicMaterial({ color: 0x6b625c, side: T.BackSide, toneMapped: false }));
      es.add(dome);
      const lamps = [[50, 14, 0, 30, 20, 3.2, 3.0, 2.8], [18, 30, -34, 6, 10, 1.8, 1.5, 1.2], [18, 30, 34, 6, 10, 1.0, 1.2, 1.5]];
      const dis = [dome.geometry, dome.material];
      for (const b of lamps) {
        const gg = new T.PlaneGeometry(b[0], b[1]), mm = new T.MeshBasicMaterial({ color: new T.Color(b[5], b[6], b[7]), side: T.DoubleSide, toneMapped: false });
        const m = new T.Mesh(gg, mm); m.position.set(b[2], b[3], b[4]); m.lookAt(0, 0, 0); es.add(m); dis.push(gg, mm);
      }
      env = pm.fromScene(es, 0.04).texture; pm.dispose(); dis.forEach((o) => o.dispose());
      scene.environment = env;
    } catch (e) { env = null; scene.environment = null; }
    // skin micro-detail: fine pores + larger creases (bump) and a roughness map (shinier on knuckles/tips, rougher in between)
    const detail = (sz, fn) => {
      const c = document.createElement("canvas"); c.width = c.height = sz;
      const x = c.getContext("2d"), d = x.createImageData(sz, sz);
      for (let j = 0; j < sz; j++) for (let i = 0; i < sz; i++) { const v = clamp(fn(i / sz, j / sz), 0, 255) | 0, k = (j * sz + i) * 4; d.data[k] = d.data[k + 1] = d.data[k + 2] = v; d.data[k + 3] = 255; }
      x.putImageData(d, 0, 0);
      const t = new T.CanvasTexture(c); t.wrapS = t.wrapT = T.RepeatWrapping; return t;
    };
    const pore = detail(256, (u, v) => {
      const a = Math.sin(u * 6.2832 * 23 + Math.sin(v * 6.2832 * 7) * 1.6) * Math.sin(v * 6.2832 * 29 + Math.sin(u * 6.2832 * 5) * 1.4);
      return 128 + 60 * a + (Math.random() - 0.5) * 70;
    });
    const rough = detail(128, (u, v) => 150 + 70 * Math.sin(u * 6.2832 * 6 + 1.3) * Math.sin(v * 6.2832 * 6) + (Math.random() - 0.5) * 50);
    G3 = {
      hemi, amb, fill, rim, r, scene, sun, ground, cam: new T.PerspectiveCamera(20, 1, 10, 100000), w: 0, h: 0, dist: 1,
      sph: new T.SphereGeometry(1, 24, 16),
      env, pore, rough,
      skin: new T.MeshPhysicalMaterial({ envMapIntensity: 0.45, color: 0xefc3a0, roughness: 0.56, metalness: 0, vertexColors: true, bumpMap: bump, bumpScale: 0.5, sheen: 1, sheenColor: new T.Color(0xffb3a0), sheenRoughness: 0.45 }),
      nail: new T.MeshPhysicalMaterial({ envMapIntensity: 0.9, color: 0xf0c8c0, roughness: 0.32, clearcoat: 0.35, clearcoatRoughness: 0.25 }),
      sleeve: new T.MeshStandardMaterial({ envMapIntensity: 0.15, color: 0x1e2026, roughness: 0.85 }),
    };
    const cs = document.createElement("canvas"); cs.width = cs.height = 128;
    {                                                                         // ONE very soft shadow texture (smooth, gaussian-like falloff, no hard centre): used for every fingertip and for the palm
      const cc = cs.getContext("2d"), cg = cc.createRadialGradient(64, 64, 0, 64, 64, 64);
      cg.addColorStop(0, "rgba(0,0,0,0.90)"); cg.addColorStop(0.2, "rgba(0,0,0,0.72)"); cg.addColorStop(0.4, "rgba(0,0,0,0.42)");
      cg.addColorStop(0.6, "rgba(0,0,0,0.17)"); cg.addColorStop(0.8, "rgba(0,0,0,0.04)"); cg.addColorStop(1, "rgba(0,0,0,0)");
      cc.fillStyle = cg; cc.fillRect(0, 0, 128, 128);
      G3.blobTex = new T.CanvasTexture(cs);
    }
    G3.hands = null; // built lazily: only needed when hand.glb is unavailable (see render3d)
  }

  // two-bone IK (+ coupled distal joint) in the finger's own vertical plane
  function g3Solve(F, Tl, st) {
    const M = F.root.position, [l1, l2, l3] = F.L;
    const dx = Tl.x - M.x, dz = Tl.z - M.z, lim = (F.f.thumb ? 1.3 : 0.95) * (st || 1);
    const yaw = clamp(Math.atan2(-dx, -dz), -lim, lim); F.root.rotation.y = yaw;
    const f = Math.max(0.4, -dx * Math.sin(yaw) - dz * Math.cos(yaw)), h = M.y - Tl.y;
    // exact reach: the distal joint follows the middle one (DIP = 0.55 * PIP), so the
    // PIP->tip chain is solved as one effective link whose length/bend depend on PIP
    const D0 = Math.hypot(f, h), phi0 = Math.atan2(h, f);
    let a1 = 0, be = 0.5;
    for (let it = 0; it < 8; it++) {
      const d = 0.55 * be, l2e = Math.hypot(l2 + l3 * Math.cos(d), l3 * Math.sin(d)), ph = Math.atan2(l3 * Math.sin(d), l2 + l3 * Math.cos(d));
      const D = clamp(D0, Math.abs(l1 - l2e) + 0.02, l1 + l2e - 0.001);
      const al = Math.acos(clamp((l1 * l1 + D * D - l2e * l2e) / (2 * l1 * D), -1, 1));
      const bEff = Math.PI - Math.acos(clamp((l1 * l1 + l2e * l2e - D * D) / (2 * l1 * l2e), -1, 1));
      be = clamp(bEff - ph, 0, 1.9); a1 = phi0 - al;       // PIP: 0 .. ~110 deg (DIP follows at 0.55 -> <= 60 deg)
    }
    F.a1 = a1; F.be = be;
  }


  // ----------------------------------------------------------
  // hand.glb - rigged + textured LEFT hand (mirrored for the right hand).
  //
  // The file holds ONE skinned mesh with 16 joint indices (0 = palm + forearm,
  // then three phalanges per finger: thumb 1-3, index 4-6, middle 7-9,
  // ring 10-12, pinky 13-15) but NO skeleton nodes - the joint positions are
  // stored in mesh.extras.rig.bones - so the skeleton is rebuilt here.
  // Model space: +y = fingers, +z = back of the hand, +x = thumb side.
  // Each frame the same fingertip targets the 2D/procedural hands use are
  // solved with a small IK (sideways spread at the knuckle + planar bend of
  // the three phalanges) and written into the bones.
  // ----------------------------------------------------------
  const GLB_URL = "hand.glb";
  const GLB_FINGER_U = 4.0;                    // middle-finger length in key widths (hand size)
  const GLB_MID_LEN = 0.3834378;               // that finger's length in glb units
  const GLB_PER_U = GLB_MID_LEN / GLB_FINGER_U; // glb units per key width
  const GLB_CUT_Y = -0.74;                     // the mesh forearm is trimmed here (its far end has texture seams)...
  const GLB_ARM_END = [-0.0937, GLB_CUT_Y, 0.0489]; // ...and a plain cylinder continues from this point (glb space)
  const GLB_ARM_RX = 0.1222, GLB_ARM_RZ = 0.113;    // forearm half-width / half-thickness there
  const GLB_ARM_DIR = [-0.2115, -0.9577, 0.1736];   // direction the mesh forearm is heading (glb space)
  const GLB_ARM_TEXEL = [156, 108, 76];        // average colour of the baked forearm texture (sRGB)
  const GLB_CUFF = [-0.036, -0.50, 0.002];     // where a sleeve cuff starts
  let GLB = null, glbState = 0;                // 0 = not requested, 1 = loading, 2 = ready, -1 = failed

  function glbParse(buf) {
    const dv = new DataView(buf);
    if (dv.getUint32(0, true) !== 0x46546c67) throw new Error("not a GLB file");
    let off = 12, json = null, bin = 0;
    while (off + 8 <= buf.byteLength) {
      const len = dv.getUint32(off, true), type = dv.getUint32(off + 4, true), s = off + 8;
      if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, s, len)));
      else if (type === 0x004e4942) bin = s;
      off = s + len;
    }
    if (!json || !json.meshes || !json.meshes[0]) throw new Error("GLB has no mesh");
    const mesh = json.meshes[0], prim = mesh.primitives[0];
    const rig = mesh.extras && mesh.extras.rig;
    if (!rig || !rig.bones || rig.bones.length !== 5) throw new Error("GLB has no finger rig data");
    const read = (i) => {
      const a = json.accessors[i], bv = json.bufferViews[a.bufferView];
      const n = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[a.type];
      const C = { 5126: Float32Array, 5121: Uint8Array, 5123: Uint16Array, 5125: Uint32Array }[a.componentType];
      const st = bin + (bv.byteOffset || 0) + (a.byteOffset || 0);
      return new C(buf.slice(st, st + a.count * n * C.BYTES_PER_ELEMENT)); // slice => aligned copy
    };
    const at = prim.attributes;
    let blob = null;
    const im = json.images && json.images[0];
    if (im && im.bufferView !== undefined) {
      const bv = json.bufferViews[im.bufferView], st = bin + (bv.byteOffset || 0);
      blob = new Blob([buf.slice(st, st + bv.byteLength)], { type: im.mimeType || "image/jpeg" });
    }
    return {
      pos: read(at.POSITION), nor: read(at.NORMAL), uv: read(at.TEXCOORD_0),
      joints: Uint16Array.from(read(at.JOINTS_0)), weights: read(at.WEIGHTS_0),
      index: read(prim.indices), rig, blob,
    };
  }

  function glbRequest() {
    if (glbState !== 0) return;
    glbState = 1;
    fetch(GLB_URL)
      .then((r) => { if (!r.ok) throw new Error("HTTP " + r.status); return r.arrayBuffer(); })
      .then((buf) => { GLB = glbParse(buf); glbState = 2; })
      .catch((e) => { glbState = -1; if (typeof console !== "undefined") console.warn("hand.glb unavailable, using the built-in 3D hands:", e); });
  }

  const srgbLin = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));

  function glbHand(side) {
    const T = THREE, g = new T.Group(), inner = new T.Group();
    g.rotation.order = "YXZ"; G3.scene.add(g); g.add(inner);
    // glb space (fingers +y, back of hand +z, thumb +x)  ->  world (fingers -z, back of hand +y, thumb +x)
    inner.quaternion.setFromRotationMatrix(new T.Matrix4().makeBasis(new T.Vector3(1, 0, 0), new T.Vector3(0, 0, -1), new T.Vector3(0, 1, 0)));
    inner.scale.x = side === "R" ? -1 : 1; // the file is a left hand

    const root = new T.Bone(), bones = [root], Z = new T.Vector3(0, 0, 1);
    const fing = GLB.rig.bones.map((b) => {
      const J = [b.J0, b.J1, b.J2, b.tip].map((p) => new T.Vector3(p[0], p[1], p[2]));
      const A = new T.Bone(), M = new T.Bone(), D = new T.Bone();
      A.position.copy(J[0]); M.position.subVectors(J[1], J[0]); D.position.subVectors(J[2], J[1]);
      root.add(A); A.add(M); M.add(D); bones.push(A, M, D);
      const hang = Math.atan2(b.d[1], b.d[0]), hx = Math.cos(hang), hy = Math.sin(hang);
      // phalanges as 2D vectors in the finger's own bending plane (f = along the heading, z = height)
      const seg = [0, 1, 2].map((k) => { const v = J[k + 1].clone().sub(J[k]); return [v.x * hx + v.y * hy, v.z]; });
      return {
        A, M, D, J0: J[0], hang, seg, thumb: !!b.thumb,
        axis: Z.clone().cross(new T.Vector3(hx, hy, 0)).normalize(), // positive angle = curl towards the palm
        yawMin: b.thumb ? -1.0 : -0.4, yawMax: b.thumb ? 1.1 : 0.4,
        bMax: b.thumb ? 1.35 : 1.9,
      };
    });

    const mesh = new T.SkinnedMesh(G3.gGeo, G3.gSkin);
    mesh.frustumCulled = false; mesh.castShadow = true;
    mesh.add(root); inner.add(mesh);
    // the group's origin = centre of the palm (2.1 key widths below the middle knuckle, like the procedural hand)
    const mc = GLB.rig.bones[2].J0;
    const anch = new T.Vector3(mc[0], mc[1] - 2.1 * GLB_PER_U, 0);
    mesh.position.copy(anch).multiplyScalar(-1);
    g.updateMatrixWorld(true);
    mesh.bind(new T.Skeleton(bones));

    const blobs = fing.map(() => {
      const b = new T.Mesh(new T.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), new T.MeshBasicMaterial({ map: G3.blobTex, transparent: true, depthWrite: false, opacity: 0.3 }));
      b.frustumCulled = false; G3.scene.add(b); return b;
    });
    const palm = new T.Mesh(new T.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), new T.MeshBasicMaterial({ map: G3.blobTex, transparent: true, depthWrite: false, opacity: 0.1 }));
    palm.frustumCulled = false; G3.scene.add(palm);
    const cyl = (rTop, rBot, mat) => { const m = new T.Mesh(new T.CylinderGeometry(rTop, rBot, 1, 28).rotateX(Math.PI / 2), mat); m.castShadow = true; m.frustumCulled = false; G3.scene.add(m); return m; };
    return {
      g, inner, mesh, fing, blobs, palm,
      arm: cyl(1.22, 1.0, G3.gArm),              // forearm continuing past the mesh's cut end
      sleeve: cyl(1.2, 1.02, G3.sleeve), cuff: cyl(1.1, 1.0, G3.sleeve),
    };
  }

  function glbInit() {
    const T = THREE;
    const geo = new T.BufferGeometry();
    geo.setAttribute("position", new T.BufferAttribute(GLB.pos, 3));
    geo.setAttribute("normal", new T.BufferAttribute(GLB.nor, 3));
    geo.setAttribute("uv", new T.BufferAttribute(GLB.uv, 2));
    geo.setAttribute("skinIndex", new T.BufferAttribute(GLB.joints, 4));
    geo.setAttribute("skinWeight", new T.BufferAttribute(GLB.weights, 4));
    const keep = [], ix = GLB.index, py = GLB.pos;
    for (let i = 0; i + 2 < ix.length; i += 3) {
      if (py[ix[i] * 3 + 1] < GLB_CUT_Y && py[ix[i + 1] * 3 + 1] < GLB_CUT_Y && py[ix[i + 2] * 3 + 1] < GLB_CUT_Y) continue;
      keep.push(ix[i], ix[i + 1], ix[i + 2]);
    }
    geo.setIndex(new T.BufferAttribute(Uint16Array.from(keep), 1));
    geo.computeBoundingSphere();
    G3.gGeo = geo;
    const mk = (o) => new T.MeshPhysicalMaterial(Object.assign({ roughness: 0.55, metalness: 0, sheen: 0.8, sheenColor: new T.Color(0xff9c88), sheenRoughness: 0.4 }, o));
    G3.gSkin = mk({});                   // textured skin (map arrives once the JPEG is decoded)
    { const bt = G3.skin.bumpMap.clone(); bt.repeat.set(10, 10); bt.needsUpdate = true; G3.gSkin.bumpMap = bt; G3.gSkin.bumpScale = 0.22; }
    G3.gGlove = mk({ roughness: 0.7 });  // plain white glove
    G3.gArm = new T.MeshStandardMaterial({ roughness: 0.6, metalness: 0 });
    // realism pass: reflections from the studio env, procedural pore/roughness maps, cheap subsurface scattering
    G3.gSkin.envMapIntensity = 0.45; G3.gGlove.envMapIntensity = 0.3; G3.gArm.envMapIntensity = 0.2;
    if (G3.pore) { const pt = G3.pore.clone(); pt.repeat.set(14, 14); pt.needsUpdate = true; G3.gSkin.bumpMap = pt; G3.gSkin.bumpScale = 0.3; }
    if (G3.rough) { const rt = G3.rough.clone(); rt.repeat.set(3, 3); rt.needsUpdate = true; G3.gSkin.roughnessMap = rt; G3.gSkin.roughness = 0.8; }
    // SSS approximation: light bleeding through thin edges (finger sides, fingertips) in a warm red, strongest at grazing angles,
    // plus a soft wrap so shadow terminators on the skin do not go dead grey. (Real transmission would need an extra render pass.)
    G3.gSkin.onBeforeCompile = (sh) => {
      sh.fragmentShader = sh.fragmentShader.replace("#include <opaque_fragment>",
        `float sssF = pow(1.0 - saturate(dot(normalize(vViewPosition), normalize(normal))), 2.2);
         outgoingLight += diffuseColor.rgb * vec3(0.9, 0.22, 0.12) * sssF * 0.30;
         outgoingLight += diffuseColor.rgb * vec3(0.5, 0.12, 0.06) * 0.05;
         #include <opaque_fragment>`);
    };
    G3.gSkin.customProgramCacheKey = () => "bp-sss-1";
    G3.gTintKey = "";
    if (GLB.blob && typeof createImageBitmap === "function") {
      // ImageBitmap straight from the Blob: no blob: URL that could be revoked / vanish before the image is read
      createImageBitmap(GLB.blob, { imageOrientation: "none", premultiplyAlpha: "none" }).then((bmp) => {
        const tex = new T.Texture(bmp);
        tex.flipY = false; tex.colorSpace = T.SRGBColorSpace; tex.anisotropy = Math.min(8, G3.r.capabilities.getMaxAnisotropy()); tex.needsUpdate = true;
        G3.gSkin.map = tex; G3.gSkin.needsUpdate = true; G3.gTintKey = "";
      }).catch((e) => { if (typeof console !== "undefined") console.warn("hand texture failed to decode:", e); });
    }
    G3.gHands = { R: glbHand("R"), L: glbHand("L") };
  }

  // true once hand.glb is parsed and its meshes exist
  function glbPrepare() {
    glbRequest();
    if (glbState !== 2) return false;
    if (!G3.gHands) {
      try { glbInit(); } catch (e) { glbState = -1; if (typeof console !== "undefined") console.warn("hand.glb could not be set up, using the built-in 3D hands:", e); return false; }
    }
    return true;
  }

  let _qa = null, _zAxis = null; // scratch objects, created on first use (THREE may load late)

  // aim one finger's tip joint at T (glb space): spread at the knuckle, then bend the three phalanges
  // in one plane (distal joint follows the middle one at 55%); positive angle = curl to the palm
  // sideways spread of one finger at the knuckle toward T, limited by the (capped) hand stretch
  function glbYaw(F, T, st) {
    const s = Math.min(st || 1, GEO.ST_MAX), yaw = Math.atan2(T.y - F.J0.y, T.x - F.J0.x) - F.hang;
    return clamp(Math.atan2(Math.sin(yaw), Math.cos(yaw)), F.yawMin * s, F.yawMax * s);
  }
  // neighbouring fingers (index..pinky) may not fan apart by more than GEO.YAW_REL: pull both back toward each other
  function relaxYaw(YW, fing, st) {
    const s = Math.min(st || 1, GEO.ST_MAX);
    for (let pass = 0; pass < 3; pass++) for (let i = 1; i < 4; i++) {
      const d = YW[i + 1] - YW[i];
      if (Math.abs(d) > GEO.YAW_REL) { const e = (Math.abs(d) - GEO.YAW_REL) * 0.5 * Math.sign(d); YW[i] += e; YW[i + 1] -= e; }
    }
    for (let i = 1; i < 5; i++) YW[i] = clamp(YW[i], fing[i].yawMin * s, fing[i].yawMax * s);
  }
  // Fingers that would CROSS each other (the "X" look): every finger aims its own tip at its own key, so when the targets of
  // two neighbours are closer than the knuckles allow (or in swapped order) their meshes cut through each other. Keep the tips
  // in the same left-right order as the knuckles with at least half the knuckle spacing between them, by splaying both yaws.
  // The thumb (index 0) is left out: it legitimately passes under the other fingers.
  function antiCross(YW, VL, fing, st) {
    const s = Math.min(st || 1, GEO.ST_MAX);
    const lim = (i) => clamp(YW[i], fing[i].yawMin * s, fing[i].yawMax * s);
    for (let pass = 0; pass < 5; pass++) {
      let moved = false;
      for (let i = 1; i < 4; i++) {
        const A = fing[i], B = fing[i + 1];
        if (A._len === undefined) A._len = A.seg.reduce((a, p) => a + Math.hypot(p[0], p[1]), 0);
        if (B._len === undefined) B._len = B.seg.reduce((a, p) => a + Math.hypot(p[0], p[1]), 0);
        const sg = Math.sign(A.J0.x - B.J0.x) || 1;
        const la = Math.max(0.05, Math.min(Math.hypot(VL[i].x - A.J0.x, VL[i].y - A.J0.y), A._len));
        const lb = Math.max(0.05, Math.min(Math.hypot(VL[i + 1].x - B.J0.x, VL[i + 1].y - B.J0.y), B._len));
        const ta = A.hang + YW[i], tb = B.hang + YW[i + 1];
        const gap = sg * ((A.J0.x + la * Math.cos(ta)) - (B.J0.x + lb * Math.cos(tb)));
        const need = 0.5 * Math.abs(A.J0.x - B.J0.x);
        if (gap >= need) continue;
        const e = need - gap, ka = Math.sin(ta), kb = Math.sin(tb);
        YW[i] -= sg * e / (2 * la * (Math.abs(ka) < 0.3 ? 0.3 * (ka < 0 ? -1 : 1) : ka));
        YW[i + 1] += sg * e / (2 * lb * (Math.abs(kb) < 0.3 ? 0.3 * (kb < 0 ? -1 : 1) : kb));
        YW[i] = lim(i); YW[i + 1] = lim(i + 1);
        moved = true;
      }
      if (!moved) break;
    }
  }
  // Anatomical limits of a finger (the solver only knows geometry, so it needs them spelled out):
  const DIP_MAX = 1.40;      // the fingertip joint folds ~80 deg at most (measured: the old solver reached 97 deg -> "claw" fingers)
  const DIP_RATIO = 0.78;    // the tip joint follows ~2/3 of the middle joint's bend; 0.95 hooked the fingertips
  const JOINT_SPEED = 26;    // rad/s: a joint angle may not change faster than a real finger moves (removes solver snaps / jitter)
  const YAW_SPEED = 10;      // rad/s for the sideways spread at the knuckle
  function glbSolve(F, T, st, mb, dr, yawFixed, dt) {
    dr = Math.min(DIP_RATIO, dr || 0.55);
    const dipMax = F.thumb ? 1.2 : DIP_MAX, dip = (b) => Math.min(dr * b, dipMax);
    const vx = T.x - F.J0.x, vy = T.y - F.J0.y, vz = T.z - F.J0.z;
    const horiz = Math.hypot(vx, vy), va = Math.atan2(vy, vx);
    let yaw = yawFixed !== undefined ? yawFixed : glbYaw(F, T, st);
    const f = horiz * Math.cos(va - F.hang - yaw), D = Math.hypot(f, vz), s = F.seg;
    const reach = (be) => {
      const a2 = be + dip(be);
      const c1 = Math.cos(be), s1 = Math.sin(be), c2 = Math.cos(a2), s2 = Math.sin(a2);
      return [
        s[0][0] + s[1][0] * c1 + s[1][1] * s1 + s[2][0] * c2 + s[2][1] * s2,
        s[0][1] - s[1][0] * s1 + s[1][1] * c1 - s[2][0] * s2 + s[2][1] * c2,
      ];
    };
    let be = 0;
    const q0 = reach(0);
    if (D < Math.hypot(q0[0], q0[1])) {
      const qm = reach(F.bMax);
      if (Math.hypot(qm[0], qm[1]) >= D) be = F.bMax;
      else {
        let lo = 0, hi = F.bMax;
        for (let i = 0; i < 16; i++) {
          const m = (lo + hi) / 2, q = reach(m);
          if (Math.hypot(q[0], q[1]) > D) lo = m; else hi = m;
        }
        be = (lo + hi) / 2;
      }
    }
    if (mb && be < mb) be = mb;                       // hovering fingers keep a natural curl
    const Q = reach(be);
    let th1 = clamp(Math.atan2(Q[1], Q[0]) - Math.atan2(vz, f), F.thumb ? -0.45 : -0.35, 1.5);   // knuckle hyperextension: ~20 deg for a finger
    if (dt > 0 && dt < 0.12 && F._be !== undefined) {      // joints have a top speed: no teleporting between solver branches
      const sj = JOINT_SPEED * dt, sy = YAW_SPEED * dt;
      be = F._be + clamp(be - F._be, -sj, sj);
      th1 = F._th1 + clamp(th1 - F._th1, -sj, sj);
      yaw = F._yaw + clamp(yaw - F._yaw, -sy, sy);
    }
    F._be = be; F._th1 = th1; F._yaw = yaw;
    if (!_qa) { _qa = new THREE.Quaternion(); _zAxis = new THREE.Vector3(0, 0, 1); }
    F.A.quaternion.setFromAxisAngle(F.axis, th1).premultiply(_qa.setFromAxisAngle(_zAxis, yaw));
    F.M.quaternion.setFromAxisAngle(F.axis, be);
    F.D.quaternion.setFromAxisAngle(F.axis, dip(be));
  }

  function renderGlbHands(S, pal, cfg, SL) {
    const T = THREE, u = S.u, s = u / K2, kg = u / GLB_PER_U;
    // skin colour: the texture is baked, so tint it towards the chosen palette
    const key = cfg.skin + (G3.gSkin.map ? "m" : "p");
    if (key !== G3.gTintKey) {
      G3.gTintKey = key;
      const base = pal.glove ? [255, 255, 255] : pal.base;
      if (G3.gSkin.map) {
        const mean = (GLB.rig.meanRGB || [0.717, 0.459, 0.327]).map(srgbLin);
        G3.gSkin.color.setRGB(...base.map((c, i) => clamp(srgbLin(c / 255) / mean[i], 0.2, 2.4)));
      } else G3.gSkin.color.setStyle(css(base));
      if (G3.gSkin.map && !pal.glove) {
        const mean = (GLB.rig.meanRGB || [0.717, 0.459, 0.327]).map(srgbLin);
        G3.gArm.color.setRGB(...base.map((c, i) => clamp(srgbLin(c / 255) / mean[i], 0.2, 2.4) * srgbLin(GLB_ARM_TEXEL[i] / 255) * 0.85));
      } else G3.gArm.color.setStyle(css(base));
      G3.gGlove.color.setStyle(css(base));
    }
    const mat = pal.glove ? G3.gGlove : G3.gSkin;
    const A = new T.Vector3(), B = new T.Vector3(), V = new T.Vector3();
    for (const side of ["L", "R"]) {
      const h = HANDS[side], gh = G3.gHands[side], g = gh.g;
      const vis = h.ox !== null;
      g.visible = gh.arm.visible = vis; gh.sleeve.visible = gh.cuff.visible = vis && !!SL;
      for (const b of gh.blobs) b.visible = vis && cfg.shadow;
      gh.palm.visible = vis && cfg.shadow;
      if (!vis) { for (const Fh of gh.fing) Fh._be = undefined; continue; }     // a hand that re-appears starts from its target pose, not the stale one
      gh.mesh.material = mat;
      const LK = cfg.lift, pm = clamp(h.pm, 0, 1);
      let al = 0; for (const t of h.tips) al += clamp(t.lift, 0, 1) / 5;
      al = 0.45 * al + 0.55 * clamp(h.hh, 0, 1.8);                          // smoothed hover height
      const c = toWorld(h, u, [0, 2.1]);
      g.position.set(c[0], (2.7 + 1.3 * al * LK - 0.45 * pm) * s, c[1]);
      g.scale.setScalar(kg); g.rotation.y = -h.rot;
      g.rotation.x = (0.10 * al * Math.min(LK, 1.4) - 0.05 * pm + HUMAN.bkTilt * clamp(h.bkw, 0, 1) * Math.min(LK, 1.4));           // wrist tips up a little when the hand is raised
      g.rotation.z = -h.sx * HUMAN.roll * h.roll - h.sx * HUMAN.edgeRoll * h.er + moveLean(h, u, S.dt);    // roll toward the playing finger (pinky side dips for the pinky) + lean into a fast move
      {                                                                     // living hand: slow, non-repeating drift of position and angle (song-time based => identical on every seek / render)
        const lf = HUMAN.life || 0, tt = (S.Tf || 0) * 0.8, ph = side === "L" ? 1.9 : 0.4, restK = 1 - 0.6 * clamp(pm, 0, 1);   // calmer while a key is held down
        if (lf > 0) {
          g.position.x += s * 0.22 * lf * restK * wob(tt, ph);
          g.position.y += s * 0.10 * lf * restK * wob(tt * 1.3 + 2.0, ph + 1.0);
          g.position.z += s * 0.16 * lf * restK * wob(tt * 0.9 + 4.0, ph + 2.0);
          g.rotation.y += 0.020 * lf * restK * wob(tt * 0.7 + 1.0, ph + 0.5);
          g.rotation.z += 0.016 * lf * restK * wob(tt * 0.8 + 3.0, ph + 1.5);
          g.rotation.x += 0.010 * lf * restK * wob(tt * 1.1 + 5.0, ph + 2.5);
        }
      }
      g.updateMatrixWorld(true);
      palmShadow(gh.palm, c, h, u, s);

      const VL = [], YW = [];
      for (let i = 0; i < 5; i++) {
        const t = h.tips[i], F = gh.fing[i], lf = clamp(t.lift, 0, 1.2);
        const bk = fingerBlackLift(t, u, !!window.HANDS_VIEW3D, S.dt);
        V.set(t.x, (0.75 + 3.4 * lf * LK - 0.35 * t.press) * s + bk, t.y);
        gh.mesh.worldToLocal(V);
        VL.push(V.clone()); YW.push(glbYaw(F, V, h.st));
        setShadow(gh.blobs[i], t, u, s, bk);                                // soft elliptical contact shadow under the fingertip
      }
      relaxYaw(YW, gh.fing, h.st);                                          // no finger fans away from its neighbour more than a real hand can
      {                                                                     // during a long jump the fingers stay nearly parallel (no twisting while the hand flies)
        const tr = clamp(Math.abs(h.vx) / (14 * u), 0, 1), k = 1 - 0.75 * tr * tr * (3 - 2 * tr);
        if (k < 1) for (let i = 0; i < 5; i++) YW[i] *= k;
      }
      antiCross(YW, VL, gh.fing, h.st);                                     // and never cross like an X
      relaxYaw(YW, gh.fing, h.st);                                          // anti-cross may re-splay: the 2-3 / 3-4 / 4-5 limit (GEO.YAW_REL) always wins
      for (let i = 0; i < 5; i++) {
        const t = h.tips[i], lf = clamp(t.lift, 0, 1.2), rl = clamp(lf / 0.25, 0, 1) * (1 - clamp(t.press, 0, 1));   // rl: 1 = relaxed hover (already at a low hover), 0 = on the key
        glbSolve(gh.fing[i], VL[i], h.st, HUMAN.curve * HUMAN.restCurl[i] * rl, lerp(0.55, HUMAN.tipCurl, rl), YW[i], S.dt);
      }

      // forearm: the mesh ends in a cut; a cylinder continues it to the (lagging) far anchor so the arm still swings
      gh.mesh.localToWorld(A.set(GLB_ARM_END[0], GLB_ARM_END[1], GLB_ARM_END[2]));
      B.set(h.ax, A.y, h.oy + 14 * u);
      const len = A.distanceTo(B), rx = GLB_ARM_RX * kg, rz = GLB_ARM_RZ * kg, rr = rx;
      // continue in the direction the mesh forearm is already heading, leaning only partly towards the lagging anchor
      V.set(GLB_ARM_END[0] + GLB_ARM_DIR[0], GLB_ARM_END[1] + GLB_ARM_DIR[1], GLB_ARM_END[2] + GLB_ARM_DIR[2]);
      gh.mesh.localToWorld(V); V.sub(A).normalize().multiplyScalar(0.7);
      V.addScaledVector(B.sub(A).normalize(), 0.3).normalize();
      B.copy(A).addScaledVector(V, len);
      gh.arm.position.copy(A).add(B).multiplyScalar(0.5); gh.arm.lookAt(B); gh.arm.scale.set(rx * 1.02, rz * 1.02, len);
      if (SL) {
        const C0 = gh.mesh.localToWorld(new T.Vector3(GLB_CUFF[0], GLB_CUFF[1], GLB_CUFF[2])), sl = C0.distanceTo(B);
        gh.sleeve.position.copy(C0).lerp(B, 0.5); gh.sleeve.lookAt(B); gh.sleeve.scale.set(rr * 1.17, rr * 1.1, sl);
        gh.cuff.position.copy(C0); gh.cuff.lookAt(B); gh.cuff.scale.set(rr * 1.2, rr * 1.13, 0.8 * s);
      }
    }
  }

  // W widoku 3D czarne klawisze stoją 0.5 szerokości białego klawisza NAD białymi, a ręce były liczone tak, jakby
  // wszystko leżało na wysokości białych klawiszy => palce nad czarnym klawiszem wchodziły w niego.
  // Dla każdego palca liczymy odległość opuszka od najbliższego czarnego klawisza i podnosimy go o jego wysokość.
  let _bkSig = "", _bkRects = [];
  function blackRects() {
    const n = (typeof blackKeys !== "undefined" && blackKeys) ? blackKeys.length : 0;
    const sig = Math.round(whiteW * 100) + "|" + Math.round(blackW * 100) + "|" + n;
    if (sig !== _bkSig) {
      _bkSig = sig; _bkRects = [];
      if (n) for (const k of blackKeys) {
        const x = k.localWIdx * whiteW + whiteW - blackW / 2 + blackKeyShift(k.note);
        _bkRects.push([x, x + blackW]);
      }
    }
    return _bkRects;
  }
  function fingerBlackLift(t, u, on, dt) {
    let target = 0;
    if (on) {
      const y0 = pianoY, y1 = pianoY + blackH, ramp = 0.2 * u;
      for (const r of blackRects()) {
        if (r[1] < t.x - ramp || r[0] > t.x + ramp) continue;
        const dx = Math.max(r[0] - t.x, 0, t.x - r[1]), dy = Math.max(y0 - t.y, 0, t.y - y1);
        const w = 1 - sstep(0, ramp, Math.hypot(dx, dy));
        if (w > target) target = w;
      }
      target *= 0.5 * u + 0.03 * u;
    }
    if (!isFinite(t.bk)) t.bk = 0;
    t.bk = (t.bk === undefined) ? target : t.bk + (target - t.bk) * (1 - Math.exp(-24 * (dt || 1 / 60)));
    return t.bk;
  }

  // Niewidoczne "okluzory" czarnych klawiszy w scenie rąk (pisze tylko głębię, nie kolor). Ręce są rysowane osobnym
  // rendererem, więc bez tego klawisz nigdy nie zasłaniał palca, który schodzi między czarne klawisze - palec
  // wyglądał, jakby przenikał przez ich boki. Kamera rąk jest identyczna z kamerą klawiatury 3D, więc głębia się zgadza.
  function updateOccluders(on) {
    const T = THREE;
    if (!G3.occ) {
      G3.occ = new T.InstancedMesh(new T.BoxGeometry(1, 1, 1), new T.MeshBasicMaterial({ colorWrite: false }), 128);
      G3.occ.frustumCulled = false; G3.occ.renderOrder = -10; G3.occ.count = 0; G3.occSig = "";
      G3.scene.add(G3.occ);
    }
    const n = on && typeof blackKeys !== "undefined" && blackKeys ? Math.min(128, blackKeys.length) : 0;
    G3.occ.visible = n > 0;
    if (!n) return;
    const sig = [Math.round(whiteW * 100), Math.round(blackW * 100), Math.round(blackH * 10), Math.round(pianoY * 10), n].join("|");
    if (sig === G3.occSig) return;
    G3.occSig = sig;
    const m = new T.Matrix4(), top = 0.5 * whiteW, bot = -2 * whiteW, bw = blackW * 0.8 * 0.92, len = blackH * 0.97;
    for (let i = 0; i < n; i++) {
      const k = blackKeys[i];
      const cx = k.localWIdx * whiteW + whiteW - blackW * 0.8 / 2 + blackKeyShift(k.note) + blackW * 0.8 / 2;
      m.makeScale(bw, top - bot, len);
      m.setPosition(cx, (top + bot) / 2, pianoY + len / 2);
      G3.occ.setMatrixAt(i, m);
    }
    G3.occ.count = n; G3.occ.instanceMatrix.needsUpdate = true;
  }

  function render3d(S, pal, cfg) {
    if (!G3) g3Init();
    const T = THREE, { r, cam, sun, ground } = G3, W = canvas.width, H = canvas.height, u = S.u, s = u / K2;
    // window.HANDS_VIEW3D (set by script.js in the "3D piano view") = the perspective camera of the 3D keyboard,
    // given in ITS world (x right, y = -canvasY, z up). Hands live in a different frame (x, y up, z = canvasY),
    // so the camera is converted and the hands' floor (y = 0) is lifted onto the key tops.
    let ov = window.HANDS_VIEW3D || null;
    if (ov && !["px", "py", "pz", "tx", "ty", "tz", "fov", "aspect", "keyTop"].every((k) => isFinite(ov[k]))) ov = null;
    if (r.getContext().isContextLost()) throw new Error("WebGL context lost");
    if (G3.w !== W || G3.h !== H || G3.ov !== !!ov) {
      G3.ov = !!ov;
      G3.w = W; G3.h = H; r.setSize(W, H, false);
      G3.dist = 3.6 * H; cam.fov = 2 * Math.atan(H / 2 / G3.dist) * 180 / Math.PI; cam.aspect = W / H; cam.far = G3.dist * 3; cam.near = 10; cam.updateProjectionMatrix();
      ground.scale.set(W * 1.6, H * 1.6, 1); ground.position.set(W / 2, 0, H / 2);
      const e = Math.max(W, H) * 0.75, sc = sun.shadow.camera;
      sc.left = -e; sc.right = e; sc.top = e; sc.bottom = -e; sc.near = 1; sc.far = H * 6; sc.updateProjectionMatrix();
    }
    if (ov) {
      cam.fov = ov.fov; cam.aspect = ov.aspect; cam.near = 1; cam.far = 60000; cam.updateProjectionMatrix();
      cam.up.set(0, 1, 0);
      cam.position.set(ov.px, ov.pz - ov.keyTop, -ov.py);
      cam.lookAt(ov.tx, ov.tz - ov.keyTop, -ov.ty);
    } else {
      cam.position.set(W / 2, G3.dist, H / 2); cam.up.set(0, 0, -1); cam.lookAt(W / 2, 0, H / 2);
    }
    sun.position.set(W / 2 - 0.30 * H, 1.7 * H, H / 2 - 0.42 * H); sun.target.position.set(W / 2, 0, H / 2);
    G3.rim.position.set(W / 2, 2.2 * H, H / 2 + 0.9 * H); G3.rim.target.position.set(W / 2, 0, H / 2);
    G3.fill.position.set(W / 2 + 0.5 * H, 1.0 * H, H / 2 + 0.6 * H); G3.fill.target.position.set(W / 2, 0, H / 2);
    ground.visible = cfg.shadow;
    applyLight();
    const base = pal.glove ? [255, 255, 255] : pal.base;
    G3.skin.color.setStyle(css(base)); G3.nail.color.setStyle(css(pal.glove ? base : mix(base, [255, 196, 190], 0.38)));
    const SL = { black: [30, 32, 38], white: [238, 241, 246], blue: [52, 84, 142], red: [150, 40, 48] }[cfg.sleeve];
    if (SL) G3.sleeve.color.setStyle(css(SL));

    updateOccluders(!!ov);
    const useGlb = glbPrepare();
    if (!useGlb && glbState === 1) return;   // hand.glb is still downloading: draw nothing rather than flash the fallback
    if (useGlb) renderGlbHands(S, pal, cfg, SL);
    else {
    if (!G3.hands) G3.hands = { R: g3Hand("R"), L: g3Hand("L") };
    const A = new T.Vector3(), B = new T.Vector3(), V = new T.Vector3();
    for (const side of ["L", "R"]) {
      const h = HANDS[side], H3 = G3.hands[side], g = H3.g;
      g.visible = H3.arm.visible = h.ox !== null; H3.palmSh.visible = h.ox !== null && cfg.shadow;
      H3.sleeve.visible = H3.cuff.visible = h.ox !== null && !!SL;
      if (h.ox === null) continue;
      const LK = cfg.lift, pm = clamp(h.pm, 0, 1);
      let al = 0; for (const t of h.tips) al += clamp(t.lift, 0, 1) / 5;
      al = 0.45 * al + 0.55 * clamp(h.hh, 0, 1.8);
      const c = toWorld(h, u, [0, 2.1]);
      g.position.set(c[0], (3.1 + 1.6 * al * LK - 0.45 * pm) * s, c[1]);
      g.scale.setScalar(s); g.rotation.y = -h.rot; g.rotation.x = 0.10 * al * Math.min(LK, 1.4) - 0.05 * pm + HUMAN.bkTilt * clamp(h.bkw, 0, 1) * Math.min(LK, 1.4); g.rotation.z = moveLean(h, u, S.dt) - h.sx * HUMAN.edgeRoll * h.er; g.updateMatrixWorld(true);
      palmShadow(H3.palmSh, c, h, u, s);
      for (let i = 0; i < 5; i++) {
        const t = h.tips[i];
        const F = H3.fing[i], lf = clamp(t.lift, 0, 1.2);
        F.root.position.y = F.baseY + 0.18 * (lf - 0.3) - 0.22 * t.press;   // knuckles rise / sink with the finger
        const bk = fingerBlackLift(t, u, !!window.HANDS_VIEW3D, S.dt);
        V.set(t.x, (0.75 + 3.4 * lf * LK - 0.35 * t.press) * s + bk, t.y);
        g.worldToLocal(V); g3Solve(F, V, h.st); g3Tube(F, t.press, pal.glove);
        F.blob.visible = cfg.shadow;                                         // soft elliptical contact shadow under the fingertip
        setShadow(F.blob, t, u, s, bk);
      }
      g.localToWorld(A.set(0, -1.0, 4.2));
      B.set(h.ax, 2.2 * s, h.oy + 14 * u);
      const len = A.distanceTo(B);
      H3.arm.position.copy(A).add(B).multiplyScalar(0.5); H3.arm.lookAt(B); H3.arm.scale.set(s * 1.22, s * 0.68, len);
      H3.sleeve.position.copy(A).lerp(B, 0.71); H3.sleeve.lookAt(B); H3.sleeve.scale.set(s * 1.22, s * 0.84, len * 0.58);
      H3.cuff.position.copy(A).lerp(B, 0.42); H3.cuff.lookAt(B); H3.cuff.scale.set(s * 1.22, s * 0.84, s);
    }
    }
    r.render(G3.scene, cam);
    ctx.save();
    ctx.globalCompositeOperation = "source-over";
    ctx.shadowBlur = 0; ctx.shadowColor = "rgba(0,0,0,0)"; ctx.shadowOffsetX = ctx.shadowOffsetY = 0;
    // The piano Alpha slider no longer makes the hands translucent: they stay fully opaque (only the
    // hands' own Opacity slider fades them) and just get darker when Alpha is low.
    const pa = (typeof pianoAlpha === "number" && isFinite(pianoAlpha)) ? clamp(pianoAlpha, 0, 1) : 1;
    // HANDS_DIM (the "dim" slider, 0..1; it was stored but never read) darkens the hands by up to 35%, HANDS_LIGHT.exposure scales them
    const dm = (typeof window.HANDS_DIM === "number" && isFinite(window.HANDS_DIM)) ? clamp(window.HANDS_DIM, 0, 1) : 0;
    const hb = (0.88 + 0.12 * pa) * (1 - 0.35 * dm) * clamp(HL.exposure, 0.3, 2);   // alpha only dims very slightly (it used to go all the way to black)
    ctx.filter = Math.abs(hb - 1) > 0.002 ? "brightness(" + hb.toFixed(3) + ")" : "none";
    ctx.globalAlpha = clamp(cfg.opacity, 0.1, 1);
    if (r.domElement.width > 0 && r.domElement.height > 0 && canvas.width > 0 && canvas.height > 0) ctx.drawImage(r.domElement, 0, 0, canvas.width, canvas.height);
    ctx.restore();
  }

  // ----------------------------------------------------------
  // Entry point called by script.js every frame
  // ----------------------------------------------------------
  let frame = 0, clock = 0;
  // Debug overlay: type  HAND_DEBUG = true  in the browser console. Shows the finger number (1 = thumb .. 5 = pinky)
  // above every fingertip (bright = pressing a key) and L / R at each hand, so you can see what the AI decides.
  function drawDebug() {
    if (!window.HAND_DEBUG) return;
    ctx.save();
    ctx.font = "bold 13px sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.lineWidth = 3; ctx.strokeStyle = "rgba(0,0,0,.75)";
    {
      const A = window.HandsAI, st = "plan: " + (PRE.valid ? "whole piece (" + PRE.fid.size + " notes" + (PRE.stats ? ", AI agree " + Math.round(100 * PRE.stats.agree) + "%" : "") + ")" : "live " + (qualityNow || "?")) +
        "  |  AI: " + (A && A.ready ? "on" : "off") + "  |  R: " + (HANDS.R.useBrain ? "planned" : "LOCAL") + "  L: " + (HANDS.L.useBrain ? "planned" : "LOCAL");
      ctx.textAlign = "left"; ctx.strokeText(st, 10, 18); ctx.fillStyle = "#fff"; ctx.fillText(st, 10, 18); ctx.textAlign = "center";
    }
    for (const side of ["L", "R"]) {
      const h = HANDS[side];
      if (h.ox === null) continue;
      const col = side === "R" ? "#ffd24a" : "#4fd0ff";
      h.tips.forEach((t, id) => {
        if (!isFinite(t.x) || !isFinite(t.y)) return;
        const on = t.press > 0.3, txt = String(id + 1), y = t.y - 16;
        ctx.strokeText(txt, t.x, y);
        ctx.fillStyle = on ? col : "rgba(255,255,255,.4)";
        ctx.fillText(txt, t.x, y);
      });
      ctx.strokeText(side, h.ox, h.oy); ctx.fillStyle = col; ctx.fillText(side, h.ox, h.oy);
    }
    ctx.restore();
  }

  const HAND_KEYS = ["ox", "oy", "ax", "rot", "tx", "ty", "tr", "gx", "gy", "rf", "hh", "pm", "st", "roll", "er", "lean", "vx", "vy"];
  // render only: a single NaN would otherwise make the hand jump to a fresh pose in the video; instead the hand
  // goes back to its last good state (up to 3 frames in a row, then the normal re-placement happens)
  function saveGood(h) {
    const g = h._good || (h._good = { n: {}, t: [] });
    for (const k in h) if (typeof h[k] === "number") g.n[k] = h[k];
    h.tips.forEach((t, i) => { const o = g.t[i] || (g.t[i] = {}); for (const k in t) if (typeof t[k] === "number") o[k] = t[k]; });
    h._badRun = 0;
  }
  function restoreGood(h) {
    const g = h._good;
    if (!g || (h._badRun = (h._badRun || 0) + 1) > 3) return false;
    Object.assign(h, g.n); h.tips.forEach((t, i) => Object.assign(t, g.t[i]));
    return true;
  }
  function handFinite(h) {
    if (h.ox === null) return true;
    for (const k of HAND_KEYS) if (h[k] !== undefined && h[k] !== null && !isFinite(h[k])) return false;
    for (const t of h.tips) if (!isFinite(t.x) || !isFinite(t.y) || !isFinite(t.lift) || !isFinite(t.press)) return false;
    return true;
  }

  function drawHands(curT, dt) {
    window.HANDS_PRESSED = null;   // null = "not known / hands off": the keys then follow the MIDI as before
    if ((++frame % 40) === 0) maybeSave();
    const cfg = readCfg();
    if (!cfg.enabled) return;
    if (PRE.busy) return;                                            // whole-piece planning in progress (render modal is up)
    if (typeof whiteW !== "number" || !(whiteW > 0) || !(blackH > 0) || typeof keyByMidi === "undefined") return;

    dt = clamp(typeof dt === "number" && isFinite(dt) ? dt : 1 / 60, 0.001, 0.1);
    clock += dt;

    const u = whiteW * cfg.size;
    // Hand position: 0..1 slides the hands toward the front of the white keys (as before);
    // below 0 pushes them UP the keyboard (over the black keys and beyond the key edge).
    const view3 = !!window.HANDS_VIEW3D;
    // In the 3D piano view the front edge of the keyboard is almost at the bottom of the frame,
    // so with the flat-view placement only the fingertips were visible. Lift the hands a bit.
    const up = (cfg.pos < 0 ? -cfg.pos * (blackH * 0.9 + 0.8 * u) : 0) + (view3 ? 1.35 * u * (1 - Math.max(0, cfg.pos)) : 0);
    const S = {
      u, dt, shadow: cfg.shadow, speed: cfg.speed, sleeve: cfg.sleeve, up,
      Tf: curT - ((typeof noteDelay === "number") ? noteDelay : 0),
      whiteBase: pianoY + blackH + (whiteH - blackH) * (0.65 * Math.max(0, cfg.pos)) - up,
    };

    // resizing / key range change / seeking: jump instead of sliding across the screen
    const sceneSig = [canvas.width, canvas.height, Math.round(whiteW * 100), Math.round(pianoY), Math.round(u * 100)].join("|");
    let snap = false;
    if (sceneSig !== lastSceneSig) {
      lastSceneSig = sceneSig;
      HANDS.R.ox = HANDS.L.ox = null;
      HANDS.R.sig = HANDS.L.sig = "";
      snap = true;
    }
    if (Math.abs(curT - lastT) > 0.5 || curT < lastT - 0.05) snap = true;
    lastT = curT;

    const qn = curQuality(), qSwitch = qn !== qualityNow;
    if (qSwitch) {
      if (qualityNow === "render" && SYNC.n > 0) console.info("[Hands] render finished: " + SYNC.n + " strikes, " + (100 * SYNC.late / SYNC.n).toFixed(1) + "% reached the key more than 30 ms after the onset, mean lag " + SYNC.emaMs.toFixed(1) + " ms");
      if (qn === "render") { SYNC.n = 0; SYNC.late = 0; SYNC.emaMs = 0; }
      qualityNow = qn; Q = QUAL[qn]; window.HANDS_MODE = qn; console.info("[Hands] quality: " + qn);
    }
    if (NATURAL) {
      const pv = PRE.key !== "" && PRE.notes === notes && PRE.key === preKey(cfg);
      if (!pv && PRE.key !== "" && !PRE.warned) { PRE.warned = true; console.info("[Hands] whole-piece pre-plan discarded (notes or hand settings changed)"); }
      PRE.valid = pv;
      const bk = cfg.assign + "|" + Math.round(u * 100) + "|" + notes.length + "|" + (pv ? 1 : 0);
      if (snap || qSwitch || bk !== brainKey || notes !== brainNotes) { brainReset(); brainKey = bk; brainNotes = notes; }
      brainRefresh(S.Tf, cfg.assign, u);
    }
    const plans = buildPlans(curT, cfg.assign);
    for (const side of ["L", "R"]) {
      stepHand(HANDS[side], S, plans[side], dt, snap, clock);
      if (snap) {   // first frame / seek: let the springs settle (~0.4 s) so fingers hover over their keys, not in a default pose
        for (let k = 0; k < 24; k++) stepHand(HANDS[side], S, plans[side], 1 / 60, false, clock);
      }
      // Jedna wartość NaN/Infinity w sprężynach zostaje tam na zawsze (każda następna klatka też jest NaN) =>
      // ręka znika i już nie wraca. Wykrywamy to i stawiamy rękę od nowa.
      if (!handFinite(HANDS[side])) {
        if (qualityNow === "render" && restoreGood(HANDS[side])) continue;
        HANDS[side].ox = HANDS[side].oy = null; HANDS[side].sig = "";
        if (NATURAL) { brainReset(); brainKey = ""; }
        stepHand(HANDS[side], S, plans[side], dt, true, clock);
        if (!handFinite(HANDS[side])) { HANDS[side].ox = HANDS[side].oy = null; }
      } else if (qualityNow === "render") saveGood(HANDS[side]);
    }

    // Hands are always drawn as real 3D (three.js loads on demand; until it is ready nothing is drawn)
    const pal = palette(cfg.skin);
    glbRequest();
    if (g3Broken) {
      if (nowMs() < g3RetryAt) return;
      g3Broken = false;                       // czas na ponowną próbę
    }
    if (!ensureThree()) return;
    if (window.HANDS_STRICT !== false) {      // keys go down only where a visible fingertip really pushes them (audio is untouched)
      const pm = new Map();
      for (const sd of ["L", "R"]) { const hh = HANDS[sd]; if (hh.ox !== null && hh.pressed) for (const [k, v] of hh.pressed) pm.set(k, Math.max(v, pm.get(k) || 0)); }
      window.HANDS_PRESSED = pm;
    }
    try { render3d(S, pal, cfg); drawDebug(); g3Fails = 0; }
    catch (err) { g3Fail(err); }
  }

  // The fingering AI is always on, so its checkbox and the "Debug fingers" option (finger numbers drawn over the hands) are gone from the UI.
  // (the overlay can still be switched on from the console with  HAND_DEBUG = true  when developing)
  function addDebugBox() {
    try {
      const cb = document.getElementById("handsNeural"); if (!cb || !cb.parentNode || document.getElementById("handsPlanBtn")) return;
      cb.checked = true;
      const wrap = cb.closest("label") || cb.parentNode; wrap.style.display = "none";
      // preview = same fingering as the render: plans the whole piece now (hands pause for a moment, button shows progress)
      const b = document.createElement("button"); b.type = "button"; b.id = "handsPlanBtn"; b.textContent = "Plan whole piece"; b.style.marginLeft = "10px";
      b.title = "Computes the fingering for the whole piece once (the same plan the render uses), so the preview matches the video";
      b.addEventListener("click", async () => {
        const label = b.textContent; b.disabled = true;
        try { await planWholePiece(readCfg(), (s) => { const m = /(\d+%.*)$/.exec(s); b.textContent = m ? m[1] : s; }, false); b.textContent = PRE.valid ? "Planned \u2713" : label; }
        catch (e) { b.textContent = label; }
        finally { b.disabled = false; setTimeout(() => { b.textContent = label; }, 2500); }
      });
      wrap.parentNode.insertBefore(b, wrap.nextSibling);
    } catch (e) {}
  }
  if (typeof document !== "undefined") { if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", addDebugBox); else addDebugBox(); }

  restoreSaved();

  // Called by script.js right after a render starts, BEFORE frame 0. Waits for the fingering AI to be loaded
  // (so the render never begins with the rule-based fallback), then plans the first seconds of both hands with
  // the render-quality settings (AI prior on, wide beam) to warm everything up. `report(text)` updates the modal.
  async function planWholePiece(cfg, say, fromRender) {
    PRE.valid = false; PRE.key = ""; PRE.notes = null; PRE.warned = false; PRE.fid = new Map(); PRE.side = new Map(); PRE.cancel = false;
    if (!NATURAL || !notes.length || typeof whiteW !== "number" || !(whiteW > 0)) return false;
    const prevQ = Q, u = whiteW * cfg.size, nd = (typeof noteDelay === "number") ? noteDelay : 0;
    const t00 = performance.now();
    PRE.busy = true;
    try {
      const q = Object.assign({}, QUAL.render, { LA: 8, REPLAN: 2, LOCK: 2 });   // every decision sees >= 4 s of what follows
      Q = q;
      brainReset();
      PRE.nn = { R: null, L: null }; PRE.stats = null;
      const cbn = document.getElementById("handsNeural");
      const aiRun = !!(window.HandsAI && window.HandsAI.ready && true);
      if (aiRun && typeof window.HandsAI.annotateWhole !== "function")
        console.warn("[Hands] hands-ai.js is an old version (no annotateWhole): replace it with the current one. Planning with the per-window AI instead.");
      if (aiRun && typeof window.HandsAI.annotateWhole === "function") {
        // 1) decide the hand of every note, 2) let the network read each hand's whole piece once
        say("Deciding hands for the whole piece...");
        for (let i = 0; i < notes.length; i++) { const ki = keyInfo(notes[i].midi); if (ki) noteSide(i, notes[i], ki, cfg.assign); }
        for (const side of ["R", "L"]) {
          const list = [];
          for (let i = 0; i < notes.length; i++) {
            if (SIDE.get(i) !== side) continue;
            const ki = keyInfo(notes[i].midi); if (!ki) continue;
            list.push({ i, midi: notes[i].midi, black: ki.black, t0: notes[i].t0, t1: notes[i].t0 + notes[i].dur });
          }
          PRE.nn[side] = await window.HandsAI.annotateWhole(list, side, (p) => say("Fingering AI reading the " + (side === "R" ? "right" : "left") + " hand... " + Math.round(p * 100) + "%"));
        }
        PRE.building = true;
      }
      const step = 2;
      let end = 0; for (const n of notes) end = Math.max(end, n.t0 + n.dur);
      const start = notes[0].t0 - 1, total = Math.max(1, end - start);
      if (!isFinite(start) || !isFinite(end)) throw new Error("notes have no valid timing");
      PRE.building = true;
      // Human habit: pass 1 plans normally; then the piece's own repeated figures are found (a note with the same
      // interval before and after it keeps getting mostly the same finger) and pass 2 plans again with a cost for
      // deviating from that majority - a pianist fingers a recurring figure the same way every time.
      const buildHabit = () => {
        const tab = new Map(), seen = [], clampI = (v) => (v < -12 ? -12 : v > 12 ? 12 : v);
        for (const side of ["R", "L"]) {
          const sx = HANDS[side].sx, groups = [];
          for (let i = 0; i < notes.length; i++) {
            if (SIDE.get(i) !== side || !PRE.fid.has(i)) continue;
            const g = groups[groups.length - 1];
            if (g && notes[i].t0 - g.t0 <= BR.GROUP) g.n.push(i); else groups.push({ t0: notes[i].t0, n: [i] });
          }
          for (let k = 1; k < groups.length - 1; k++) {
            const A = groups[k - 1], B = groups[k], C = groups[k + 1];
            if (A.n.length !== 1 || B.n.length !== 1 || C.n.length !== 1) continue;       // single-note melodic lines only
            if (B.t0 - A.t0 > 1.2 || C.t0 - B.t0 > 1.2) continue;
            const ma = sx * notes[A.n[0]].midi, mb = sx * notes[B.n[0]].midi, mc = sx * notes[C.n[0]].midi;
            const key = side + "|" + clampI(mb - ma) + "|" + clampI(mc - mb);
            let t = tab.get(key); if (!t) { t = [0, 0, 0, 0, 0]; tab.set(key, t); }
            t[PRE.fid.get(B.n[0])]++; seen.push({ i: B.n[0], key });
          }
        }
        const habit = new Map();
        for (const e of seen) {
          const t = tab.get(e.key); let tot = 0, best = 0;
          for (let f = 0; f < 5; f++) { tot += t[f]; if (t[f] > t[best]) best = f; }
          if (tot >= 4 && t[best] / tot >= 0.6) habit.set(e.i, best);
        }
        return habit;
      };
      const consistency = (habit) => { let ok = 0; for (const [i, f] of habit) if (PRE.fid.get(i) === f) ok++; return habit.size ? ok / habit.size : 1; };
      const runPass = async (pass, passes) => {
        let yieldAt = performance.now();
        for (let Tf = start; ; Tf += step) {
          // no time limit (a long piece must be planned completely); only the render's cancel button, or an optional
          // BR.PRE_BUDGET (seconds, 0 = off) from the console, stops it early - the unplanned rest is then planned live
          if (PRE.cancel || (fromRender && typeof renderAbort !== "undefined" && renderAbort) ||
              (BR.PRE_BUDGET > 0 && (performance.now() - t00) / 1000 > BR.PRE_BUDGET)) {
            console.info("[Hands] whole-piece plan stopped early at " + Math.round(Tf - start) + " s of " + Math.round(total) + " s");
            return false;
          }
          brainRefresh(Tf, cfg.assign, u);
          const fin = Tf >= end, lim = Tf + step;
          for (const k of ["R", "L"]) for (const r of HANDS[k].fp) if ((fin || r.t0 <= lim) && !PRE.fid.has(r.i)) PRE.fid.set(r.i, r.fid);
          if (fin) return true;
          if (performance.now() - yieldAt > 40) {
            const pct = Math.min(99, Math.round(100 * ((pass - 1) + (Tf - start) / total) / passes)), el = (performance.now() - t00) / 1000;
            const eta = pct >= 3 ? Math.round(el * (100 - pct) / pct) : null;
            say("Planning fingering for the whole piece" + (passes > 1 ? " (pass " + pass + "/" + passes + ")" : "") + "... " + pct + "%" + (eta !== null ? " (about " + eta + " s left)" : ""));
            await new Promise((r) => setTimeout(r, 0)); yieldAt = performance.now();
          }
        }
      };
      PRE.habit = null;
      const habitOn = BR.W_HABIT > 0 && notes.length >= 30;
      let done = await runPass(1, habitOn ? 2 : 1);
      if (done && habitOn) {
        const habit = buildHabit();
        if (habit.size) {
          const before = consistency(habit), fid1 = PRE.fid;
          PRE.side = new Map(SIDE);                      // keep the hands decided in pass 1
          PRE.fid = new Map(); PRE.habit = habit;
          brainReset();                                  // clears the finger plans, restores the hands from PRE.side
          done = await runPass(2, 2);
          for (const [i, f] of fid1) if (!PRE.fid.has(i)) PRE.fid.set(i, f);   // pass 2 was cancelled: keep pass 1 for the rest
          console.info("[Hands] repeated figures fingered the same way: " + Math.round(100 * before) + "% -> " + Math.round(100 * consistency(habit)) + "% of " + habit.size + " notes (BR.W_HABIT = " + BR.W_HABIT + ")");
        }
      }
      for (const [i, s] of SIDE) PRE.side.set(i, s);
      PRE.notes = notes; PRE.key = preKey(cfg); PRE.valid = true;
      {   // how often the planned finger is the one the network liked best (tune BR.W_NN with this: higher weight = higher agreement)
        let agree = 0, tot = 0;
        for (const [i, f] of PRE.fid) {
          const c = (PRE.nn.R && PRE.nn.R.get(i)) || (PRE.nn.L && PRE.nn.L.get(i)); if (!c) continue;
          let b = 0; for (let k = 1; k < 5; k++) if (c[k] < c[b]) b = k;
          tot++; if (b === f) agree++;
        }
        PRE.stats = tot ? { agree: agree / tot, n: tot } : null;
        if (PRE.stats) console.info("[Hands] planned fingering agrees with the AI's first choice on " + Math.round(100 * PRE.stats.agree) + "% of " + tot + " notes (BR.W_NN = " + BR.W_NN + ")");
      }
      console.info("[Hands] whole-piece plan: " + PRE.fid.size + " notes in " + ((performance.now() - t00) / 1000).toFixed(1) + " s");
      return true;
    } catch (err) {
      console.warn("[Hands] whole-piece plan failed (render continues with live planning):", err);
      PRE.valid = false; PRE.key = "";
      return false;
    } finally {
      Q = prevQ; PRE.busy = false; PRE.building = false; brainReset(); brainKey = "";
    }
  }
  window.cancelHandsPrepare = () => { PRE.cancel = true; };
  window.planWholePiece = () => planWholePiece(readCfg(), () => {});

  async function prepareHandsForRender(report) {
    const say = (s) => { try { if (report) report(s); } catch (e) {} };
    const cfg = readCfg();
    if (!cfg.enabled) return { ai: false, skipped: true };
    const cb = document.getElementById("handsNeural");
    let ai = false;
    if (window.HandsAI && true) {
      say("Loading fingering AI model...");
      const lim = (p) => Promise.race([p, new Promise((r) => setTimeout(() => r(false), 10000))]);   // never wait for the model more than 10 s
      ai = await lim(window.HandsAI.ensure("models/fingering.json"));
      if (!ai && window.HandsAI.status !== "loaded") { window.HandsAI.status = "timeout / not found"; }
      if (!ai) console.warn("[Hands] fingering AI unavailable for this render: " + window.HandsAI.status);
    }
    say(ai ? "Fingering AI ready - planning hand animation..." : "Fingering AI NOT loaded (" + (window.HandsAI ? window.HandsAI.status : "hands-ai.js missing") + ") - rule-based fingering");
    await new Promise((r) => setTimeout(r, 30));                      // let the modal repaint before the heavy part
    if (typeof whiteW !== "number" || !(whiteW > 0) || typeof notes === "undefined" || !notes.length) return { ai, planned: false };
    const planned = await planWholePiece(cfg, say, true);
    say(planned ? "Hand animation planned for the whole piece" : "Hand planning will run live during the render");
    return { ai, planned };
  }
  window.prepareHandsForRender = prepareHandsForRender;

  window.drawHands = drawHands;
})();