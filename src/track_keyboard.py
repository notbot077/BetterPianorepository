#!/usr/bin/env python3
"""
Automatic keyboard tracking for the "Overlay notes on my video (AR)" mode of the player.

You mark the four corners of the keyboard ONCE (or give them on the command line); this script follows them through the whole
video, so the notes stay glued to the real keys when the camera moves, zooms or shakes. The result is a small JSON file that
the player loads with  "Load auto-tracking (.json)".

How it works (OpenCV, no GPU, no model download)
  1. every step (default 10 fps) good corner points are picked around the keyboard and followed with pyramidal Lucas-Kanade
     optical flow; forward-backward checking + RANSAC throw away points on moving hands and bad matches, the rest gives the
     frame-to-frame homography, which moves the four corners;
  2. that alone drifts, so the keyboard is also re-anchored to the FIRST frame: distinctive features (SIFT) of the keys and of what
     surrounds them are matched with a ratio test + RANSAC. If too few agree (hands covering the keys, a flash) or the result
     disagrees with the flow, the step is kept from flow only;
  3. the corner paths are smoothed a little and reduced to as few keyframes as needed (a static camera gives just 2).

Install:   pip install opencv-python numpy
Usage:     python track_keyboard.py --video clip.mp4 --pick                 (a window opens: click the 4 corners, Enter)
           python track_keyboard.py --video clip.mp4 --corners 430 520 1500 540 1760 900 260 880
           python track_keyboard.py --video clip.mp4 --preview clip_tracked.mp4     (re-uses the saved corners; writes a check video)
  The 4 corners are the white keys' rectangle in this order: FAR-left, FAR-right, NEAR-right, NEAR-left
  (far = the edge next to the black keys' back / the fallboard, near = the edge at the player; left = lowest key).
  --t0 SECONDS     the moment in the video where the corners are given (default 0). Tracking runs forward AND backward from it.
  --rect x0 y0 x1 y1   a plain rectangle instead (also read automatically from clip.keyboard.json made by video_to_pig.py).
  --fps 10         tracking rate.   --smooth 0.12  seconds of smoothing.   --tol 0.6  keyframe reduction tolerance in pixels.
  --out FILE       default <video>.keyboard_track.json

In the player: Background -> Video -> your video, tick "Overlay notes on my video (AR)", then "Load auto-tracking (.json)".
"""
import argparse
import json
import math
import os
import sys

import cv2
import numpy as np

NEAR_CORNER_HINT = "far-left, far-right, near-right, near-left"


# ----------------------------------------------------------------------------- helpers

def poly_mask(shape, quad, grow=1.3):
    """Filled mask of the keyboard quad, grown around its centre (so the piano body / edges around the keys help the tracking)."""
    c = quad.mean(axis=0)
    q = (c + (quad - c) * grow).astype(np.int32)
    m = np.zeros(shape[:2], np.uint8)
    cv2.fillConvexPoly(m, q, 255)
    return m


def is_sane(q, ref_area):
    """Convex, not flipped, and not wildly bigger / smaller than the first frame."""
    q = np.asarray(q, np.float32).reshape(4, 2)
    if not np.all(np.isfinite(q)):
        return False
    area = cv2.contourArea(q)
    if area < 0.25 * ref_area or area > 4.0 * ref_area:
        return False
    cr = []
    for i in range(4):
        a, b, c = q[i], q[(i + 1) % 4], q[(i + 2) % 4]
        cr.append((b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]))
    return all(v > 0 for v in cr) or all(v < 0 for v in cr)


def warp_pts(H, pts):
    return cv2.perspectiveTransform(np.asarray(pts, np.float64).reshape(-1, 1, 2), np.asarray(H, np.float64)).reshape(-1, 2)


# ----------------------------------------------------------------------------- the tracker

