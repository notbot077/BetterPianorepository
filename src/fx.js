// Better Piano — extra visual effects (fx.js)
//
//   Shockwave rings  a ring spreads from the key at the moment a note starts
//   Light beams      a soft beam of light rises from every pressed key
//   Aurora           slow, glowing ribbons behind the notes that take the colours of the notes being played
//   Stars            a twinkling night sky behind the notes
//
// Everything is drawn from the song time (curT), never from the wall clock, so a rendered video looks exactly
// like the preview. All effects are off by default; the choice is kept in localStorage ("betterPiano.fx.v1").
// script.js calls BPFX.back() right after the background and BPFX.front() right after the keyboard.
(function () {
  "use strict";

  const KEY = "betterPiano.fx.v1";
  const DEFAULTS = {
    rings: false, ringsAmt: 1,
    beams: false, beamsAmt: 1,
    aurora: false, auroraAmt: 1,
    stars: false, starsAmt: 1,
  };
  const cfg = Object.assign({}, DEFAULTS);

  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || "{}");
    if (saved && typeof saved === "object") {
      for (const k of Object.keys(DEFAULTS)) {
        if (typeof saved[k] === typeof DEFAULTS[k] && (typeof saved[k] !== "number" || isFinite(saved[k]))) cfg[k] = saved[k];
      }
    }
  } catch (e) { /* private mode etc.: keep defaults */ }

  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  function save() { try { localStorage.setItem(KEY, JSON.stringify(cfg)); } catch (e) {} }

  // ---- colours -------------------------------------------------------------------------------------------------
  const _rgbCache = new Map();
  function rgbOf(color) {
    if (typeof color !== "string") return [255, 255, 255];
    let c = _rgbCache.get(color);
    if (c) return c;
    if (typeof window._rgbOf === "function") c = window._rgbOf(color);   // script.js: hex / hsl() / rgb()
    else if (/^#[0-9a-f]{6}$/i.test(color)) c = [parseInt(color.slice(1, 3), 16), parseInt(color.slice(3, 5), 16), parseInt(color.slice(5, 7), 16)];
    else c = [255, 255, 255];
    if (_rgbCache.size > 300) _rgbCache.clear();
    _rgbCache.set(color, c);
    return c;
  }
  const rgba = (c, a) => "rgba(" + (c[0] | 0) + "," + (c[1] | 0) + "," + (c[2] | 0) + "," + clamp(a, 0, 1).toFixed(3) + ")";
  // keep a note colour vivid enough to glow when added on top of a dark scene
  function bright(c) {
    const m = Math.max(c[0], c[1], c[2], 1);
    const k = m < 170 ? 170 / m : 1;
    return [Math.min(255, c[0] * k), Math.min(255, c[1] * k), Math.min(255, c[2] * k)];
  }

  // ---- state ---------------------------------------------------------------------------------------------------
  let lastT = -1e9;
  let prevActive = new Set();
  let rings = [];
  const beams = new Map();                       // midi -> { lvl, x, w, color }
  let hitCount = 0;
  const palette = [[55, 249, 196], [91, 141, 239], [180, 107, 255]];   // aurora colours until notes are played
  const paletteTarget = palette.map((c) => c.slice());

  function reset() { rings = []; beams.clear(); prevActive = new Set(); hitCount = 0; }

  // small deterministic random generator (the starfield must be identical in every frame and every render)
  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const STARS = (function () {
    const rnd = mulberry32(20240607), out = [];
    for (let i = 0; i < 170; i++) {
      const depth = 0.25 + rnd() * 0.75;
      out.push({
        x: rnd(), y: Math.pow(rnd(), 1.35) * 0.97,            // denser towards the top
        r: (0.5 + rnd() * 1.5) * depth + 0.25, depth,
        sp: 0.6 + rnd() * 2.4, ph: rnd() * 6.2832,
        tint: rnd() < 0.18 ? [190, 215, 255] : (rnd() < 0.12 ? [255, 235, 200] : [255, 255, 255]),
      });
    }
    return out;
  })();

  // ---- background effects --------------------------------------------------------------------------------------
  function drawStars(ctx, W, H, curT, pianoY, rs, amt) {
    const boost = 1 + 0.35 * Math.min(1, hitCount / 4);          // the sky brightens while notes play
    ctx.globalCompositeOperation = "lighter";
    for (let i = 0; i < STARS.length; i++) {
      const s = STARS[i];
      const x = (((s.x + curT * 0.0035 * s.depth) % 1) + 1) % 1 * W;
      const y = s.y * pianoY * 0.96;
      const tw = 0.5 + 0.5 * Math.sin(curT * s.sp + s.ph);
      const a = clamp((0.25 + 0.75 * tw) * (0.35 + 0.65 * s.depth) * amt * boost, 0, 1);
      const r = s.r * rs;
      ctx.fillStyle = rgba(s.tint, a);
      ctx.beginPath(); ctx.arc(x, y, r, 0, 6.2832); ctx.fill();
      if (s.r > 1.45 && a > 0.45) {                              // a soft four-point glint on the bright ones
        ctx.strokeStyle = rgba(s.tint, a * 0.5);
        ctx.lineWidth = Math.max(0.5, rs * 0.7);
        const g = r * (3 + 2 * tw);
        ctx.beginPath(); ctx.moveTo(x - g, y); ctx.lineTo(x + g, y); ctx.moveTo(x, y - g); ctx.lineTo(x, y + g); ctx.stroke();
      }
    }
  }

  function drawAurora(ctx, W, H, curT, pianoY, rs, amt) {
    // follow the colours of the music, slowly
    for (let i = 0; i < 3; i++) {
      const p = palette[i], t = paletteTarget[i];
      p[0] += (t[0] - p[0]) * 0.02; p[1] += (t[1] - p[1]) * 0.02; p[2] += (t[2] - p[2]) * 0.02;
    }
    const top = 0, span = pianoY * 0.62, steps = 56;
    ctx.globalCompositeOperation = "lighter";
    for (let k = 0; k < 3; k++) {
      const col = bright(palette[k]);
      const f1 = 1.6 + k * 0.7, f2 = 3.1 + k * 0.9;
      const s1 = 0.11 + k * 0.045, s2 = 0.07 + k * 0.03, ph = k * 2.1;
      const base = top + span * (0.28 + 0.2 * k);
      const amp = span * (0.16 + 0.04 * k);
      const thick = span * (0.32 + 0.07 * k);
      const up = [], dn = [];
      for (let i = 0; i <= steps; i++) {
        const u = i / steps, x = u * W;
        const y = base + Math.sin(u * f1 * 6.2832 + curT * s1 * 6.2832 + ph) * amp + Math.sin(u * f2 * 6.2832 - curT * s2 * 6.2832) * amp * 0.45;
        const th = thick * (0.7 + 0.3 * Math.sin(u * 5 + curT * 0.13 + ph));
        up.push([x, y - th * 0.5]); dn.push([x, y + th * 0.5]);
      }
      const gy0 = base - amp * 1.6 - thick * 0.6, gy1 = base + amp * 1.6 + thick * 0.6;
      const g = ctx.createLinearGradient(0, gy0, 0, gy1);
      const a = 0.2 * amt * (0.8 + 0.2 * Math.sin(curT * 0.4 + k));
      g.addColorStop(0, rgba(col, 0));
      g.addColorStop(0.5, rgba(col, a));
      g.addColorStop(1, rgba(col, 0));
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.moveTo(up[0][0], up[0][1]);
      for (let i = 1; i < up.length; i++) ctx.lineTo(up[i][0], up[i][1]);
      for (let i = dn.length - 1; i >= 0; i--) ctx.lineTo(dn[i][0], dn[i][1]);
      ctx.closePath();
      ctx.fill();
    }
  }

  // ---- front effects ---------------------------------------------------------------------------------------------
  function drawBeams(ctx, W, H, dt, pianoY, rs, amt) {
    const rate = 1 - Math.exp(-Math.max(0, dt) * 22);
    const len = pianoY * 0.82;
    ctx.globalCompositeOperation = "lighter";
    for (const [midi, b] of beams) {
      b.lvl += ((b.on ? 1 : 0) - b.lvl) * rate;
      if (!b.on && b.lvl < 0.015) { beams.delete(midi); continue; }
      const c = bright(rgbOf(b.color));
      const flick = 0.88 + 0.12 * Math.sin(b.ph);
      const a = clamp(b.lvl * 0.5 * amt * flick, 0, 1);
      const wBeam = Math.max(b.w * 1.5, 8 * rs), cx = b.x + b.w / 2;
      const g = ctx.createLinearGradient(0, pianoY, 0, pianoY - len);
      g.addColorStop(0, rgba(c, a));
      g.addColorStop(0.18, rgba(c, a * 0.55));
      g.addColorStop(0.6, rgba(c, a * 0.16));
      g.addColorStop(1, rgba(c, 0));
      ctx.fillStyle = g;
      // slightly wider at the top, like light spreading out
      const tw = wBeam * 1.9;
      ctx.beginPath();
      ctx.moveTo(cx - wBeam / 2, pianoY); ctx.lineTo(cx + wBeam / 2, pianoY);
      ctx.lineTo(cx + tw / 2, pianoY - len); ctx.lineTo(cx - tw / 2, pianoY - len);
      ctx.closePath(); ctx.fill();
      // bright core
      const core = ctx.createLinearGradient(0, pianoY, 0, pianoY - len * 0.5);
      core.addColorStop(0, rgba([255, 255, 255], a * 0.55));
      core.addColorStop(1, rgba(c, 0));
      ctx.fillStyle = core;
      const cwid = Math.max(2 * rs, wBeam * 0.22);
      ctx.fillRect(cx - cwid / 2, pianoY - len * 0.5, cwid, len * 0.5);
    }
  }

  function drawRings(ctx, W, H, curT, pianoY, rs, amt) {
    ctx.globalCompositeOperation = "lighter";
    const LIFE = 0.85;
    for (let i = rings.length - 1; i >= 0; i--) {
      const r = rings[i];
      const age = curT - r.t;
      if (age < 0 || age > LIFE) { rings.splice(i, 1); continue; }     // finished, or the song was rewound
      const p = age / LIFE, e = 1 - Math.pow(1 - p, 2.2);                // fast start, slow end
      const c = bright(rgbOf(r.color));
      const rx = Math.max(r.w, 14 * rs) * (0.7 + e * 5.2 * (0.7 + 0.5 * r.vel));
      const ry = rx * 0.26;
      const fade = Math.pow(1 - p, 1.6) * amt * (0.55 + 0.45 * r.vel);
      ctx.lineWidth = Math.max(1, (1 - p) * 5.5 * rs);
      ctx.strokeStyle = rgba(c, fade);
      ctx.beginPath(); ctx.ellipse(r.cx, pianoY, rx, ry, 0, 0, 6.2832); ctx.stroke();
      ctx.lineWidth = Math.max(1, (1 - p) * 2 * rs);
      ctx.strokeStyle = rgba([255, 255, 255], fade * 0.6);
      ctx.beginPath(); ctx.ellipse(r.cx, pianoY, rx * 0.72, ry * 0.72, 0, 0, 6.2832); ctx.stroke();
    }
  }

  // ---- entry points used by script.js ---------------------------------------------------------------------------
  function anyOn() { return cfg.rings || cfg.beams || cfg.aurora || cfg.stars; }

  function back(ctx, W, H, curT, pianoY, rs) {
    if (!(cfg.aurora || cfg.stars)) return;
    ctx.save();
    ctx.globalAlpha = 1; ctx.shadowBlur = 0; ctx.shadowColor = "transparent";
    if (cfg.stars) drawStars(ctx, W, H, curT, pianoY, rs || 1, cfg.starsAmt);
    if (cfg.aurora) drawAurora(ctx, W, H, curT, pianoY, rs || 1, cfg.auroraAmt);
    ctx.restore();
  }

  // hits: [{ midi, x, w, color, velocity }] for every key that is down right now
  function front(ctx, W, H, curT, dt, pianoY, rs, hits) {
    hits = hits || [];
    hitCount = hits.length;
    rs = rs || 1;

    // song jumped (seek, loop, new file): forget the effects of the old position
    if (curT < lastT - 0.0005 || curT - lastT > 1.5) reset();
    lastT = curT;

    // feed the aurora palette with the colours currently played
    for (let i = 0; i < hits.length && i < 6; i++) {
      const h = hits[i];
      paletteTarget[h.midi % 3] = bright(rgbOf(h.color));
    }

    const now = new Set();
    for (const h of hits) {
      now.add(h.midi);
      const vel = clamp(h.velocity == null ? 1 : h.velocity, 0.15, 1);
      if (cfg.rings && !prevActive.has(h.midi)) {
        if (rings.length > 140) rings.shift();
        rings.push({ t: curT, cx: h.x + h.w / 2, w: h.w, color: h.color, vel });
      }
      if (cfg.beams) {
        let b = beams.get(h.midi);
        if (!b) { b = { lvl: 0, x: h.x, w: h.w, color: h.color, on: true, ph: h.midi * 1.7 }; beams.set(h.midi, b); }
        b.on = true; b.x = h.x; b.w = h.w; b.color = h.color;
        b.ph = h.midi * 1.7 + curT * 28;
      }
    }
    for (const [midi, b] of beams) if (!now.has(midi)) b.on = false;
    prevActive = now;

    if (!(cfg.rings || cfg.beams) && !rings.length && !beams.size) return;
    ctx.save();
    ctx.globalAlpha = 1; ctx.shadowBlur = 0; ctx.shadowColor = "transparent";
    if (cfg.beams) drawBeams(ctx, W, H, dt, pianoY, rs, cfg.beamsAmt);
    if (cfg.rings) drawRings(ctx, W, H, curT, pianoY, rs, cfg.ringsAmt);
    ctx.restore();
  }

  // ---- menu panel (ids live in player.html) -----------------------------------------------------------------------
  function bindUI() {
    const pairs = [["fxRings", "rings", "fxRingsAmt", "ringsAmt"], ["fxBeams", "beams", "fxBeamsAmt", "beamsAmt"],
                   ["fxAurora", "aurora", "fxAuroraAmt", "auroraAmt"], ["fxStars", "stars", "fxStarsAmt", "starsAmt"]];
    for (const [cid, ck, sid, sk] of pairs) {
      const c = document.getElementById(cid), s = document.getElementById(sid);
      if (c) { c.checked = !!cfg[ck]; c.addEventListener("change", () => { cfg[ck] = c.checked; if (!c.checked && ck === "rings") rings = []; save(); }); }
      if (s) { s.value = cfg[sk]; s.addEventListener("input", () => { const v = parseFloat(s.value); if (isFinite(v)) { cfg[sk] = clamp(v, 0.1, 3); save(); } }); }
    }
  }
  if (typeof document !== "undefined") {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", bindUI); else bindUI();
  }

  window.BPFX = { back, front, active: anyOn, config: cfg, reset };
})();
