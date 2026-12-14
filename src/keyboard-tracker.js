/*
 * keyboard-tracker.js - follows the four corners of a piano keyboard through a video, in plain JavaScript (no OpenCV, no WASM).
 * Used by the "Track automatically" button of the AR video overlay. DOM-free: it works on grey frames (Uint8Array), so it also runs in Node.
 *
 *   const tr = new KeyboardTrackerJS.Tracker(grey0, w, h, quad0);   // quad0 = [x0,y0,...,x3,y3] px: far-left, far-right, near-right, near-left
 *   const { quad, ok } = tr.step(grey1);                // call for every following frame (any steady rate, ~10 per second is plenty)
 *   const keys = KeyboardTrackerJS.postProcess(times, quads, w, h, { fps: 10 });   // -> [{ t, q: [8 numbers, 0..1] }] for the player
 *
 * Per step: Shi-Tomasi corners around the keyboard are followed with pyramidal Lucas-Kanade (forward-backward checked), RANSAC picks the
 * homography the keyboard moved with (points on hands are outliers), and it moves the four corners. Tracking from one frame to the
 * next drifts slowly, so trackVideo() tracks from EVERY keyframe the person marked, forwards AND backwards, and blends the two paths
 * between two keyframes: the drift of each is zero at its own end, and the blend is exact at both.
 * (Tracker also has an opt-in "anchor" that re-aligns to the first frame; on a keyboard, where every key looks like its neighbour, it
 * was not reliable enough in the ground-truth tests to be on by default.)
 */
