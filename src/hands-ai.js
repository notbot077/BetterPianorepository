// Better Piano — neural fingering prior for the hands (hands3d.js)
//
// What this is: a small bidirectional GRU that reads the notes one hand is about to play and says, for every
// note, how likely each finger (thumb..pinky) is -- learned from human-annotated fingerings (see
// train_fingering.py). hands3d.js does NOT blindly trust it: the numbers are added as an extra cost term to the
// existing beam search, so the search still enforces physical rules (finger still holding a key, reach,
// thumb-under, ...) while the network supplies the "what would a pianist actually do" taste.
//
// No dependencies (the GRU forward pass is plain JS, ~100 notes take well under a millisecond), works offline
// in the Tauri build. If models/fingering.json does not exist, nothing happens: HandsAI.ready stays false and
// hands3d.js behaves exactly as before.
//
// Feature spec (MUST match features() in train_fingering.py):
//   notes of one hand, ordered by onset group (onsets within 40 ms = one chord), inside a chord by mirrored pitch.
//   Features 9-10 (prev/next note black) were added later; old 9-feature models still load.
//   Left hand is mirrored (m' = 120 - midi) so thumb = finger 0 for both hands.
(function () {
  "use strict";

  const _SRC = (typeof document !== "undefined" && document.currentScript && document.currentScript.src) || "";
  const GROUP = 0.04;
  const NF = 11;   // features computed; a model trained with 9 (old) or 11 features both work: each GRU layer only reads its first `features` inputs
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const gapf = (dt) => Math.min(1, Math.log1p(Math.max(0, dt) * 20) / Math.log1p(40));

  // notes: [{midi, black, t0, t1}] already in time order. Returns { order, x } where order[k] = index into
  // `notes` of the k-th sequence element and x[k] = Float32Array(NF).
  function features(notes, side) {
    const mir = side === "L";
    const el = notes.map((n, i) => ({ i, m: mir ? 120 - n.midi : n.midi, black: n.black ? 1 : 0, t0: n.t0, dur: Math.max(0, n.t1 - n.t0) }));
    // chord groups (same rule as hands3d.js: onset within GROUP of the first note of the group)
    const groups = [];
    for (const e of el) {
      const g = groups[groups.length - 1];
      if (g && e.t0 - g[0].t0 <= GROUP) g.push(e); else groups.push([e]);
    }
    const seq = [];
    groups.forEach((g, gi) => {
      g.sort((a, b) => a.m - b.m);
      g.forEach((e, r) => { e.size = g.length; e.rank = r; e.g = gi; seq.push(e); });
    });
    const n = seq.length, x = [];
    for (let k = 0; k < n; k++) {
      const e = seq[k], p = k > 0 ? seq[k - 1] : null, q = k < n - 1 ? seq[k + 1] : null;
      const f = new Float32Array(NF);
      f[0] = (e.m - 60) / 24;
      f[1] = e.black;
      f[2] = p ? clamp((e.m - p.m) / 12, -2, 2) : 0;
      f[3] = q ? clamp((q.m - e.m) / 12, -2, 2) : 0;
      f[4] = p ? gapf(e.t0 - p.t0) : 1;
      f[5] = q ? gapf(q.t0 - e.t0) : 1;
      f[6] = gapf(e.dur);
      f[7] = Math.min(e.size, 5) / 5;
      f[8] = e.size > 1 ? e.rank / (e.size - 1) : 0.5;
      f[9] = p ? p.black : 0;       // previous / next note is a black key (thumb-on-black, hand tilt context)
      f[10] = q ? q.black : 0;
      x.push(f);
    }
    return { order: seq.map((e) => e.i), x, meta: seq.map((e) => ({ m: e.m, t0: e.t0, g: e.g })) };
  }

  // ---- sequence decoding: beam search over the network's temperature-scaled -log softmax, with anatomical transitions ----
  // The network scores every note on its own; picking argmax per note can give the same finger twice in a fast run, a pinky
  // tucked under the thumb, or two fingers stretched wider than a hand can reach. decode() instead searches the whole
  // sequence (default beam width 8) for the cheapest path: sum of -log p(finger) + the penalties below.
  // Pitches are the MIRRORED ones from features() (left hand: 120 - midi), so "ascending" means the same for both hands.
  const SP = [[], [], [], [], []];   // [minPrac, minComf, minRel, maxRel, maxComf, maxPrac] per finger pair (Parncutt et al. 1997, same table as hands3d.js)
  [[0, 1, -5, -3, 1, 5, 8, 10], [0, 2, -4, -2, 3, 7, 10, 12], [0, 3, -3, -1, 5, 9, 12, 14], [0, 4, -2, 0, 7, 10, 12, 14],
   [1, 2, 1, 1, 1, 2, 3, 5], [1, 3, 1, 1, 3, 4, 5, 7], [1, 4, 2, 2, 5, 6, 8, 10],
   [2, 3, 1, 1, 1, 2, 2, 4], [2, 4, 1, 1, 3, 4, 5, 7], [3, 4, 1, 1, 1, 2, 3, 5]].forEach((r) => { SP[r[0]][r[1]] = r.slice(2); });
  const PEN = {
    SAME_F: 6,                  // one finger on two different pitches less than 0.25 s apart
    SAME_F_SLOW: 1.5,           // ... less than 0.6 s apart
    THX: [0, 0, 0.4, 3, 5],     // thumb passing under finger 3 / 4 / 5 (ascending in mirrored pitch: up for the right hand, down for the left)
    OVX: [0, 0, 0.8, 3.5, 5],   // finger 3 / 4 / 5 crossing over the thumb the other way round
    SPAN: 0.8, HARD: 6,         // per semitone outside the comfortable span of a finger pair / outside what a hand can do at all
    STRETCH: 2,                 // per semitone beyond 4 between fingers 2-3 and 3-4 (index-middle, middle-ring)
    CHORD: 40,                  // two notes of one chord sharing a finger (or out of order): impossible
    SHIFT: 0.35,                // per semitone the hand has to move between two notes (hand position = pitch - finger rest offset); stops endless 1-2-1-2 alternation
  };
  const REST = [0, 2, 4, 5, 7];  // resting offset of each finger from the thumb, in semitones (same as generate_dataset.py)
  function spanPen(a, b, d) {   // finger a < b playing d semitones apart (d = pitch(b) - pitch(a))
    const q = SP[a][b];
    let c = 0;
    if (d > q[4]) c += PEN.SPAN * (d - q[4]); else if (d < q[1]) c += PEN.SPAN * (q[1] - d);
    if (d > q[5] || d < q[0]) c += PEN.HARD;
    if (d > 4 && ((a === 1 && b === 2) || (a === 2 && b === 3))) c += PEN.STRETCH * (d - 4);
    return c;
  }
  // cs[k] = [cost thumb..pinky] of the k-th note of the sequence, meta[k] = {m, t0, g}. Returns the finger (0..4) of every note.
  function decode(cs, meta, B) {
    const n = cs.length;
    if (!n) return [];
    B = Math.max(1, B | 0 || 8);
    let beam = [{ c: 0, f: -1, par: null, gf: [], gm: [], ctr: 0 }];
    for (let k = 0; k < n; k++) {
      const m = meta[k], p = k ? meta[k - 1] : null, same = !!p && p.g === m.g, next = [];
      for (const b of beam) for (let f = 0; f < 5; f++) {
        let c = b.c + cs[k][f];
        if (same) {
          if (f <= b.f) c += PEN.CHORD;                                          // chord notes: ascending pitch needs ascending, distinct fingers
          for (let j = 0; j < b.gf.length; j++) if (f > b.gf[j]) c += spanPen(b.gf[j], f, m.m - b.gm[j]);
        } else if (p) {
          const dt = m.t0 - p.t0, dm = m.m - p.m, pf = b.f;
          c += PEN.SHIFT * Math.abs((m.m - REST[f]) - b.ctr) * (dt < 0.8 ? 1 : 0.3);   // the hand moves with the notes: cheap inside a position, dear when it must jump
          if (dm !== 0 && f === pf) c += dt < 0.25 ? PEN.SAME_F : dt < 0.6 ? PEN.SAME_F_SLOW : 0;
          if (dm === 0 && f === pf && dt < 0.12) c += 2;                          // a finger cannot re-strike a key that fast
          if (dm !== 0 && f !== pf) {
            c += (dt < 0.3 ? 1 : dt < 0.8 ? 0.5 : 0.15) * (f > pf ? spanPen(pf, f, dm) : spanPen(f, pf, -dm));
            if (dt < 0.8) { if (f === 0 && pf >= 2 && dm > 0) c += PEN.THX[pf]; else if (pf === 0 && f >= 2 && dm < 0) c += PEN.OVX[f]; }
          }
        }
        next.push({ c, f, par: b, gf: same ? b.gf.concat(f) : [f], gm: same ? b.gm.concat(m.m) : [m.m], ctr: same ? b.ctr : m.m - REST[f] });
      }
      next.sort((a, b) => a.c - b.c);
      beam = next.length > B ? next.slice(0, B) : next;
    }
    const out = new Array(n);
    let s = beam[0];
    for (let k = n - 1; k >= 0; k--) { out[k] = s.f; s = s.par; }
    return out;
  }

  // ---- GRU (PyTorch semantics: gates ordered r, z, n; n = tanh(Win x + bin + r * (Whn h + bhn))) ----
  const sig = (v) => 1 / (1 + Math.exp(-v));

  function gruDir(L, xs, reverse) {
    const H = L.hid, IN = L.inp, T = xs.length;
    const out = new Array(T);
    let h = new Float32Array(H);
    const gi = new Float32Array(3 * H), gh = new Float32Array(3 * H);
    for (let s = 0; s < T; s++) {
      const t = reverse ? T - 1 - s : s, x = xs[t];
      for (let r = 0; r < 3 * H; r++) {
        let a = L.bih[r], o = r * IN;
        for (let c = 0; c < IN; c++) a += L.wih[o + c] * x[c];
        gi[r] = a;
        let b = L.bhh[r]; o = r * H;
        for (let c = 0; c < H; c++) b += L.whh[o + c] * h[c];
        gh[r] = b;
      }
      const nh = new Float32Array(H);
      for (let j = 0; j < H; j++) {
        const r = sig(gi[j] + gh[j]), z = sig(gi[H + j] + gh[H + j]);
        const n = Math.tanh(gi[2 * H + j] + r * gh[2 * H + j]);
        nh[j] = (1 - z) * n + z * h[j];
      }
      h = nh;
      out[t] = h;
    }
    return out;
  }

  function forward(M, xs) {
    let cur = xs;
    for (const layer of M.layers) {
      const f = gruDir(layer.fwd, cur, false), b = gruDir(layer.bwd, cur, true);
      cur = f.map((v, t) => { const o = new Float32Array(v.length + b[t].length); o.set(v); o.set(b[t], v.length); return o; });
    }
    const O = M.out, res = [];
    for (const h of cur) {
      const lg = new Float32Array(5);
      for (let r = 0; r < 5; r++) { let a = O.b[r]; for (let c = 0; c < h.length; c++) a += O.w[r * h.length + c] * h[c]; lg[r] = a; }
      res.push(lg);
    }
    return res;
  }

  // a model trained with other --hidden/--layers than the file claims would silently produce NaN: check every size
  function b64f32(s) {
    const bin = atob(s), u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    if (u.length % 4) throw new Error("bad base64 weights");
    return new Float32Array(u.buffer);            // little-endian, like every browser CPU
  }
  function need(a, n, what) {
    if (typeof a === "string") a = b64f32(a);
    if (!a || a.length !== n) throw new Error("model shape mismatch: " + what + " has " + (a ? a.length : "no") + " values, expected " + n);
    return Float32Array.from(a);
  }
  function parseModel(j) {
    if (!(j.hidden > 0) || !Array.isArray(j.layers) || !j.layers.length) throw new Error("model file has no hidden size / layers");
    const hid = j.hidden;
    const mk = (d, inp, tag) => !d ? (() => { throw new Error("model has only one GRU direction (" + tag + " missing) - re-export it with the current export_model.py"); })() : ({ inp, hid, wih: need(d.wih, 3 * hid * inp, tag + ".wih"), whh: need(d.whh, 3 * hid * hid, tag + ".whh"), bih: need(d.bih, 3 * hid, tag + ".bih"), bhh: need(d.bhh, 3 * hid, tag + ".bhh") });
    const layers = j.layers.map((l, i) => { const inp = i === 0 ? j.features : 2 * hid; return { fwd: mk(l.fwd, inp, "layer" + i + ".fwd"), bwd: mk(l.bwd, inp, "layer" + i + ".bwd") }; });
    return { features: j.features, layers, out: { w: need(j.out && j.out.w, 5 * 2 * hid, "out.w"), b: need(j.out && j.out.b, 5, "out.b") }, test: j.test || null };
  }
  // The page may be served from a sub-folder / route, so "models/fingering.json" can resolve to the wrong place: try the
  // page-relative URL, the URL relative to hands-ai.js itself, and the site root.
  function candidates(url) {
    const out = [];
    const add = (u) => { try { const h = new URL(u, document.baseURI).href; if (out.indexOf(h) < 0) out.push(h); } catch (e) {} };
    add(url);
    if (_SRC) { try { add(new URL(url, _SRC).href); } catch (e) {} }
    add("/" + url);
    return out;
  }
  // A copy chosen by the user with "load model file..." is kept in this browser (IndexedDB) as a fallback.
  const idb = {
    open: () => new Promise((res, rej) => { const r = indexedDB.open("bp_hands_ai", 1); r.onupgradeneeded = () => r.result.createObjectStore("m"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }),
    get() { return idb.open().then((db) => new Promise((res, rej) => { const q = db.transaction("m").objectStore("m").get("fingering"); q.onsuccess = () => res(q.result || null); q.onerror = () => rej(q.error); })); },
    set(txt) { return idb.open().then((db) => new Promise((res, rej) => { const t = db.transaction("m", "readwrite"); t.objectStore("m").put(txt, "fingering"); t.oncomplete = () => res(); t.onerror = () => rej(t.error); })); },
  };
  function adopt(j, how) {
    if (j.features !== 9 && j.features !== NF) throw new Error("model expects " + j.features + " features, module supports 9 or " + NF);
    HandsAI.model = parseModel(j);
    _cache.R = _cache.L = null;
    // temperature fitted on the validation set at training time (train_fingering.py): makes -log p a calibrated cost
    if (typeof j.temp === "number" && j.temp >= 0.3 && j.temp <= 4) HandsAI.temp = j.temp;
    const st = HandsAI.selfTest();
    if (st && !st.ok) throw new Error("self-test failed (max err " + st.err.toExponential(2) + ") - feature/GRU mismatch with training code");
    HandsAI.ready = true;
    HandsAI.status = "loaded" + (how ? " " + how : "") + (st ? " (self-test ok)" : "");
    console.info("[HandsAI] neural fingering " + HandsAI.status);
    return true;
  }
  const _cache = { R: null, L: null };      // last annotation per hand: the note list rarely changes between two plans

  const HandsAI = {
    ready: false,
    status: "not loaded",
    beam: 8,          // beam width of decode(); HandsAI.useDecode = false switches the sequence decoding off
    useDecode: true,
    decode, PEN,
    temp: 1,          // softmax temperature of the prior: >1 flattens an over-confident network (HandsAI.temp = 1.5 from the console)
    model: null,
    _loading: null,
    features,
    // fetch + parse the exported model; resolves to true/false, never rejects. Tries several URLs, then the copy saved
    // in this browser; the status says exactly what failed (HTTP 404 = the file was not uploaded next to player.html).
    load(url) {
      // models/fingering.js (made by export_model.py) puts the model in window.HANDS_AI_MODEL via a normal <script>: no
      // fetch, so it does not depend on CSP, the Tauri asset protocol, MIME types or a server route
      if (window.HANDS_AI_MODEL) {
        try { adopt(window.HANDS_AI_MODEL, "(embedded script)"); return Promise.resolve(true); }
        catch (e) { HandsAI.ready = false; HandsAI.status = "off: " + (e && e.message || e); console.warn("[HandsAI] " + HandsAI.status); return Promise.resolve(false); }
      }
      const tried = [], cands = candidates(url);
      const attempt = (i) => {
        if (i >= cands.length) return Promise.reject(new Error("not found - tried " + tried.join("; ")));
        return fetch(cands[i], { cache: "no-cache" })
          .then((r) => { if (!r.ok) throw new Error("HTTP " + r.status); return r.text(); })
          .then((t) => { try { return JSON.parse(t); } catch (e) { throw new Error("not JSON (the server sent a web page instead of the file)"); } })
          .catch((e) => { tried.push(cands[i] + " -> " + (e && e.message || e)); return attempt(i + 1); });
      };
      return attempt(0)
        .then((j) => adopt(j, ""))
        .catch((e) => idb.get().then((txt) => { if (!txt) throw e; return adopt(JSON.parse(txt), "(saved copy from this browser)"); }).catch(() => { throw e; }))
        .catch((e) => { HandsAI.ready = false; HandsAI.status = "off: " + (e && e.message || e); console.warn("[HandsAI] " + HandsAI.status); return false; });
    },
    // for the "load model file..." link: use a fingering.json from disk and remember it in this browser
    loadFromFile(file) {
      return file.text().then((txt) => { const ok = adopt(JSON.parse(txt), "(from file)"); idb.set(txt).catch(() => {}); return ok; })
        .catch((e) => { HandsAI.ready = false; HandsAI.status = "off: " + (e && e.message || e); return false; });
    },
    // Shared, retry-able loader: resolves true/false, never rejects. Used at page load and again right before a
    // render, so a render never starts with the model still downloading (or with a failed first attempt).
    ensure(url) {
      if (HandsAI.ready) return Promise.resolve(true);
      if (!HandsAI._loading) {
        HandsAI._loading = HandsAI.load(url || "models/fingering.json").then((ok) => { HandsAI._loading = null; return ok; });
      }
      return HandsAI._loading;
    },
    // The network reads ONE hand's whole piece in 64-note windows (stride 32), like it was trained, and every note's
    // logits are the average of the windows covering it, weighted towards the middle of each window. The live planner
    // instead feeds it ~8 s snippets whose edges have no context. Async + yields so the page stays responsive.
    // list: [{i, midi, black, t0, t1}] in time order. Resolves to Map(note index -> [cost thumb..pinky]) or null.
    async annotateWhole(list, side, progress) {
      if (!HandsAI.ready || !list.length) return null;
      try {
        const f = features(list, side), n = f.x.length, W = 64, S = 32;
        const sum = new Array(n), wsum = new Float32Array(n);
        for (let k = 0; k < n; k++) sum[k] = new Float32Array(5);
        let yieldAt = (typeof performance !== "undefined") ? performance.now() : 0;
        for (let s = 0; ; s += S) {
          const e = Math.min(n, s + W), len = e - s, lg = forward(HandsAI.model, f.x.slice(s, e));
          for (let t = 0; t < len; t++) {
            const w = Math.min(t + 1, len - t), tot = sum[s + t], l = lg[t];
            for (let c = 0; c < 5; c++) tot[c] += w * l[c];
            wsum[s + t] += w;
          }
          if (e >= n) break;
          if (typeof performance !== "undefined" && performance.now() - yieldAt > 30) {
            if (progress) progress(Math.min(0.99, e / n));
            await new Promise((r) => setTimeout(r, 0));
            yieldAt = performance.now();
          }
        }
        const T = Math.max(0.2, HandsAI.temp || 1), costs = new Map(), cs = new Array(n);
        for (let k = 0; k < n; k++) {
          const l = sum[k], w = wsum[k];
          let mx = -Infinity; for (let c = 0; c < 5; c++) { l[c] /= w; if (l[c] > mx) mx = l[c]; }
          let z = 0; for (let c = 0; c < 5; c++) z += Math.exp((l[c] - mx) / T);
          const lz = Math.log(z), cost = new Array(5);
          for (let c = 0; c < 5; c++) {
            cost[c] = Math.min(4, lz - (l[c] - mx) / T);
            if (!isFinite(cost[c])) throw new Error("network produced a non-finite value");
          }
          cs[k] = cost;
          costs.set(list[f.order[k]].i, cost);      // f.order indexes `list`; the planner looks costs up by the note's index in the piece
        }
        if (HandsAI.useDecode !== false) { const dec = decode(cs, f.meta, HandsAI.beam); for (let k = 0; k < n; k++) cs[k].d = dec[k]; }   // cost.d = finger chosen by the beam decoding
        return costs;
      } catch (e) {
        console.warn("[HandsAI] whole-piece annotation failed:", e);
        return null;
      }
    },
    // Compares the forward pass with logits PyTorch produced at export time.
    selfTest() {
      const M = HandsAI.model;
      if (!M || !M.test) return null;
      const xs = M.test.x.map((r) => Float32Array.from(r));
      const got = forward(M, xs);
      let err = 0;
      got.forEach((lg, t) => lg.forEach((v, k) => { err = Math.max(err, Math.abs(v - M.test.logits[t][k])); }));
      return { ok: err < 1e-3, err };
    },
    // Adds r.nnc = [cost for thumb, index, middle, ring, pinky] (= -log p(finger), capped) to every note record.
    // `list` = one hand's notes in time order: {midi, black, t0, t1, ...}; side = "R" | "L".
    annotate(list, side) {
      if (!HandsAI.ready || !list.length) return false;
      try {
        const sig = HandsAI.temp + "|" + list.map((n) => n.midi + ":" + n.t0.toFixed(3) + ":" + n.t1.toFixed(3) + (n.black ? "b" : "")).join(",");
        const hit = _cache[side];
        let costs, decd = null;
        if (hit && hit.sig === sig) { costs = hit.costs; decd = hit.dec; }
        else {
          const f = features(list, side), lg = forward(HandsAI.model, f.x), T = Math.max(0.2, HandsAI.temp || 1);
          costs = new Array(list.length);
          const cs = new Array(lg.length);
          for (let k = 0; k < lg.length; k++) {
            const l = lg[k];
            let mx = -Infinity; for (let c = 0; c < 5; c++) if (l[c] > mx) mx = l[c];
            let s = 0; for (let c = 0; c < 5; c++) s += Math.exp((l[c] - mx) / T);
            const ls = Math.log(s);
            const cost = new Array(5);
            for (let c = 0; c < 5; c++) {
              cost[c] = Math.min(4, ls - (l[c] - mx) / T);   // -log softmax, capped so a wrong guess can't veto a physically sensible move
              if (!isFinite(cost[c])) throw new Error("network produced a non-finite value");
            }
            costs[f.order[k]] = cost;
            cs[k] = cost;
          }
          if (HandsAI.useDecode !== false) {                  // sequence-level beam search instead of a per-note argmax
            const dec = decode(cs, f.meta, HandsAI.beam);
            decd = new Array(list.length);
            for (let k = 0; k < dec.length; k++) decd[f.order[k]] = dec[k];
          }
          _cache[side] = { sig, costs, dec: decd };
        }
        for (let i = 0; i < list.length; i++) { list[i].nnc = costs[i]; if (decd) list[i].nnd = decd[i]; }   // nnd = finger chosen by the beam decoding
        return true;
      } catch (e) {
        HandsAI.ready = false; HandsAI.status = "off: " + (e && e.message || e);
        return false;
      }
    },
  };

  // visible status next to the "Neural fingering" checkbox, so a silent failure is obvious
  function showBadge() {
    try {
      const cb = document.getElementById("handsNeural"); if (!cb || !cb.parentNode) return;
      let b = document.getElementById("handsAIBadge");
      if (!b) { b = document.createElement("span"); b.id = "handsAIBadge"; b.style.cssText = "margin-left:8px;font-size:11px;"; cb.parentNode.appendChild(b); }
      b.textContent = HandsAI.ready ? "● AI loaded" : "● AI OFF: " + HandsAI.status;
      b.style.color = HandsAI.ready ? "#4c4" : "#e55";
      b.title = HandsAI.status;
      let lk = document.getElementById("handsAILoad");
      if (!lk) {
        lk = document.createElement("a"); lk.id = "handsAILoad"; lk.href = "#"; lk.textContent = " load model file..."; lk.style.cssText = "margin-left:6px;font-size:11px;";
        const inp = document.createElement("input"); inp.type = "file"; inp.accept = ".json,application/json"; inp.style.display = "none";
        inp.addEventListener("change", () => { if (inp.files[0]) HandsAI.loadFromFile(inp.files[0]).then(showBadge); });
        lk.addEventListener("click", (e) => { e.preventDefault(); inp.click(); });
        b.parentNode.appendChild(lk); b.parentNode.appendChild(inp);
      }
      lk.style.display = HandsAI.ready ? "none" : "";
    } catch (e) {}
  }
  const _load = HandsAI.load;
  HandsAI.load = function (url) { return _load.call(HandsAI, url).then((ok) => { if (!ok) console.warn("[HandsAI] " + HandsAI.status); showBadge(); return ok; }); };

  window.HandsAI = HandsAI;
  if (typeof document !== "undefined") HandsAI.ensure("models/fingering.json");
})();