class KeyboardTracker:
    def __init__(self, ref_gray, quad, min_cc=0.5):
        self.prev = ref_gray
        self.quad = np.asarray(quad, np.float64).reshape(4, 2)
        self.ref_area = float(cv2.contourArea(self.quad.astype(np.float32)))
        self.min_cc = min_cc
        self.ref_quad = self.quad.copy()
        self.anchor_jump = 0.02                          # largest disagreement (fraction of the keyboard diagonal) between anchor and flow
        if hasattr(cv2, "SIFT_create"):
            self.det = cv2.SIFT_create(nfeatures=2500)
            self.bf = cv2.BFMatcher(cv2.NORM_L2)
        else:
            self.det = cv2.AKAZE_create()
            self.bf = cv2.BFMatcher(cv2.NORM_HAMMING)
        kp, self.ref_des = self.det.detectAndCompute(ref_gray, poly_mask(ref_gray.shape, self.quad, 1.6))
        self.ref_pts = [k.pt for k in kp]
        self.lost = 0
        self.last_cc = 1.0

    def _flow(self, cur):
        mask = poly_mask(cur.shape, self.quad)
        p0 = cv2.goodFeaturesToTrack(self.prev, maxCorners=600, qualityLevel=0.008, minDistance=6, mask=mask, blockSize=5)
        if p0 is None or len(p0) < 14:
            return None
        lk = dict(winSize=(21, 21), maxLevel=3, criteria=(cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 30, 0.01))
        p1, st, _ = cv2.calcOpticalFlowPyrLK(self.prev, cur, p0, None, **lk)
        pb, st2, _ = cv2.calcOpticalFlowPyrLK(cur, self.prev, p1, None, **lk)
        good = (st.ravel() == 1) & (st2.ravel() == 1) & (np.linalg.norm((p0 - pb).reshape(-1, 2), axis=1) < 0.8)
        if good.sum() < 14:
            return None
        H, inl = cv2.findHomography(p0[good].reshape(-1, 2), p1[good].reshape(-1, 2), cv2.RANSAC, 1.6)
        if H is None or inl is None or int(inl.sum()) < 12:
            return None
        q = warp_pts(H, self.quad)
        return q if is_sane(q, self.ref_area) else None

    def _anchor(self, cur, quad):
        """Drift correction against the FIRST frame, with distinctive features (SIFT, AKAZE if SIFT is missing) of the keyboard AND what
        surrounds it (fall-board, logo, music desk). The ratio test throws away the ambiguous matches - and on a keyboard almost every
        key looks like its neighbour - so what is left are unique points; RANSAC then gives the homography first frame -> now, and the
        keyboard corners follow from it. Rejected when too few points agree or when it disagrees with the optical-flow estimate by more
        than about one key (then it has locked onto the wrong place, and the flow estimate is the better guess)."""
        mask = poly_mask(cur.shape, quad, 1.6)
        kp, des = self.det.detectAndCompute(cur, mask)
        if des is None or len(kp) < 25 or self.ref_des is None:
            return None, 0.0
        pairs = self.bf.knnMatch(self.ref_des, des, k=2)
        good = [m for m, n in (p for p in pairs if len(p) == 2) if m.distance < 0.75 * n.distance]
        if len(good) < 20:
            return None, 0.0
        src = np.float32([self.ref_pts[m.queryIdx] for m in good]).reshape(-1, 1, 2)
        dst = np.float32([kp[m.trainIdx].pt for m in good]).reshape(-1, 1, 2)
        H, inl = cv2.findHomography(src, dst, cv2.RANSAC, 2.0)
        if H is None or inl is None or int(inl.sum()) < 18:
            return None, 0.0
        ratio = float(inl.sum()) / len(good)
        if ratio < self.min_cc:
            return None, ratio
        q = warp_pts(H, self.ref_quad)
        diag = float(np.linalg.norm(quad[2] - quad[0]))
        if not is_sane(q, self.ref_area) or np.max(np.linalg.norm(q - quad, axis=1)) > self.anchor_jump * diag:
            return None, ratio
        return q, ratio

    def step(self, cur):
        q = self._flow(cur)
        got = q is not None
        if q is None:
            q = self.quad
        qe, cc = self._anchor(cur, q)
        self.last_cc = cc
        if qe is not None:
            q = qe
            got = True
        if got:
            self.lost = 0
        else:
            self.lost += 1                                                       # nothing worked: hold the last position
        self.quad = np.asarray(q, np.float64)
        self.prev = cur
        return self.quad.copy(), got