(function (root) {
  'use strict';
  const EPS = 1e-12;

  // ---------------------------------------------------------------- linear algebra
  function solveLinear(A, b, n) {                       // Gaussian elimination, partial pivoting; A (n*n, row-major) and b are overwritten
    for (let c = 0; c < n; c++) {
      let p = c, best = Math.abs(A[c * n + c]);
      for (let r = c + 1; r < n; r++) { const v = Math.abs(A[r * n + c]); if (v > best) { best = v; p = r; } }
      if (best < EPS) return null;
      if (p !== c) {
        for (let k = 0; k < n; k++) { const t = A[c * n + k]; A[c * n + k] = A[p * n + k]; A[p * n + k] = t; }
        const t = b[c]; b[c] = b[p]; b[p] = t;
      }
      const d = A[c * n + c];
      for (let r = c + 1; r < n; r++) {
        const f = A[r * n + c] / d;
        if (f === 0) continue;
        for (let k = c; k < n; k++) A[r * n + k] -= f * A[c * n + k];
        b[r] -= f * b[c];
      }
    }
    for (let r = n - 1; r >= 0; r--) {
      let s = b[r];
      for (let k = r + 1; k < n; k++) s -= A[r * n + k] * b[k];
      b[r] = s / A[r * n + r];
    }
    return b;
  }

  // Homography (3x3 row-major, H[8] = 1) src -> dst by least squares over the points `idx` (or all), Hartley-normalised. 4 points = exact.
  function homographyLS(src, dst, idx) {
    const n = idx ? idx.length : src.length / 2;
    if (n < 4) return null;
    let scx = 0, scy = 0, dcx = 0, dcy = 0;
    for (let k = 0; k < n; k++) { const i = idx ? idx[k] : k; scx += src[2 * i]; scy += src[2 * i + 1]; dcx += dst[2 * i]; dcy += dst[2 * i + 1]; }
    scx /= n; scy /= n; dcx /= n; dcy /= n;
    let sd = 0, dd = 0;
    for (let k = 0; k < n; k++) {
      const i = idx ? idx[k] : k;
      sd += Math.hypot(src[2 * i] - scx, src[2 * i + 1] - scy); dd += Math.hypot(dst[2 * i] - dcx, dst[2 * i + 1] - dcy);
    }
    sd /= n; dd /= n;
    if (sd < EPS || dd < EPS) return null;
    const ss = Math.SQRT2 / sd, ds = Math.SQRT2 / dd;
    const AtA = new Float64Array(64), Atb = new Float64Array(8), r1 = new Float64Array(8), r2 = new Float64Array(8);
    for (let k = 0; k < n; k++) {
      const i = idx ? idx[k] : k;
      const x = (src[2 * i] - scx) * ss, y = (src[2 * i + 1] - scy) * ss, u = (dst[2 * i] - dcx) * ds, v = (dst[2 * i + 1] - dcy) * ds;
      r1[0] = x; r1[1] = y; r1[2] = 1; r1[3] = 0; r1[4] = 0; r1[5] = 0; r1[6] = -u * x; r1[7] = -u * y;
      r2[0] = 0; r2[1] = 0; r2[2] = 0; r2[3] = x; r2[4] = y; r2[5] = 1; r2[6] = -v * x; r2[7] = -v * y;
      for (let a = 0; a < 8; a++) {
        Atb[a] += r1[a] * u + r2[a] * v;
        for (let b = 0; b < 8; b++) AtA[a * 8 + b] += r1[a] * r1[b] + r2[a] * r2[b];
      }
    }
    const h = solveLinear(AtA, Atb, 8);
    if (!h) return null;
    // H = Td^-1 * Hn * Ts
    const Hn = [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
    const T1 = [ss, 0, -ss * scx, 0, ss, -ss * scy, 0, 0, 1];
    const T2 = [1 / ds, 0, dcx, 0, 1 / ds, dcy, 0, 0, 1];
    const H = mul3(T2, mul3(Hn, T1));
    if (Math.abs(H[8]) < EPS) return null;
    const s = 1 / H[8];
    for (let k = 0; k < 9; k++) H[k] *= s;
    return H;
  }
  function mul3(A, B) {
    const C = new Array(9);
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) C[r * 3 + c] = A[r * 3] * B[c] + A[r * 3 + 1] * B[3 + c] + A[r * 3 + 2] * B[6 + c];
    return C;
  }
  function applyH(H, x, y, out) {
    const w = H[6] * x + H[7] * y + H[8];
    out[0] = (H[0] * x + H[1] * y + H[2]) / w; out[1] = (H[3] * x + H[4] * y + H[5]) / w;
    return w;
  }
  function mapPoints(H, p) {
    const o = [0, 0], r = new Float64Array(p.length);
    for (let i = 0; i < p.length; i += 2) { applyH(H, p[i], p[i + 1], o); r[i] = o[0]; r[i + 1] = o[1]; }
    return r;
  }
  function mulberry32(a) {
    return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  }
  // RANSAC homography src -> dst (flat x,y arrays). Returns { H, count, ratio } or null.
  function ransacHomography(src, dst, thr, iters, seed) {
    const n = src.length / 2;
    if (n < 8) return null;
    const rnd = mulberry32(seed || 1), idx = [0, 0, 0, 0], o = [0, 0], thr2 = thr * thr;
    let best = null, bestCnt = 0;
    const count = (H, list) => {
      let c = 0;
      for (let i = 0; i < n; i++) {
        const w = applyH(H, src[2 * i], src[2 * i + 1], o);
        if (!(w > 1e-6)) continue;
        const ex = o[0] - dst[2 * i], ey = o[1] - dst[2 * i + 1];
        if (ex * ex + ey * ey < thr2) { c++; if (list) list.push(i); }
      }
      return c;
    };
    for (let it = 0; it < iters; it++) {
      for (let k = 0; k < 4; k++) { let v, ok; do { v = (rnd() * n) | 0; ok = true; for (let j = 0; j < k; j++) if (idx[j] === v) ok = false; } while (!ok); idx[k] = v; }
      const H = homographyLS(src, dst, idx);
      if (!H) continue;
      const c = count(H, null);
      if (c > bestCnt) { bestCnt = c; best = H; if (c > 0.95 * n) break; }
    }
    if (!best || bestCnt < 8) return null;
    let H = best, cnt = bestCnt;
    for (let r = 0; r < 3; r++) {                      // refit on all inliers
      const list = [];
      count(H, list);
      if (list.length < 8) break;
      const H2 = homographyLS(src, dst, list);
      if (!H2) break;
      H = H2;
    }
    cnt = count(H, null);
    return { H, count: cnt, ratio: cnt / n };
  }

  // ---------------------------------------------------------------- images
  function prepare(gray, w, h) {                       // Uint8Array -> Float32Array, 3x3 binomial blur (denoise a little)
    const N = w * h, a = new Float32Array(N), b = new Float32Array(N);
    for (let i = 0; i < N; i++) a[i] = gray[i];
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x, l = x > 0 ? i - 1 : i, r = x < w - 1 ? i + 1 : i;
      b[i] = (a[l] + 2 * a[i] + a[r]) * 0.25;
    }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x, u = y > 0 ? i - w : i, d = y < h - 1 ? i + w : i;
      a[i] = (b[u] + 2 * b[i] + b[d]) * 0.25;
    }
    return a;
  }
  function makePyr(I, w, h, levels) {                  // [{ w, h, I, Ix, Iy }] level 0 = full size
    const pyr = [];
    let cur = I, cw = w, ch = h;
    for (let l = 0; l <= levels; l++) {
      const Ix = new Float32Array(cw * ch), Iy = new Float32Array(cw * ch);
      for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
        const x0 = x > 0 ? x - 1 : x, x1 = x < cw - 1 ? x + 1 : x, y0 = y > 0 ? y - 1 : y, y1 = y < ch - 1 ? y + 1 : y;
        Ix[y * cw + x] = (cur[y * cw + x1] - cur[y * cw + x0]) / (x1 - x0 || 1);
        Iy[y * cw + x] = (cur[y1 * cw + x] - cur[y0 * cw + x]) / (y1 - y0 || 1);
      }
      pyr.push({ w: cw, h: ch, I: cur, Ix, Iy });
      if (l === levels || cw < 64 || ch < 64) break;
      const nw = cw >> 1, nh = ch >> 1, nxt = new Float32Array(nw * nh);
      for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) {
        const i = 2 * y * cw + 2 * x;
        nxt[y * nw + x] = (cur[i] + cur[i + 1] + cur[i + cw] + cur[i + cw + 1]) * 0.25;
      }
      cur = nxt; cw = nw; ch = nh;
    }
    return pyr;
  }
  function bil(a, w, h, x, y) {                        // bilinear sample, 0 <= x <= w-1, 0 <= y <= h-1
    const x0 = x | 0, y0 = y | 0, x1 = x0 < w - 1 ? x0 + 1 : x0, y1 = y0 < h - 1 ? y0 + 1 : y0, fx = x - x0, fy = y - y0;
    const p = a[y0 * w + x0], q = a[y0 * w + x1], r = a[y1 * w + x0], s = a[y1 * w + x1];
    return p + (q - p) * fx + (r - p) * fy + (p - q - r + s) * fx * fy;
  }
  function boxSum(src, w, h, r) {                      // (2r+1)^2 window sums
    const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      let s = 0;
      for (let x = 0; x < Math.min(r, w); x++) s += src[y * w + x];
      for (let x = 0; x < w; x++) {
        if (x + r < w) s += src[y * w + x + r];
        if (x - r - 1 >= 0) s -= src[y * w + x - r - 1];
        tmp[y * w + x] = s;
      }
    }
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let y = 0; y < Math.min(r, h); y++) s += tmp[y * w + x];
      for (let y = 0; y < h; y++) {
        if (y + r < h) s += tmp[(y + r) * w + x];
        if (y - r - 1 >= 0) s -= tmp[(y - r - 1) * w + x];
        out[y * w + x] = s;
      }
    }
    return out;
  }
  function polyMask(w, h, q, grow) {                   // filled convex quad, grown around its centre
    const cx = (q[0] + q[2] + q[4] + q[6]) / 4, cy = (q[1] + q[3] + q[5] + q[7]) / 4, p = new Float64Array(8);
    for (let i = 0; i < 4; i++) { p[2 * i] = cx + (q[2 * i] - cx) * grow; p[2 * i + 1] = cy + (q[2 * i + 1] - cy) * grow; }
    const m = new Uint8Array(w * h);
    let y0 = Math.max(0, Math.floor(Math.min(p[1], p[3], p[5], p[7]))), y1 = Math.min(h - 1, Math.ceil(Math.max(p[1], p[3], p[5], p[7])));
    for (let y = y0; y <= y1; y++) {
      const yc = y + 0.5;
      let lo = Infinity, hi = -Infinity;
      for (let e = 0; e < 4; e++) {
        const ax = p[2 * e], ay = p[2 * e + 1], bx = p[2 * ((e + 1) % 4)], by = p[2 * ((e + 1) % 4) + 1];
        if ((ay <= yc && yc < by) || (by <= yc && yc < ay)) { const x = ax + (yc - ay) * (bx - ax) / (by - ay); if (x < lo) lo = x; if (x > hi) hi = x; }
      }
      for (let x = Math.max(0, Math.ceil(lo)); x <= Math.min(w - 1, Math.floor(hi)); x++) m[y * w + x] = 1;
    }
    return m;
  }
  // Shi-Tomasi corners of pyramid level 0: Float32Array [x0, y0, x1, y1, ...]
  function goodFeatures(L, mask, maxN, quality, minDist) {
    const { w, h, Ix, Iy } = L, N = w * h, xx = new Float32Array(N), yy = new Float32Array(N), xy = new Float32Array(N);
    for (let i = 0; i < N; i++) { xx[i] = Ix[i] * Ix[i]; yy[i] = Iy[i] * Iy[i]; xy[i] = Ix[i] * Iy[i]; }
    const sxx = boxSum(xx, w, h, 2), syy = boxSum(yy, w, h, 2), sxy = boxSum(xy, w, h, 2), eig = new Float32Array(N);
    let mx = 0;
    for (let y = 3; y < h - 3; y++) for (let x = 3; x < w - 3; x++) {
      const i = y * w + x;
      if (mask && !mask[i]) continue;
      const a = sxx[i], c = syy[i], b = sxy[i], e = 0.5 * ((a + c) - Math.sqrt((a - c) * (a - c) + 4 * b * b));
      eig[i] = e; if (e > mx) mx = e;
    }
    const thr = quality * mx, cand = [];
    for (let y = 3; y < h - 3; y++) for (let x = 3; x < w - 3; x++) {
      const i = y * w + x, e = eig[i];
      if (e <= thr) continue;
      if (e >= eig[i - 1] && e >= eig[i + 1] && e >= eig[i - w] && e >= eig[i + w] && e >= eig[i - w - 1] && e >= eig[i - w + 1] && e >= eig[i + w - 1] && e >= eig[i + w + 1]) cand.push(i);
    }
    cand.sort((p, q) => eig[q] - eig[p]);
    const cell = Math.max(1, minDist), gw = Math.ceil(w / cell), gh = Math.ceil(h / cell), head = new Int32Array(gw * gh).fill(-1), next = new Int32Array(maxN), out = [];
    for (const i of cand) {
      if (out.length >= 2 * maxN) break;
      const x = i % w, y = (i / w) | 0, gx = (x / cell) | 0, gy = (y / cell) | 0;
      let ok = true;
      for (let yy2 = Math.max(0, gy - 1); yy2 <= Math.min(gh - 1, gy + 1) && ok; yy2++) for (let xx2 = Math.max(0, gx - 1); xx2 <= Math.min(gw - 1, gx + 1); xx2++) {
        for (let k = head[yy2 * gw + xx2]; k >= 0; k = next[k]) { const dx = out[2 * k] - x, dy = out[2 * k + 1] - y; if (dx * dx + dy * dy < minDist * minDist) { ok = false; break; } }
        if (!ok) break;
      }
      if (!ok) continue;
      const k = out.length / 2;
      out.push(x, y); next[k] = head[gy * gw + gx]; head[gy * gw + gx] = k;
    }
    return Float32Array.from(out);
  }

  // ---------------------------------------------------------------- Lucas-Kanade
  const _bufI = new Float32Array(2048), _bufX = new Float32Array(2048), _bufY = new Float32Array(2048), _lk = { dx: 0, dy: 0, err: 0 };
  function lkRefine(A, B, px, py, dx, dy, half, maxIter, eps, minEig) {
    const n = 2 * half + 1, x0 = px - half, y0 = py - half;
    if (x0 < 0 || y0 < 0 || x0 + n - 1 > A.w - 1 || y0 + n - 1 > A.h - 1) return false;
    let gxx = 0, gxy = 0, gyy = 0, k = 0;
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++, k++) {
      const X = x0 + i, Y = y0 + j, ix = bil(A.Ix, A.w, A.h, X, Y), iy = bil(A.Iy, A.w, A.h, X, Y);
      _bufI[k] = bil(A.I, A.w, A.h, X, Y); _bufX[k] = ix; _bufY[k] = iy;
      gxx += ix * ix; gxy += ix * iy; gyy += iy * iy;
    }
    const det = gxx * gyy - gxy * gxy, area = n * n;
    if (!(det > 1e-6) || 0.5 * ((gxx + gyy) - Math.sqrt((gxx - gyy) * (gxx - gyy) + 4 * gxy * gxy)) / area < minEig) return false;
    let ux = dx, uy = dy;
    for (let it = 0; it < maxIter; it++) {
      const X0 = px + ux - half, Y0 = py + uy - half;
      if (X0 < 0 || Y0 < 0 || X0 + n - 1 > B.w - 1 || Y0 + n - 1 > B.h - 1) return false;
      let bx = 0, by = 0;
      k = 0;
      for (let j = 0; j < n; j++) for (let i = 0; i < n; i++, k++) {
        const d = _bufI[k] - bil(B.I, B.w, B.h, X0 + i, Y0 + j);
        bx += d * _bufX[k]; by += d * _bufY[k];
      }
      const ddx = (gyy * bx - gxy * by) / det, ddy = (-gxy * bx + gxx * by) / det;
      ux += ddx; uy += ddy;
      if (ddx * ddx + ddy * ddy < eps * eps) break;
    }
    const XF = px + ux - half, YF = py + uy - half;                              // photometric error at the end position
    if (XF < 0 || YF < 0 || XF + n - 1 > B.w - 1 || YF + n - 1 > B.h - 1) return false;
    let sum = 0;
    k = 0;
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++, k++) sum += Math.abs(_bufI[k] - bil(B.I, B.w, B.h, XF + i, YF + j));
    _lk.dx = ux; _lk.dy = uy; _lk.err = sum / area;
    return true;
  }
  // track pts (flat) from pyramid A to pyramid B -> out (flat), st[i] = 1 when tracked
  function lkTrack(A, B, pts, out, st, o, errOut) {
    const n = pts.length / 2, L = Math.min(o.levels, A.length - 1, B.length - 1);
    for (let p = 0; p < n; p++) {
      let gx = 0, gy = 0, ok = true;
      for (let l = L; l >= 0; l--) {
        const s = 1 / (1 << l);
        if (!lkRefine(A[l], B[l], pts[2 * p] * s, pts[2 * p + 1] * s, gx, gy, o.half, o.maxIter, o.eps, o.minEig)) { ok = false; break; }
        gx = _lk.dx; gy = _lk.dy;
        if (l > 0) { gx *= 2; gy *= 2; }
        if (l === 0 && errOut) errOut[p] = _lk.err;
      }
      st[p] = ok ? 1 : 0;
      out[2 * p] = pts[2 * p] + (ok ? gx : 0); out[2 * p + 1] = pts[2 * p + 1] + (ok ? gy : 0);
    }
  }
  // current image -> rectified strip: dst(u, v) = src(Hcq(u, v))
  function warpToCanon(I, w, h, Hcq, cw, ch) {
    const out = new Float32Array(cw * ch), o = [0, 0];
    for (let v = 0; v < ch; v++) for (let u = 0; u < cw; u++) {
      if (!(applyH(Hcq, u, v, o) > 1e-9)) continue;
      const x = o[0], y = o[1];
      if (x >= 0 && y >= 0 && x <= w - 1 && y <= h - 1) out[v * cw + u] = bil(I, w, h, x, y);
    }
    return out;
  }

  // ---------------------------------------------------------------- geometry checks
  function quadArea(q) { let a = 0; for (let i = 0; i < 4; i++) { const j = (i + 1) % 4; a += q[2 * i] * q[2 * j + 1] - q[2 * j] * q[2 * i + 1]; } return Math.abs(a) / 2; }
  function isSane(q, refArea) {
    for (let i = 0; i < 8; i++) if (!isFinite(q[i])) return false;
    const a = quadArea(q);
    if (a < 0.15 * refArea || a > 6 * refArea) return false;
    let pos = 0, neg = 0;
    for (let i = 0; i < 4; i++) {
      const a1 = i, b1 = (i + 1) % 4, c1 = (i + 2) % 4;
      const cr = (q[2 * b1] - q[2 * a1]) * (q[2 * c1 + 1] - q[2 * b1 + 1]) - (q[2 * b1 + 1] - q[2 * a1 + 1]) * (q[2 * c1] - q[2 * b1]);
      if (cr > 0) pos++; else neg++;
    }
    return pos === 4 || neg === 4;
  }
  // A keyboard is a flat rectangle: whatever the camera does, its outline cannot become a wildly different trapezoid.
  // Without this, a tracker that drifts step by step ends up with a skewed / over-stretched quad (the overlay then looks distorted).
  function sideLens(q) { const d = (a, b) => Math.hypot(q[2 * a] - q[2 * b], q[2 * a + 1] - q[2 * b + 1]); return [d(0, 1), d(3, 2), d(0, 3), d(1, 2)]; }   // top, bottom, left, right
  function cornerAngle(q, i) {
    const p = (i + 3) % 4, n = (i + 1) % 4, ax = q[2 * p] - q[2 * i], ay = q[2 * p + 1] - q[2 * i + 1], bx = q[2 * n] - q[2 * i], by = q[2 * n + 1] - q[2 * i + 1];
    return Math.acos(Math.max(-1, Math.min(1, (ax * bx + ay * by) / Math.max(1e-9, Math.hypot(ax, ay) * Math.hypot(bx, by))))) * 180 / Math.PI;
  }
  function plausibleShape(q, ref) {
    const a = sideLens(q), b = sideLens(ref);
    for (let i = 0; i < 4; i++) { const r = a[i] / Math.max(1e-9, b[i]); if (!(r > 0.4 && r < 2.5)) return false; }
    const pt = (a[0] / a[1]) / (b[0] / b[1]), pl = (a[2] / a[3]) / (b[2] / b[3]);   // how much stronger the perspective got
    if (!(pt > 0.55 && pt < 1.8) || !(pl > 0.55 && pl < 1.8)) return false;
    for (let i = 0; i < 4; i++) { const d = cornerAngle(q, i) - cornerAngle(ref, i); if (Math.abs(d) > 32) return false; }
    return true;
  }
  // looser than plausibleShape: a real camera may change the perspective a lot, but the outline must stay a plausible keyboard
  function plausibleShapeLoose(q, ref) {
    const a = sideLens(q), b = sideLens(ref);
    for (let i = 0; i < 4; i++) { const r = a[i] / Math.max(1e-9, b[i]); if (!(r > 0.25 && r < 4)) return false; }
    const pt = (a[0] / a[1]) / (b[0] / b[1]), pl = (a[2] / a[3]) / (b[2] / b[3]);
    if (!(pt > 0.35 && pt < 2.8) || !(pl > 0.35 && pl < 2.8)) return false;
    for (let i = 0; i < 4; i++) { const d = cornerAngle(q, i) - cornerAngle(ref, i); if (Math.abs(d) > 50) return false; }
    return true;
  }
  function fitSimilarity(src, dst, idx) {               // least squares x' = a*x - b*y + tx, y' = b*x + a*y + ty
    const n = idx.length;
    if (n < 6) return null;
    let sx = 0, sy = 0, dx = 0, dy = 0;
    for (const i of idx) { sx += src[2 * i]; sy += src[2 * i + 1]; dx += dst[2 * i]; dy += dst[2 * i + 1]; }
    sx /= n; sy /= n; dx /= n; dy /= n;
    let num1 = 0, num2 = 0, den = 0;
    for (const i of idx) {
      const x = src[2 * i] - sx, y = src[2 * i + 1] - sy, u = dst[2 * i] - dx, v = dst[2 * i + 1] - dy;
      num1 += x * u + y * v; num2 += x * v - y * u; den += x * x + y * y;
    }
    if (den < 1e-9) return null;
    const a = num1 / den, b = num2 / den;
    return { a, b, tx: dx - (a * sx - b * sy), ty: dy - (b * sx + a * sy) };
  }
  function maxCornerDist(a, b) { let m = 0; for (let i = 0; i < 4; i++) m = Math.max(m, Math.hypot(a[2 * i] - b[2 * i], a[2 * i + 1] - b[2 * i + 1])); return m; }


  // ---------------------------------------------------------------- dense template alignment (no drift)
  // The straightened keyboard of the keyframe is the TEMPLATE. Every new frame is aligned to that same template with a full 8-parameter
  // homography (Lucas-Kanade on all template pixels, coarse to fine). It compares with the keyframe, not with the previous frame, so
  // errors cannot add up; it follows perspective changes; brightness is normalised (flicker, auto exposure); pixels that disagree
  // (hands, shadows) get weight 0 (Tukey), and pixels outside the picture are simply left out (keyboard partly out of frame).
  function buildTemplate(I0, w, h, quad, canonW) {
    const q = quad;
    const top = Math.hypot(q[2] - q[0], q[3] - q[1]), bot = Math.hypot(q[4] - q[6], q[5] - q[7]), lef = Math.hypot(q[6] - q[0], q[7] - q[1]), rig = Math.hypot(q[4] - q[2], q[5] - q[3]);
    const cw = Math.max(96, Math.min(canonW || 640, Math.round(0.5 * (top + bot)) || 640));
    const ch = Math.max(24, Math.min(300, Math.round(cw * 0.5 * (lef + rig) / Math.max(1, 0.5 * (top + bot)))));
    const canonQ = [0, 0, cw, 0, cw, ch, 0, ch];
    const Hcq = homographyLS(canonQ, q);
    if (!Hcq) return null;
    const T = new Float32Array(cw * ch), M = new Uint8Array(cw * ch), o = [0, 0];
    for (let v = 0; v < ch; v++) for (let u = 0; u < cw; u++) {
      if (!(applyH(Hcq, u, v, o) > 1e-9)) continue;
      if (o[0] >= 0 && o[1] >= 0 && o[0] <= w - 1 && o[1] <= h - 1) { T[v * cw + u] = bil(I0, w, h, o[0], o[1]); M[v * cw + u] = 1; }
    }
    const lv = [{ w: cw, h: ch, T, M }];
    for (let l = 1; l < 3; l++) {
      const p = lv[l - 1], nw = p.w >> 1, nh = p.h >> 1;
      if (nw < 24 || nh < 6) break;
      const nT = new Float32Array(nw * nh), nM = new Uint8Array(nw * nh);
      for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) {
        const i = 2 * y * p.w + 2 * x;
        if (p.M[i] && p.M[i + 1] && p.M[i + p.w] && p.M[i + p.w + 1]) { nM[y * nw + x] = 1; nT[y * nw + x] = (p.T[i] + p.T[i + 1] + p.T[i + p.w] + p.T[i + p.w + 1]) * 0.25; }
      }
      lv.push({ w: nw, h: nh, T: nT, M: nM });
    }
    return { cw, ch, canonQ, levels: lv };
  }
  // Returns { H (canonical -> image), valid, inl, rms } or null. H0: starting guess (canonical -> image), cur: makePyr of the frame.
  function alignTemplate(tpl, cur, H0) {
    let H = Array.from(H0);
    const cu = tpl.cw / 2, cv = tpl.ch / 2, sN = tpl.cw / 2;                 // normalised canonical coords (u-cu)/sN keep the 8 parameters comparable
    const N = [sN, 0, cu, 0, sN, cv, 0, 0, 1], Ni = [1 / sN, 0, -cu / sN, 0, 1 / sN, -cv / sN, 0, 0, 1];
    const nL = Math.min(tpl.levels.length, cur.length);
    let info = null;
    const A = new Float64Array(64), b = new Float64Array(8), J = new Float64Array(8);
    for (let l = nL - 1; l >= 0; l--) {
      const Tl = tpl.levels[l], C = cur[l], sc = 1 << l, off = (sc - 1) / 2, stride = l === 0 ? 3 : 1;
      const maxN = Math.ceil(Tl.w / stride) * Math.ceil(Tl.h / stride);
      const U = new Float32Array(maxN), V = new Float32Array(maxN), Tv = new Float32Array(maxN), Iv = new Float32Array(maxN), Gu = new Float32Array(maxN), Gv = new Float32Array(maxN), R = new Float32Array(maxN), Wt = new Float32Array(maxN);
      let tot = 0;
      for (let j = 0; j < Tl.h; j += stride) for (let i = 0; i < Tl.w; i += stride) if (Tl.M[j * Tl.w + i]) tot++;
      if (tot < 60) continue;
      const iters = l === 0 ? 5 : 8;
      for (let it = 0; it < iters; it++) {
        let n = 0;
        for (let j = 0; j < Tl.h; j += stride) for (let i = 0; i < Tl.w; i += stride) {
          const k = j * Tl.w + i;
          if (!Tl.M[k]) continue;
          const u = i * sc + off, v = j * sc + off;
          const w = H[6] * u + H[7] * v + H[8];
          if (!(w > 1e-6)) continue;
          const X = (H[0] * u + H[1] * v + H[2]) / w, Y = (H[3] * u + H[4] * v + H[5]) / w;
          const xl = (X - off) / sc, yl = (Y - off) / sc;
          if (xl < 1 || yl < 1 || xl > C.w - 2 || yl > C.h - 2) continue;
          const gx = bil(C.Ix, C.w, C.h, xl, yl) / sc, gy = bil(C.Iy, C.w, C.h, xl, yl) / sc;
          const dXu = (H[0] - X * H[6]) / w, dXv = (H[1] - X * H[7]) / w, dYu = (H[3] - Y * H[6]) / w, dYv = (H[4] - Y * H[7]) / w;
          U[n] = (u - cu) / sN; V[n] = (v - cv) / sN; Tv[n] = Tl.T[k]; Iv[n] = bil(C.I, C.w, C.h, xl, yl);
          Gu[n] = (gx * dXu + gy * dYu) * sN; Gv[n] = (gx * dXv + gy * dYv) * sN;   // d intensity / d normalised (u, v)
          n++;
        }
        if (n < 60) return null;
        let mT = 0, mI = 0;
        for (let k = 0; k < n; k++) { mT += Tv[k]; mI += Iv[k]; }
        mT /= n; mI /= n;
        let vT = 0, vI = 0;
        for (let k = 0; k < n; k++) { vT += (Tv[k] - mT) * (Tv[k] - mT); vI += (Iv[k] - mI) * (Iv[k] - mI); }
        const sT = Math.sqrt(vT / n) + 1e-3, sI = Math.sqrt(vI / n) + 1e-3;
        if (sT < 4 || sI < 4) return null;                                    // no texture: nothing to align with
        const ab = new Float32Array(n);
        for (let k = 0; k < n; k++) { R[k] = (Tv[k] - mT) / sT - (Iv[k] - mI) / sI; ab[k] = Math.abs(R[k]); }
        const hist = new Int32Array(401);                                      // median of |residual| from a histogram (a sort per iteration was the slow part)
        for (let k = 0; k < n; k++) hist[Math.min(400, (ab[k] * 100) | 0)]++;
        let acc = 0, med = 0;
        for (let k = 0; k <= 400; k++) { acc += hist[k]; if (acc >= n / 2) { med = (k + 0.5) / 100; break; } }
        const sig = Math.max(0.12, 1.4826 * med), cut = 2.8 * sig;
        let nin = 0, ss = 0;
        for (let k = 0; k < n; k++) {
          const e = ab[k] / cut;
          Wt[k] = e < 1 ? (1 - e * e) * (1 - e * e) : 0;
          if (e < 1) { nin++; ss += R[k] * R[k]; }
        }
        info = { valid: n / tot, inl: nin / n, rms: Math.sqrt(ss / Math.max(1, nin)) };
        A.fill(0); b.fill(0);
        const gs = 1 / sI;
        for (let k = 0; k < n; k++) {
          const wk = Wt[k];
          if (wk <= 0) continue;
          const u = U[k], v = V[k], gu = Gu[k] * gs, gv = Gv[k] * gs;
          J[0] = gu * u; J[1] = gv * u; J[2] = gu * v; J[3] = gv * v; J[4] = gu; J[5] = gv; J[6] = -(gu * u + gv * v) * u; J[7] = -(gu * u + gv * v) * v;
          const r = R[k] * wk;
          for (let p = 0; p < 8; p++) { b[p] += J[p] * r; const jp = J[p] * wk; for (let q = p; q < 8; q++) A[p * 8 + q] += jp * J[q]; }
        }
        for (let p = 0; p < 8; p++) for (let q = 0; q < p; q++) A[p * 8 + q] = A[q * 8 + p];
        let tr = 0; for (let p = 0; p < 8; p++) tr += A[p * 8 + p];
        for (let p = 0; p < 8; p++) A[p * 8 + p] += 0.02 * A[p * 8 + p] + 1e-4 * tr / 8 + 1e-9;   // damping: weakly determined directions stay put
        const d = solveLinear(Array.from(A), Array.from(b), 8);
        if (!d) return null;
        for (let p = 0; p < 8; p++) if (!isFinite(d[p])) return null;
        const mx = Math.max(Math.abs(d[4]), Math.abs(d[5])) * sN;             // translation in canonical px
        const lim = 0.2 * tpl.cw / (1 << l), f = mx > lim ? lim / mx : 1;
        const Wm = [1 + d[0] * f, d[2] * f, d[4] * f, d[1] * f, 1 + d[3] * f, d[5] * f, d[6] * f, d[7] * f, 1];
        const Hc = mul3(mul3(mul3(H, N), Wm), Ni), s9 = Hc[8] || 1;
        H = Hc.map(v => v / s9);
        let step = 0; for (let p = 0; p < 6; p++) step = Math.max(step, Math.abs(d[p] * f));
        if (step * sN < 0.05) break;
      }
    }
    return info ? { H, valid: info.valid, inl: info.inl, rms: info.rms } : null;
  }

  // ---------------------------------------------------------------- the tracker
  const FLOW = { levels: 3, half: 8, maxIter: 14, eps: 0.02, minEig: 0.02 };
  const ANCHOR_LK = { levels: 0, half: 7, maxIter: 30, eps: 0.01, minEig: 40 };   // minEig: gradient energy a window needs to be trackable at all (flat skin / noise has none)

  function Tracker(grey, w, h, quad, opts) {
    this.w = w; this.h = h;
    this.o = Object.assign({ anchorGate: 0.01, anchorGain: 0.5, anchorErr: 14, canonW: 800, seed: 1, maxStep: 0.10, model: 'similarity' }, opts || {});
    this.quad = Float64Array.from(quad);
    this.refQuad = Float64Array.from(quad);
    this.refArea = quadArea(this.quad);
    const q = this.quad, cw = this.o.canonW;
    const top = Math.hypot(q[2] - q[0], q[3] - q[1]), bot = Math.hypot(q[4] - q[6], q[5] - q[7]), lef = Math.hypot(q[6] - q[0], q[7] - q[1]), rig = Math.hypot(q[4] - q[2], q[5] - q[3]);
    this.cw = cw; this.ch = Math.max(48, Math.min(400, Math.round(cw * 0.5 * (lef + rig) / Math.max(1, 0.5 * (top + bot)))));
    this.canonQ = [0, 0, this.cw, 0, this.cw, this.ch, 0, this.ch];
    const I0 = prepare(grey, w, h);
    this.prev = makePyr(I0, w, h, FLOW.levels);
    const Hcq = this.o.anchor ? homographyLS(this.canonQ, this.quad) : null;           // the anchor (drift correction against the first frame) is opt-in
    this.tPyr = Hcq ? makePyr(warpToCanon(I0, w, h, Hcq, this.cw, this.ch), this.cw, this.ch, 0) : null;
    this.tFeat = this.tPyr ? goodFeatures(this.tPyr[0], null, 400, 0.005, 4) : new Float32Array(0);
    this.tpl = null;
    if (this.o.align !== false) { try { this.tpl = buildTemplate(I0, w, h, this.quad, 640); } catch (e) { console.warn('[KeyboardTracker] template alignment unavailable, using frame-to-frame tracking only:', e); } }
    this.lost = 0; this.agreement = 0; this.seed = this.o.seed; this.aligned = 0;
  }
  Tracker.prototype._flow = function (cur) {
    const mask = polyMask(this.w, this.h, this.quad, 1.3);
    const p0 = goodFeatures(this.prev[0], mask, 170, 0.008, 7), n = p0.length / 2;
    if (n < 12) return null;
    const p1 = new Float32Array(2 * n), st = new Uint8Array(n), pb = new Float32Array(2 * n), st2 = new Uint8Array(n);
    lkTrack(this.prev, cur, p0, p1, st, FLOW);
    lkTrack(cur, this.prev, p1, pb, st2, FLOW);
    const src = [], dst = [];
    for (let i = 0; i < n; i++) {
      if (!st[i] || !st2[i] || Math.hypot(p0[2 * i] - pb[2 * i], p0[2 * i + 1] - pb[2 * i + 1]) >= 0.8) continue;
      src.push(p0[2 * i], p0[2 * i + 1]); dst.push(p1[2 * i], p1[2 * i + 1]);
    }
    if (src.length < 20) return null;
    const r = ransacHomography(src, dst, 1.6, 200, this.seed++);
    if (!r || r.count < 10) return null;
    let q;
    if (this.o.model === 'homography') q = mapPoints(r.H, this.quad);
    else {
      // Default: a SIMILARITY (shift + rotation + uniform zoom) fitted to the points that agree with the homography.
      // A keyboard's keys are thin parallel lines, so the full 8-parameter homography is badly determined along the keys' depth
      // and drifts into shears / stretched trapezoids. A similarity cannot change the quad's shape, so the overlay never distorts.
      const inl = [], o2 = [0, 0];
      for (let i = 0; i < src.length / 2; i++) { applyH(r.H, src[2 * i], src[2 * i + 1], o2); if (Math.hypot(o2[0] - dst[2 * i], o2[1] - dst[2 * i + 1]) < 1.6) inl.push(i); }
      const sim = fitSimilarity(src, dst, inl);
      if (!sim) return null;
      q = new Float64Array(8);
      for (let i = 0; i < 4; i++) { const x = this.quad[2 * i], y = this.quad[2 * i + 1]; q[2 * i] = sim.a * x - sim.b * y + sim.tx; q[2 * i + 1] = sim.b * x + sim.a * y + sim.ty; }
    }
    if (!isSane(q, this.refArea) || !plausibleShape(q, this.refQuad)) return null;
    const diag = Math.hypot(this.quad[4] - this.quad[0], this.quad[5] - this.quad[1]);
    if (maxCornerDist(q, this.quad) > this.o.maxStep * diag * (1 + Math.min(this.lost, 6))) return null;          // a keyboard does not jump: hold the position instead
    return q;
  };
  Tracker.prototype._anchor = function (curI, q) {
    this.why = '';
    if (!this.tPyr || this.tFeat.length < 60) { this.why = 'few template features'; return null; }
    const Hcq = homographyLS(this.canonQ, q);
    if (!Hcq) { this.why = 'degenerate quad'; return null; }
    const cPyr = makePyr(warpToCanon(curI, this.w, this.h, Hcq, this.cw, this.ch), this.cw, this.ch, 0), n = this.tFeat.length / 2;
    const p1 = new Float32Array(2 * n), st = new Uint8Array(n), pb = new Float32Array(2 * n), st2 = new Uint8Array(n), er = new Float32Array(n);
    lkTrack(this.tPyr, cPyr, this.tFeat, p1, st, ANCHOR_LK, er);
    lkTrack(cPyr, this.tPyr, p1, pb, st2, ANCHOR_LK);
    // A real drift correction is small: matches that moved further than ~1.5x the allowed correction are hands or mismatches, drop them first
    const diag = Math.hypot(q[4] - q[0], q[5] - q[1]), maxDisp = 1.5 * this.o.anchorGate * diag * (this.cw / Math.max(1, Math.hypot(this.canonQ[4], this.canonQ[5])));
    const src = [], dst = [];
    let tracked = 0;
    for (let i = 0; i < n; i++) {
      if (!st[i] || !st2[i] || er[i] > this.o.anchorErr || Math.hypot(this.tFeat[2 * i] - pb[2 * i], this.tFeat[2 * i + 1] - pb[2 * i + 1]) >= 0.4) continue;
      tracked++;
      if (Math.hypot(p1[2 * i] - this.tFeat[2 * i], p1[2 * i + 1] - this.tFeat[2 * i + 1]) > maxDisp) continue;
      src.push(this.tFeat[2 * i], this.tFeat[2 * i + 1]); dst.push(p1[2 * i], p1[2 * i + 1]);
    }
    if (src.length < 30) { this.why = 'tracked ' + src.length + '/' + tracked; return null; }
    const r = ransacHomography(src, dst, 1.0, 300, this.seed++);
    this.agreement = r ? r.ratio : 0;
    if (!r || r.count < 30 || r.ratio < 0.7) { this.why = 'agree ' + (r ? r.count + '/' + src.length : 'none'); return null; }   // too few key features agree (hands over the keys, a flash)
    {                                                                                // the agreeing features must spread over the keyboard, or the homography is not determined
      let lo = Infinity, hi = -Infinity;
      const o = [0, 0];
      for (let i = 0; i < src.length / 2; i++) { applyH(r.H, src[2 * i], src[2 * i + 1], o); if (Math.hypot(o[0] - dst[2 * i], o[1] - dst[2 * i + 1]) < 1.0) { if (src[2 * i] < lo) lo = src[2 * i]; if (src[2 * i] > hi) hi = src[2 * i]; } }
      if (hi - lo < 0.5 * this.cw) { this.why = 'narrow ' + ((hi - lo) / this.cw).toFixed(2); return null; }
    }
    const qn = mapPoints(Hcq, mapPoints(r.H, this.canonQ));
    if (!isSane(qn, this.refArea) || !plausibleShape(qn, this.refQuad) || maxCornerDist(qn, q) > this.o.anchorGate * diag) { this.why = 'gate ' + maxCornerDist(qn, q).toFixed(1); return null; }   // bigger than ~half a key: not a correction
    return qn;
  };
  // one more frame (grey Uint8Array w*h). Returns { quad: Float64Array(8), ok } - ok = false when the position is only held
  Tracker.prototype.step = function (grey) {
    const I = prepare(grey, this.w, this.h), cur = makePyr(I, this.w, this.h, FLOW.levels);
    let q = this._flow(cur), got = q !== null;
    if (!q) q = this.quad;
    const a = this.o.anchor ? this._anchor(I, q) : null;
    if (a) { const g = this.o.anchorGain; q = Float64Array.from(q, (v, i) => v + (a[i] - v) * g); got = true; }
    this.why = '';
    if (this.tpl) {                                                                  // drift-free refinement against the keyframe's keyboard
      let H0 = null, r = null;
      try { H0 = homographyLS(this.tpl.canonQ, q); r = H0 ? alignTemplate(this.tpl, cur, H0) : null; }
      catch (e) { if (!this._warned) { this._warned = true; console.warn('[KeyboardTracker] alignment error (falling back to frame-to-frame):', e); } r = null; }
      if (r && r.valid >= 0.25 && r.inl >= 0.4 && r.rms < 0.9) {
        const qa = mapPoints(r.H, this.tpl.canonQ), diag = Math.hypot(this.refQuad[4] - this.refQuad[0], this.refQuad[5] - this.refQuad[1]);
        if (isSane(qa, this.refArea) && plausibleShapeLoose(qa, this.refQuad) && maxCornerDist(qa, q) < this.o.maxStep * diag * (1 + Math.min(this.lost, 6))) {
          q = qa; got = true; this.aligned++;
        } else this.why = 'align rejected (shape/jump)';
      } else this.why = r ? ('align weak v' + r.valid.toFixed(2) + ' i' + r.inl.toFixed(2) + ' r' + r.rms.toFixed(2)) : 'align failed';
    }
    this.lost = got ? 0 : this.lost + 1;
    this.quad = Float64Array.from(q);
    this.prev = cur;
    return { quad: this.quad.slice(), ok: got };
  };

  // ---------------------------------------------------------------- smoothing + keyframe reduction
  // times: seconds (ascending); quads: array of flat 8 px; returns [{ t, q: [8 numbers 0..1] }]
  function postProcess(times, quads, w, h, o) {
    o = o || {};
    o = { fps: o.fps || 10, smooth: o.smooth != null ? o.smooth : 0.12, tol: o.tol != null ? o.tol : 0.6 };   // (Object.assign would let an undefined override a default)
    const n = times.length;
    if (!n) return [];
    const P = quads.map(q => Array.from(q));
    const sm = P.map(r => r.slice());
    if (o.smooth > 0 && n >= 3) {
      const sig = o.smooth * o.fps, R = Math.ceil(3 * sig), k = [];
      let ks = 0;
      for (let i = -R; i <= R; i++) { const v = Math.exp(-0.5 * (i / sig) * (i / sig)); k.push(v); ks += v; }
      for (let j = 0; j < 8; j++) for (let i = 0; i < n; i++) {
        let s = 0;
        for (let d = -R; d <= R; d++) {
          let m = i + d, v;
          if (m < 0) v = 2 * P[0][j] - P[Math.min(n - 1, -m)][j];                  // odd reflection keeps a linear trend at the ends
          else if (m > n - 1) v = 2 * P[n - 1][j] - P[Math.max(0, 2 * (n - 1) - m)][j];
          else v = P[m][j];
          s += k[d + R] * v;
        }
        sm[i][j] = s / ks;
      }
    }
    const sc = [w, h, w, h, w, h, w, h], keep = new Set([0, n - 1]), stack = [[0, n - 1]];
    while (stack.length) {                                                          // time-series Douglas-Peucker
      const [i, j] = stack.pop();
      if (j - i < 2) continue;
      let worst = 0, wk = -1;
      for (let m = i + 1; m < j; m++) {
        const f = (times[m] - times[i]) / Math.max(1e-9, times[j] - times[i]);
        let e = 0;
        for (let c = 0; c < 8; c++) e = Math.max(e, Math.abs(sm[m][c] - (sm[i][c] + (sm[j][c] - sm[i][c]) * f)));
        if (e > worst) { worst = e; wk = m; }
      }
      if (wk >= 0 && worst > o.tol) { keep.add(wk); stack.push([i, wk], [wk, j]); }
    }
    return Array.from(keep).sort((a, b) => a - b).map(i => ({ t: Math.round(times[i] * 1000) / 1000, q: sm[i].map((v, c) => Math.round(v / sc[c] * 1e5) / 1e5) }));
  }

  // ---------------------------------------------------------------- whole video
  // getFrame(t) -> Promise<Uint8Array w*h grey> ; keys = [{ t, q: [8 px numbers] }] marked by the person (at least one), sorted by t
  // Returns { keys: [{ t, q: [8 numbers 0..1] }], steps, held }. onProgress(done, total); isCancelled() -> true stops (returns null).
  async function trackVideo(o) {
    const { getFrame, w, h, duration } = o, fps = o.fps || 10, dt = 1 / fps, keys = o.keys.slice().sort((a, b) => a.t - b.t);
    const total = Math.max(1, Math.round(duration * fps) + keys.length);
    let done = 0, held = 0;
    const tick = () => { done++; if (o.onProgress) o.onProgress(done, total); return o.isCancelled && o.isCancelled(); };
    // one run from keyframe k toward tEnd (dir = +1 / -1): [{ t, q }] including the keyframe itself
    async function run(k, tEnd, dir) {
      const out = [{ t: k.t, q: Float64Array.from(k.q) }];
      if ((tEnd - k.t) * dir < dt * 0.5) return out;
      const f0 = await getFrame(k.t);
      if (!f0) return out;
      const tr = new Tracker(f0, w, h, k.q, o.trackerOpts);
      for (let j = 1; ; j++) {
        let t = k.t + dir * j * dt;
        const last = (tEnd - t) * dir < dt * 0.5;                  // the end of the stretch: land exactly on tEnd
        if ((tEnd - t) * dir < 0) t = tEnd;
        const f = await getFrame(t);
        if (f) { const r = tr.step(f); out.push({ t, q: r.quad }); if (!r.ok) held++; }
        if (tick()) return null;
        if (last || (tEnd - t) * dir <= 0) break;
      }
      return out;
    }
    const at = (run1, t) => {                                      // linear interpolation of a run (any direction)
      const a = run1.slice().sort((x, y) => x.t - y.t);
      if (t <= a[0].t) return a[0].q;
      if (t >= a[a.length - 1].t) return a[a.length - 1].q;
      let lo = 0, hi = a.length - 1;
      while (hi - lo > 1) { const m = (lo + hi) >> 1; if (a[m].t <= t) lo = m; else hi = m; }
      const f = (t - a[lo].t) / Math.max(1e-9, a[hi].t - a[lo].t);
      return Float64Array.from(a[lo].q, (v, i) => v + (a[hi].q[i] - v) * f);
    };
    const T = [], Q = [];
    const push = (t, q) => { T.push(t); Q.push(q); };
    const first = keys[0], last = keys[keys.length - 1];
    if (first.t > dt * 0.5) {                                      // before the first keyframe: backwards only
      const r = await run(first, 0, -1);
      if (!r) return null;
      r.sort((x, y) => x.t - y.t).forEach(p => { if (p.t < first.t - 1e-6) push(p.t, p.q); });
    }
    for (let i = 0; i < keys.length; i++) {
      const A = keys[i], B = keys[i + 1];
      if (!B) {                                                    // after the last keyframe: forwards only
        const r = await run(A, duration, +1);
        if (!r) return null;
        r.forEach(p => push(p.t, p.q));
        break;
      }
      const F = await run(A, B.t, +1), Bk = await run(B, A.t, -1);
      if (!F || !Bk) return null;
      F.forEach(p => {
        if (p.t >= B.t - 1e-6) return;                             // B itself is pushed by the next segment
        const wgt = (p.t - A.t) / Math.max(1e-9, B.t - A.t), qb = at(Bk, p.t);
        push(p.t, Float64Array.from(p.q, (v, c) => v * (1 - wgt) + qb[c] * wgt));
      });
    }
    if (keys.length > 1 || first.t > dt * 0.5) { if (!T.length || T[T.length - 1] < last.t - 1e-6) push(last.t, Float64Array.from(last.q)); }
    // order and drop duplicates
    const idx = T.map((_, i) => i).sort((a, b) => T[a] - T[b]);
    const Ts = [], Qs = [];
    for (const i of idx) { if (Ts.length && T[i] - Ts[Ts.length - 1] < 1e-6) continue; Ts.push(T[i]); Qs.push(Q[i]); }
    return { keys: postProcess(Ts, Qs, w, h, { fps, smooth: o.smooth, tol: o.tol }), steps: Ts.length, held };
  }


  // ---------------------------------------------------------------- key-pattern detector (works with a PARTLY visible keyboard)
  // The marked quad is the part of the keyboard that is in the picture. The picture is straightened (quad -> strip) and the black keys are
  // searched as a 2-3-2-3 pattern: a grid with white-key width u and the left edge of a C at a, black keys at a + u*(1,2,4,5,6) + 7u*m,
  // no black key at (0,3) + 7u*m. This says which keys of the keyboard the quad covers, whatever part of it is cut off by the frame.
  // Returns { span, cOffset, score } or null.  span = how many white keys the quad is wide; cOffset (0..7) = distance, in white keys,
  // from the quad's left edge to the next C (its left edge).
  function detectLayoutBand(grey, w, h, quad, bandA, bandB) {
    const cw = 1200, ch = 240;
    const Hcq = homographyLS([0, 0, cw, 0, cw, ch, 0, ch], quad);
    if (!Hcq) return null;
    const I = new Float32Array(w * h);
    for (let i = 0; i < I.length; i++) I[i] = grey[i];
    const strip = warpToCanon(I, w, h, Hcq, cw, ch);
    const prof = new Float32Array(cw), ok = new Uint8Array(cw);
    const v0 = Math.round(ch * bandA), v1 = Math.round(ch * bandB);       // the band of rows that is read
    for (let x = 0; x < cw; x++) {
      let s = 0, n = 0;
      for (let y = v0; y < v1; y++) { const v = strip[y * cw + x]; if (v > 0) { s += v; n++; } }   // 0 = outside the picture
      if (n > 0.6 * (v1 - v0)) { prof[x] = s / n; ok[x] = 1; }
    }
    const sorted = Array.from(prof).filter((_, i) => ok[i]).sort((p, q) => p - q);
    if (sorted.length < cw * 0.5) return null;
    const lo = sorted[Math.floor(sorted.length * 0.08)], hi = sorted[Math.floor(sorted.length * 0.92)];
    if (hi - lo < 25) return null;                                                 // no contrast: nothing to read
    const dark = new Float32Array(cw + 1), cnt = new Int32Array(cw + 1);           // prefix sums of darkness 0..1 and of valid columns
    for (let x = 0; x < cw; x++) {
      const d = ok[x] ? Math.max(0, Math.min(1, (hi - prof[x]) / (hi - lo))) : 0;
      dark[x + 1] = dark[x] + d; cnt[x + 1] = cnt[x] + ok[x];
    }
    const mean = (x0, x1) => {                                                     // mean darkness over [x0, x1], null if (mostly) outside
      const a = Math.max(0, Math.round(x0)), b = Math.min(cw, Math.round(x1));
      if (x0 < -1 || x1 > cw + 1 || b - a < 2 || cnt[b] - cnt[a] < 0.8 * (b - a)) return null;
      return (dark[b] - dark[a]) / (b - a);
    };
    const BLACK = [1, 2, 4, 5, 6], NONE = [0, 3];
    let best = null;
    for (let u = cw / 60; u <= cw / 6; u *= 1.008) {
      for (let a = 0; a < 7 * u; a += u / 12) {
        let sb = 0, nb = 0, sn = 0, nn = 0, sw = 0, nw = 0;
        for (let m = -1; a + 7 * u * m < cw + 7 * u; m++) {
          const o = a + 7 * u * m;
          for (const k of BLACK) { const r = mean(o + u * k - 0.2 * u, o + u * k + 0.2 * u); if (r !== null) { sb += r; nb++; } }
          for (const k of NONE) { const r = mean(o + u * k - 0.2 * u, o + u * k + 0.2 * u); if (r !== null) { sn += r; nn++; } }
          for (let k = 0; k < 7; k++) { const r = mean(o + u * (k + 0.5) - 0.12 * u, o + u * (k + 0.5) + 0.12 * u); if (r !== null) { sw += r; nw++; } }
        }
        if (nb < 4 || nn < 1 || nw < 6) continue;
        const sc = sb / nb - 0.8 * (sn / nn) - 0.5 * (sw / nw);
        if (!best || sc > best.score) best = { score: sc, u, a };
      }
    }
    if (!best || best.score < 0.5 || cw / best.u < 6.5) return null;     // a weak reading is worse than none
    return { span: cw / best.u, cOffset: best.a / best.u, score: best.score };
  }


  // ---------------------------------------------------------------- key-line vanishing point (fixes the sides of a roughly marked quad)
  // The keys' edges, black keys and gaps are all parallel in 3-D, so in the picture they meet in one point (the vanishing point). A quad whose
  // left/right sides run along the frame border instead of along that "fan" has the wrong geometry: the notes then do not line up with the keys.
  // estimateKeyVP() reads the orientation of those lines inside the marked quad and finds their meeting point; fixQuadSides() then moves the two
  // FRONT corners so that the quad's sides pass through it (back corners and the front edge line stay as marked).
  function estimateKeyVP(grey, w, h, q) {
    const lines = [];
    const gx = (x, y) => grey[y * w + x + 1] - grey[y * w + x - 1], gy = (x, y) => grey[(y + 1) * w + x] - grey[(y - 1) * w + x];
    const win = Math.max(14, Math.round(w * 0.022));
    const lerp = (a, b, t) => a + (b - a) * t;
    for (let x0 = win + 1; x0 < w - win - 1; x0 += Math.max(6, win >> 1)) {
      const s = x0 / (w - 1);                                                      // position along the quad (using the picture width as the guide)
      const yb = lerp(q[1], q[3], s) , yf = lerp(q[7], q[5], s);                   // back / front edge at this x
      const y0 = Math.round(yb + 0.15 * (yf - yb)), y1 = Math.round(yf - 0.1 * (yf - yb));
      if (y1 - y0 < 12 || y0 < 1 || y1 > h - 2) continue;
      let jxx = 0, jyy = 0, jxy = 0;
      for (let y = y0; y < y1; y += 2) for (let x = x0 - win; x < x0 + win; x += 2) {
        const a = gx(x, y), b = gy(x, y); jxx += a * a; jyy += b * b; jxy += a * b;
      }
      const tot = jxx + jyy; if (tot < 1e-3) continue;
      const coh = Math.hypot(jxx - jyy, 2 * jxy) / tot;
      if (coh < 0.25) continue;
      const phi = 0.5 * Math.atan2(2 * jxy, jxx - jyy);
      lines.push({ x: x0, y: (y0 + y1) / 2, dx: -Math.sin(phi), dy: Math.cos(phi), c: coh });
    }
    if (lines.length < 8) return null;
    const inter = (a, b) => {
      const det = a.dx * -b.dy - -b.dx * a.dy;
      if (Math.abs(det) < 1e-3) return null;
      const rx = b.x - a.x, ry = b.y - a.y, t = (rx * -b.dy - -b.dx * ry) / det;
      return [a.x + t * a.dx, a.y + t * a.dy];
    };
    const sc = (vp) => {
      let s = 0;
      for (const l of lines) {
        let vx = vp[0] - l.x, vy = vp[1] - l.y; const n = Math.hypot(vx, vy) || 1; vx /= n; vy /= n;
        if (Math.acos(Math.min(1, Math.abs(vx * l.dx + vy * l.dy))) * 57.2958 < 6) s += l.c;
      }
      return s;
    };
    const rnd = mulberry32(7);
    let best = null;
    for (let it = 0; it < 500; it++) {
      const i = Math.floor(rnd() * lines.length), j = Math.floor(rnd() * lines.length);
      if (i === j) continue;
      const vp = inter(lines[i], lines[j]);
      if (!vp || !isFinite(vp[0]) || !isFinite(vp[1]) || Math.abs(vp[0]) > 40 * w || Math.abs(vp[1]) > 40 * w) continue;
      const s = sc(vp);
      if (!best || s > best.s) best = { vp, s };
    }
    const all = lines.reduce((a, l) => a + l.c, 0);
    if (!best || best.s < 0.45 * all) return null;
    return { vx: best.vp[0], vy: best.vp[1], support: best.s / all };
  }
  // q = [backLeft, backRight, frontRight, frontLeft] (x,y each). Returns a new quad or null.
  function fixQuadSides(q, vp) {
    if (!vp) return null;
    const A = [q[0], q[1]], B = [q[2], q[3]], C = [q[4], q[5]], D = [q[6], q[7]], V = [vp.vx, vp.vy];
    const meet = (p, d, r, s2) => {                                                 // line p->d  x  line r->s2
      const d1x = d[0] - p[0], d1y = d[1] - p[1], d2x = s2[0] - r[0], d2y = s2[1] - r[1];
      const det = d1x * -d2y - -d2x * d1y;
      if (Math.abs(det) < 1e-9) return null;
      const t = ((r[0] - p[0]) * -d2y - -d2x * (r[1] - p[1])) / det;
      return [p[0] + t * d1x, p[1] + t * d1y];
    };
    const D2 = meet(A, V, D, C), C2 = meet(B, V, D, C);
    if (!D2 || !C2) return null;
    const out = [A[0], A[1], B[0], B[1], C2[0], C2[1], D2[0], D2[1]];
    return out.every(isFinite) ? out : null;
  }


  // Tries the quad as marked and with its sides fixed through the keys' vanishing point, and several bands of rows (the black keys' tips
  // against the white keys between them read best; the far end of the keys is dark on both). The best reading wins.
  function detectLayout(grey, w, h, quad) {
    const quads = [Array.from(quad)];
    try { const vp = estimateKeyVP(grey, w, h, quad), fx = vp && fixQuadSides(quad, vp); if (fx) quads.push(fx); } catch (e) {}
    let best = null;
    for (let qi = 0; qi < quads.length; qi++) {
      for (const [a, b] of [[0.10, 0.45], [0.30, 0.55], [0.50, 0.72], [0.60, 0.78]]) {
        const r = detectLayoutBand(grey, w, h, quads[qi], a, b);
        if (r && (!best || r.score > best.score)) { best = r; best.quad = quads[qi]; best.fixed = qi > 0; }
      }
    }
    return best;
  }

  const api = { Tracker, postProcess, trackVideo, homographyLS, ransacHomography, detectLayout, estimateKeyVP, fixQuadSides };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.KeyboardTrackerJS = api;
})(typeof window !== 'undefined' ? window : globalThis);