# ----------------------------------------------------------------------------- video reading

def open_video(path):
    cap = cv2.VideoCapture(path)
    if not cap.isOpened():
        sys.exit(f"cannot open {path}")
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    if not (fps > 1):
        fps = 30.0
    return cap, fps


def work_scale(cap, work_w):
    w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)); h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    s = min(1.0, work_w / float(w)) if work_w > 0 else 1.0
    return w, h, s


def to_gray(frame, s):
    g = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    if s < 1.0:
        g = cv2.resize(g, None, fx=s, fy=s, interpolation=cv2.INTER_AREA)
    return cv2.GaussianBlur(g, (3, 3), 0)


def grab_frame(path, t):
    cap, _ = open_video(path)
    cap.set(cv2.CAP_PROP_POS_MSEC, max(0.0, t) * 1000.0)
    ok, img = cap.read()
    cap.release()
    if not ok:
        sys.exit(f"cannot read a frame at {t:.2f}s of {path}")
    return img


def pick_corners(video, t0):
    img = grab_frame(video, t0)
    h, w = img.shape[:2]
    sc = min(1.0, 1400.0 / w, 800.0 / h)
    view = cv2.resize(img, None, fx=sc, fy=sc) if sc < 1 else img.copy()
    pts = []
    win = "click: " + NEAR_CORNER_HINT + "   |   Enter = done, r = reset, Esc = quit"

    def redraw():
        v = view.copy()
        for i, p in enumerate(pts):
            cv2.circle(v, p, 6, (0, 212, 255), -1)
            cv2.putText(v, str(i + 1), (p[0] + 8, p[1] - 8), cv2.FONT_HERSHEY_SIMPLEX, 0.8, (0, 212, 255), 2)
        if len(pts) > 1:
            cv2.polylines(v, [np.int32(pts)], len(pts) == 4, (0, 212, 255), 2)
        cv2.imshow(win, v)

    def on_mouse(ev, x, y, flags, param):
        if ev == cv2.EVENT_LBUTTONDOWN and len(pts) < 4:
            pts.append((x, y)); redraw()

    cv2.namedWindow(win, cv2.WINDOW_NORMAL)
    cv2.setMouseCallback(win, on_mouse)
    redraw()
    while True:
        k = cv2.waitKey(30) & 0xFF
        if k == 27:
            cv2.destroyAllWindows(); sys.exit("cancelled")
        if k == ord('r'):
            pts.clear(); redraw()
        if k in (13, 10, 32) and len(pts) == 4:
            break
    cv2.destroyAllWindows()
    return [[p[0] / sc, p[1] / sc] for p in pts]


def initial_corners(a):
    base = os.path.splitext(a.video)[0]
    saved = base + ".corners.json"
    if a.corners:
        return [[a.corners[2 * i], a.corners[2 * i + 1]] for i in range(4)], saved
    if a.rect:
        x0, y0, x1, y1 = a.rect
        return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], saved
    if not a.pick and os.path.exists(saved):
        with open(saved) as fh:
            d = json.load(fh)
        print(f"using the corners saved in {saved} (t0 = {d.get('t0', 0)})")
        a.t0 = d.get("t0", a.t0)
        return d["corners"], saved
    if not a.pick and os.path.exists(base + ".keyboard.json"):
        with open(base + ".keyboard.json") as fh:
            x0, y0, x1, y1 = json.load(fh)
        print(f"using the rectangle from {base}.keyboard.json (video_to_pig.py); for a keyboard seen at an angle use --pick")
        return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], saved
    return pick_corners(a.video, a.t0), saved


# ----------------------------------------------------------------------------- tracking pass

def track(a, corners0):
    cap, vfps = open_video(a.video)
    W, H, s = work_scale(cap, a.work_w)
    total = cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0
    step_t = 1.0 / a.fps
    quad0 = np.asarray(corners0, np.float64) * s

    before = []                                   # frames before t0 (kept to track backwards)
    fwd_t, fwd_q, fwd_ok = [], [], []
    tracker = None
    next_t = 0.0
    idx = 0
    while True:
        ok, frame = cap.read()
        if not ok:
            break
        t = idx / vfps
        idx += 1
        if a.max_seconds and t > a.t0 + a.max_seconds:
            break
        if t + 1e-6 < next_t:
            continue
        next_t += step_t
        g = to_gray(frame, s)
        if tracker is None:
            if t + 1e-6 < a.t0:
                before.append((t, g))
                if len(before) * g.size > 1.5e9:
                    sys.exit("--t0 is too late in the video to track backwards from (memory). Use a smaller --t0.")
                continue
            ref = g
            tracker = KeyboardTracker(g, quad0, a.min_cc)
            fwd_t.append(t); fwd_q.append(quad0.copy()); fwd_ok.append(True)
            continue
        q, got = tracker.step(g)
        fwd_t.append(t); fwd_q.append(q); fwd_ok.append(got)
        if len(fwd_t) % 50 == 0:
            print(f"  t = {t:7.1f} s   anchor agreement = {tracker.last_cc:.2f}   lost steps in a row: {tracker.lost}", end="\r")
    cap.release()
    if tracker is None:
        sys.exit("the corner time --t0 is past the end of the video")
    bt, bq, bok = [], [], []
    if before:                                    # backwards from the reference frame
        tr = KeyboardTracker(ref, quad0, a.min_cc)
        for t, g in reversed(before):
            q, got = tr.step(g)
            bt.append(t); bq.append(q); bok.append(got)
        bt.reverse(); bq.reverse(); bok.reverse()
    T = np.array(bt + fwd_t); Q = np.array(bq + fwd_q) / s; OK = np.array(bok + fwd_ok)
    print(f"\ntracked {len(T)} steps, {int((~OK).sum())} of them held (nothing reliable to follow)")
    return T, Q, OK, (W, H), vfps


# ----------------------------------------------------------------------------- smoothing / reduction / output

def smooth_paths(T, Q, sigma_s, fps):
    if sigma_s <= 0 or len(T) < 3:
        return Q
    sig = sigma_s * fps
    r = int(math.ceil(3 * sig))
    k = np.exp(-0.5 * (np.arange(-r, r + 1) / sig) ** 2); k /= k.sum()
    out = np.empty_like(Q)
    flat = Q.reshape(len(Q), 8)
    for j in range(8):
        pad = np.pad(flat[:, j], min(r, len(flat) - 1), mode="reflect", reflect_type="odd") if len(flat) > 1 else flat[:, j]
        out.reshape(len(Q), 8)[:, j] = np.convolve(pad, k, mode="valid")
    return out


def reduce_keys(T, Q, size, tol_px):
    """Time-series Douglas-Peucker: keep only keyframes the linear interpolation between neighbours cannot reproduce within tol_px."""
    W, H = size
    P = Q.reshape(len(T), 8) * np.array([W, H] * 4)
    keep = {0, len(T) - 1}
    stack = [(0, len(T) - 1)]
    while stack:
        i, j = stack.pop()
        if j - i < 2:
            continue
        f = ((T[i + 1:j] - T[i]) / max(1e-9, T[j] - T[i]))[:, None]
        lin = P[i] + (P[j] - P[i]) * f
        err = np.abs(P[i + 1:j] - lin).max(axis=1)
        m = int(err.argmax())
        if err[m] > tol_px:
            k = i + 1 + m
            keep.add(k)
            stack.append((i, k)); stack.append((k, j))
    return sorted(keep)


def interp(keys, t):
    """Same rule as the player: linear between close keyframes, smoothstep between far ones; hold outside."""
    if t <= keys[0]["t"]:
        return np.array(keys[0]["q"])
    if t >= keys[-1]["t"]:
        return np.array(keys[-1]["q"])
    lo, hi = 0, len(keys) - 1
    while hi - lo > 1:
        m = (lo + hi) // 2
        if keys[m]["t"] <= t:
            lo = m
        else:
            hi = m
    a, b = keys[lo], keys[hi]
    f = (t - a["t"]) / max(1e-9, b["t"] - a["t"])
    if b["t"] - a["t"] > 1.0:
        f = f * f * (3 - 2 * f)
    return np.array(a["q"]) + (np.array(b["q"]) - np.array(a["q"])) * f


def write_preview(a, keys, path):
    cap, vfps = open_video(a.video)
    W, H, s = work_scale(cap, min(a.work_w, 1280))
    ow, oh = int(W * s), int(H * s)
    vw = cv2.VideoWriter(path, cv2.VideoWriter_fourcc(*"mp4v"), a.fps, (ow, oh))
    step_t, next_t, idx = 1.0 / a.fps, 0.0, 0
    while True:
        ok, frame = cap.read()
        if not ok:
            break
        t = idx / vfps; idx += 1
        if t + 1e-6 < next_t:
            continue
        next_t += step_t
        img = cv2.resize(frame, (ow, oh)) if s < 1 else frame
        q = (interp(keys, t).reshape(4, 2) * np.array([ow, oh])).astype(np.int32)
        cv2.polylines(img, [q], True, (0, 212, 255), 2)
        for i, p in enumerate(q):
            cv2.circle(img, tuple(int(v) for v in p), 5, (0, 212, 255), -1)
            cv2.putText(img, str(i + 1), (int(p[0]) + 6, int(p[1]) - 6), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (0, 212, 255), 2)
        vw.write(img)
    vw.release(); cap.release()
    print(f"preview written: {path}")


def main():
    ap = argparse.ArgumentParser(description="Automatic keyboard tracking for the AR video overlay")
    ap.add_argument("--video", required=True)
    ap.add_argument("--out", default=None)
    ap.add_argument("--corners", type=float, nargs=8, metavar=("X0", "Y0", "X1", "Y1", "X2", "Y2", "X3", "Y3"),
                    help="far-left, far-right, near-right, near-left of the white keys, in video pixels")
    ap.add_argument("--rect", type=float, nargs=4, metavar=("X0", "Y0", "X1", "Y1"))
    ap.add_argument("--pick", action="store_true", help="click the 4 corners in a window (ignores saved corners)")
    ap.add_argument("--t0", type=float, default=0.0, help="video time (s) at which the corners are given")
    ap.add_argument("--fps", type=float, default=10.0, help="tracking rate")
    ap.add_argument("--smooth", type=float, default=0.12, help="seconds of Gaussian smoothing (0 = off)")
    ap.add_argument("--tol", type=float, default=0.6, help="keyframe reduction tolerance, pixels")
    ap.add_argument("--work_w", type=int, default=960, help="tracking resolution (video is shrunk to this width)")
    ap.add_argument("--min_cc", type=float, default=0.5, help="share of first-frame key features that must agree for the drift correction to be used")
    ap.add_argument("--max_seconds", type=float, default=0, help="stop after this many seconds (test runs)")
    ap.add_argument("--preview", default=None, help="write a check video with the tracked quad drawn on it")
    a = ap.parse_args()
    if not os.path.exists(a.video):
        sys.exit(f"no such file: {a.video}")
    corners, saved = initial_corners(a)
    with open(saved, "w") as fh:
        json.dump({"t0": a.t0, "corners": corners}, fh)
    T, Q, OK, (W, H), vfps = track(a, corners)
    Q = smooth_paths(T, Q.reshape(len(T), 4, 2), a.smooth, a.fps)
    Qn = Q / np.array([W, H])                                     # 0..1 of the video frame, what the player expects
    keep = reduce_keys(T, Qn, (W, H), a.tol)
    keys = [{"t": round(float(T[i]), 3), "q": [round(float(v), 5) for v in Qn[i].reshape(8)]} for i in keep]
    out = a.out or os.path.splitext(a.video)[0] + ".keyboard_track.json"
    with open(out, "w") as fh:
        json.dump({"version": 1, "video": os.path.basename(a.video), "width": W, "height": H, "duration": float(T[-1]), "keys": keys}, fh)
    print(f"{len(keys)} keyframes (from {len(T)} steps) -> {out}")
    if a.preview:
        write_preview(a, keys, a.preview)


if __name__ == "__main__":
    main()
