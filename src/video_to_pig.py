#!/usr/bin/env python3
"""
Turns videos of real pianists into REAL-HUMAN fingering labels (PIG format) for train_fingering.py --gold.

Idea:  video  ->  MediaPipe Hands (5 fingertips of both hands in every frame)
       + the notes of the same performance (a MIDI file; if you only have the audio, get one with e.g. `basic-pitch`
         or `piano_transcription_inference` - audio and video of one recording are already in sync, offset 0)
       ->  at every note onset: which fingertip is over that key (and moving down)?  -> that finger played the note.

Install:   pip install mediapipe opencv-python mido numpy
Usage:     python video_to_pig.py --video clip.mp4 --midi clip.mid --out_dir dane_video_pig --pick
           python video_to_pig.py --folder my_clips --out_dir dane_video_pig --pick      (clip.mp4 + clip.mid pairs)
  --pick       a window opens on the first frame: drag a rectangle over the WHOLE keyboard (first key to last key), press Enter.
               The rectangle is saved as clip.keyboard.json next to the video and reused next time.
  --keyboard x0 y0 x1 y1   the same rectangle typed by hand (pixels).
  --first_midi / --last_midi   range of the keys inside the rectangle (default 21..108 = a full 88-key piano).
  --enhance    brighten dark / low-contrast hands before detection (dark stage videos).
  --offset     seconds to add to the MIDI time to get the video time (video_time = midi_time + offset), default 0.

Needs a camera that sees the hands from above / behind the player (the usual "piano tutorial" shot) and a keyboard that is
roughly straight in the image. Occluded fingers, thumbs under the palm and fast passages are labelled wrongly or skipped:
the script keeps only notes where ONE finger is clearly the best match, and skips files with too few labelled notes.
Then:      python check_pig.py dane_video_pig
           python train_fingering.py --data dane_pig --gold dane_video_pig --init najlepszy_model_fingering.pth
"""
import argparse
import glob
import json
import os
import sys

import numpy as np

from generate_dataset import midi_to_pitch_name, parse_midi_file, split_hands

BLACK_PC = {1, 3, 6, 8, 10}
TIPS = [4, 8, 12, 16, 20]          # MediaPipe landmarks: thumb, index, middle, ring, pinky  ->  finger 1..5


def key_x_table(first, last, x0, x1):
    """x (pixels) of the centre of every key, assuming a straight keyboard that fills [x0, x1]."""
    whites = [m for m in range(first, last + 1) if m % 12 not in BLACK_PC]
    ww = (x1 - x0) / max(1, len(whites))
    idx = {m: i for i, m in enumerate(whites)}
    xs = {}
    for m in range(first, last + 1):
        if m % 12 in BLACK_PC:
            xs[m] = x0 + (idx[m - 1] + 1) * ww if (m - 1) in idx else None      # between its two white neighbours
        else:
            xs[m] = x0 + (idx[m] + 0.5) * ww
    return xs, ww


# ----------------------------------------------------------------------------- video

def pick_keyboard(video, saved):
    import cv2
    if os.path.exists(saved):
        with open(saved) as fh:
            return json.load(fh)
    cap = cv2.VideoCapture(video)
    cap.set(cv2.CAP_PROP_POS_MSEC, 5000)
    ok, img = cap.read()
    cap.release()
    if not ok:
        sys.exit(f"cannot read {video}")
    win = "drag a rectangle over the whole keyboard, then Enter"
    cv2.namedWindow(win, cv2.WINDOW_NORMAL)
    r = cv2.selectROI(win, img, showCrosshair=True)
    cv2.destroyAllWindows()
    rect = [int(r[0]), int(r[1]), int(r[0] + r[2]), int(r[1] + r[3])]
    with open(saved, "w") as fh:
        json.dump(rect, fh)
    return rect


MODEL_URL = "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task"


def ensure_model(path):
    """The new MediaPipe API needs a model file; download it once next to the script."""
    if os.path.exists(path):
        return path
    import urllib.request
    print(f"downloading the hand model to {path} ...")
    try:
        urllib.request.urlretrieve(MODEL_URL, path)
    except Exception as e:
        sys.exit(f"could not download the model ({e}).\nDownload it manually from\n  {MODEL_URL}\nsave it as {path} (or pass --hand_model PATH) and run again.")
    return path


def make_detector(W, H, model_path):
    """-> detect(rgb_frame, time_s) = [(wrist_x, fingertips (5,2) in pixels), ...]. Works with old and new MediaPipe."""
    import mediapipe as mp
    if hasattr(mp, "solutions") and hasattr(mp.solutions, "hands"):            # old API (mediapipe <= 0.10.14 and others)
        det = mp.solutions.hands.Hands(static_image_mode=False, max_num_hands=2, model_complexity=1,
                                       min_detection_confidence=0.5, min_tracking_confidence=0.5)

        def detect_old(rgb, t):
            res = det.process(rgb)
            out = []
            for lm in (res.multi_hand_landmarks or []):
                out.append((lm.landmark[0].x * W, np.array([[lm.landmark[k].x * W, lm.landmark[k].y * H] for k in TIPS])))
            return out
        return detect_old

    from mediapipe.tasks import python as mp_python                           # new Tasks API
    from mediapipe.tasks.python import vision
    opts = vision.HandLandmarkerOptions(
        base_options=mp_python.BaseOptions(model_asset_path=ensure_model(model_path)),
        running_mode=vision.RunningMode.VIDEO, num_hands=2,
        min_hand_detection_confidence=0.5, min_hand_presence_confidence=0.5, min_tracking_confidence=0.5)
    lmk = vision.HandLandmarker.create_from_options(opts)
    state = {"ts": -1}

    def detect_new(rgb, t):
        ts = max(state["ts"] + 1, int(t * 1000))                               # must increase strictly
        state["ts"] = ts
        res = lmk.detect_for_video(mp.Image(image_format=mp.ImageFormat.SRGB, data=np.ascontiguousarray(rgb)), ts)
        out = []
        for hand in (res.hand_landmarks or []):
            out.append((hand[0].x * W, np.array([[hand[k].x * W, hand[k].y * H] for k in TIPS])))
        return out
    return detect_new


def track_hands(video, max_seconds, enhance=False, model_path="hand_landmarker.task"):
    """-> times (N,), frames: list of {'L': (5,2) fingertip pixels or None, 'R': ...}."""
    import cv2
    cap = cv2.VideoCapture(video)
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    W = cap.get(cv2.CAP_PROP_FRAME_WIDTH)
    H = cap.get(cv2.CAP_PROP_FRAME_HEIGHT)
    clahe = cv2.createCLAHE(clipLimit=3.0, tileGridSize=(8, 8)) if enhance else None
    lut = (((np.arange(256) / 255.0) ** 0.55) * 255).astype("uint8") if enhance else None
    detect = make_detector(W, H, model_path)
    times, frames = [], []
    last = {"L": W * 0.35, "R": W * 0.65}           # last known wrist x of each hand (left hand starts on the left side)
    i = 0
    while True:
        ok, img = cap.read()
        if not ok:
            break
        t = i / fps
        i += 1
        if max_seconds and t > max_seconds:
            break
        if enhance:                                  # dark hands on a dark stage: lift the shadows before detecting
            l, a_, b_ = cv2.split(cv2.cvtColor(img, cv2.COLOR_BGR2LAB))
            img = cv2.LUT(cv2.cvtColor(cv2.merge((clahe.apply(l), a_, b_)), cv2.COLOR_LAB2BGR), lut)
        found = detect(cv2.cvtColor(img, cv2.COLOR_BGR2RGB), t)
        fr = {"L": None, "R": None}
        if len(found) >= 2:                          # two hands: the one more to the left is the left hand
            found.sort(key=lambda f: f[0])
            fr["L"], fr["R"] = found[0][1], found[-1][1]
            last["L"], last["R"] = found[0][0], found[-1][0]
        elif len(found) == 1:                        # one hand: the one it was closest to a moment ago
            wx, pts = found[0]
            side = "L" if abs(wx - last["L"]) <= abs(wx - last["R"]) else "R"
            fr[side] = pts
            last[side] = wx
        times.append(t)
        frames.append(fr)
        if i % 300 == 0:
            print(f"    {i} frames ({t:.0f}s)", flush=True)
    cap.release()
    return np.array(times), frames


# ----------------------------------------------------------------------------- matching

def label_notes(notes, times, frames, xs, ww, offset, max_dx, vel_weight, min_margin, stats=None):
    """For every note: (hand 'L'/'R', finger 0..4) or None when no single finger is clearly the one."""
    out = []
    st = stats if stats is not None else {}
    for key in ("ok", "outside_range", "no_hand", "too_far", "ambiguous"):
        st.setdefault(key, 0)
    for n in notes:
        xk = xs.get(n["midi"])
        if xk is None or len(times) == 0:
            st["outside_range"] += 1
            out.append(None)
            continue
        t = n["t0"] + offset
        i1 = int(np.clip(np.searchsorted(times, t + 0.03), 0, len(times) - 1))     # fingertip is down about now
        i0 = int(np.clip(np.searchsorted(times, t - 0.12), 0, len(times) - 1))     # and was up a bit before
        cands = []
        seen = False
        for side in ("L", "R"):
            a, b = frames[i1][side], frames[i0][side]
            if a is None:
                continue
            seen = True
            for f in range(5):
                dx = abs(a[f][0] - xk) / ww
                if dx > max_dx:
                    continue
                down = 0.0 if b is None else float(np.clip((a[f][1] - b[f][1]) / ww, -1.0, 1.0))
                cands.append((dx - vel_weight * down, side, f))
        if not cands:
            st["too_far" if seen else "no_hand"] += 1
            out.append(None)
            continue
        cands.sort()
        if len(cands) > 1 and cands[1][0] - cands[0][0] < min_margin:
            st["ambiguous"] += 1
            out.append(None)                         # two fingers equally plausible: do not guess
            continue
        st["ok"] += 1
        out.append((cands[0][1], cands[0][2]))
    return out


# ----------------------------------------------------------------------------- debug video

def write_debug(video, out_path, rect, times, frames, notes, labels, xs, offset):
    """Copy of the video with the keyboard rectangle, the fingertips (1 red thumb ... 5 blue pinky) and, for 0.3 s after every
    note, the decision: L2 / R1 ... = hand + finger, '?' = the script did not dare to decide. Watch it with the sound on."""
    import cv2
    cap = cv2.VideoCapture(video)
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    W, H = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    out = cv2.VideoWriter(out_path, cv2.VideoWriter_fourcc(*"mp4v"), fps, (W, H))
    colors = [(0, 0, 255), (0, 165, 255), (0, 255, 255), (0, 220, 0), (255, 80, 0)]
    shown = {}                                       # frame index -> [(x, text)]
    for n, lab in zip(notes, labels):
        xk = xs.get(n["midi"])
        if xk is None:
            continue
        f0 = int(round((n["t0"] + offset) * fps))
        for f in range(f0, f0 + int(0.3 * fps) + 1):
            shown.setdefault(f, []).append((xk, "?" if lab is None else f"{lab[0]}{lab[1] + 1}", lab is None))
    i = 0
    while i < len(frames):
        ok, img = cap.read()
        if not ok:
            break
        cv2.rectangle(img, (rect[0], rect[1]), (rect[2], rect[3]), (255, 255, 255), 1)
        for side in ("L", "R"):
            pts = frames[i][side]
            if pts is None:
                continue
            for f in range(5):
                c = (int(pts[f][0]), int(pts[f][1]))
                cv2.circle(img, c, 6, colors[f], -1)
                cv2.putText(img, str(f + 1), (c[0] + 7, c[1] - 7), cv2.FONT_HERSHEY_SIMPLEX, 0.5, colors[f], 1)
        for xk, text, unsure in shown.get(i, []):
            cv2.line(img, (int(xk), rect[1]), (int(xk), rect[3]), (120, 120, 120) if unsure else (255, 255, 255), 1)
            cv2.putText(img, text, (int(xk) - 10, max(20, rect[1] - 8)), cv2.FONT_HERSHEY_SIMPLEX, 0.8,
                        (150, 150, 150) if unsure else (255, 255, 255), 2)
        out.write(img)
        i += 1
    cap.release()
    out.release()
    print(f"debug video: {out_path}")


# ----------------------------------------------------------------------------- driver

def process(video, midi, out_dir, a):
    name = os.path.splitext(os.path.basename(video))[0]
    out_file = os.path.join(out_dir, f"{name}_fingering.txt")
    if os.path.exists(out_file):
        print(f"[{name}] already exists, skipping")
        return
    notes = parse_midi_file(midi)
    if len(notes) < 8:
        print(f"[{name}] too few notes")
        return
    saved = os.path.splitext(video)[0] + ".keyboard.json"
    if a.keyboard:
        rect = list(a.keyboard)
    elif a.pick or os.path.exists(saved):
        rect = pick_keyboard(video, saved)
    else:
        sys.exit("give --pick or --keyboard x0 y0 x1 y1")
    xs, ww = key_x_table(a.first_midi, a.last_midi, rect[0], rect[2])
    import pickle
    cache = os.path.splitext(video)[0] + (".hands_enh" if a.enhance else ".hands") + (f"_{int(a.max_seconds)}s" if a.max_seconds else "") + ".pkl"
    if os.path.exists(cache) and not a.retrack:
        print(f"[{name}] using the saved hand tracking {os.path.basename(cache)} (--retrack to redo it)")
        with open(cache, "rb") as fh:
            times, frames = pickle.load(fh)
    else:
        print(f"[{name}] tracking hands ...")
        times, frames = track_hands(video, a.max_seconds, a.enhance, a.hand_model)
        with open(cache, "wb") as fh:
            pickle.dump((times, frames), fh)
    stats = {}
    labels = label_notes(notes, times, frames, xs, ww, a.offset, a.max_dx, a.vel_weight, a.min_margin, stats)
    got = sum(1 for l in labels if l)
    nn = max(1, len(notes))
    print(f"[{name}] {got}/{len(notes)} notes labelled ({got / nn:.0%})")
    print(f"[{name}] why the rest was not labelled: " + ", ".join(f"{k} {v} ({v / nn:.0%})" for k, v in stats.items() if k != "ok"))
    if stats["outside_range"] > 0.05 * nn:
        print("    -> many notes are outside --first_midi/--last_midi: the keyboard range you gave is smaller than the music")
    if stats["no_hand"] > 0.2 * nn:
        print("    -> hands were not found at those moments: try --enhance, or the hands leave the picture / are too dark")
    if stats["too_far"] > 0.2 * nn:
        print("    -> a hand was found but no fingertip was near the key: wrong keyboard rectangle or range, or --offset, or raise --max_dx")
    if stats["ambiguous"] > 0.2 * nn:
        print("    -> two fingers were equally close: lower --min_margin (e.g. 0.05)")
    if a.debug_video:                                # written BEFORE the threshold check, so you can see what went wrong
        write_debug(video, os.path.join(out_dir, f"{name}_debug.mp4"), rect, times, frames, notes, labels, xs, a.offset)
    if got < a.min_labelled * len(notes):
        print(f"[{name}] too few labelled notes (< {a.min_labelled:.0%}): skipped (--min_labelled 0 writes the file anyway)")
        return
    side = split_hands(notes)                         # hand for the notes the video could not decide (finger stays 0)
    lines = ["//Version: PianoFingering_v170101\n"]
    for i, n in enumerate(notes):
        if labels[i]:
            ch = 0 if labels[i][0] == "R" else 1
            fv = labels[i][1] + 1
        else:
            ch = 0 if side[i] == "R" else 1
            fv = 0
        lines.append(f"{i}\t{n['t0']:.4f}\t{n['t1']:.4f}\t{midi_to_pitch_name(n['midi'])}\t{n['vel_on']}\t{n['vel_off']}\t{ch}\t{fv if ch == 0 else -fv}\n")
    with open(out_file, "w", encoding="utf-8") as fh:
        fh.writelines(lines)
    print(f"[{name}] wrote {out_file}")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--video")
    ap.add_argument("--midi")
    ap.add_argument("--folder", help="folder with clip.mp4 + clip.mid pairs")
    ap.add_argument("--out_dir", default="./dane_video_pig")
    ap.add_argument("--pick", action="store_true", help="choose the keyboard rectangle with the mouse")
    ap.add_argument("--keyboard", type=int, nargs=4, metavar=("X0", "Y0", "X1", "Y1"))
    ap.add_argument("--first_midi", type=int, default=21)
    ap.add_argument("--last_midi", type=int, default=108)
    ap.add_argument("--offset", type=float, default=0.0)
    ap.add_argument("--max_seconds", type=float, default=0.0, help="only the first N seconds (0 = all)")
    ap.add_argument("--hand_model", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "hand_landmarker.task"),
                    help="model file for the new MediaPipe API (downloaded automatically on first use)")
    ap.add_argument("--retrack", action="store_true", help="ignore the saved hand tracking and run MediaPipe again")
    ap.add_argument("--debug_video", action="store_true", help="also write NAME_debug.mp4: fingertips + the finger chosen for every note")
    ap.add_argument("--enhance", action="store_true", help="brighten dark / low-contrast hands before detection (CLAHE + gamma)")
    ap.add_argument("--max_dx", type=float, default=0.9, help="a fingertip further than this many white keys from the key is ignored")
    ap.add_argument("--vel_weight", type=float, default=0.3, help="how much a fingertip moving down counts (0 for a top-down camera)")
    ap.add_argument("--min_margin", type=float, default=0.12, help="best finger must beat the second best by this much")
    ap.add_argument("--min_labelled", type=float, default=0.5, help="skip a clip when fewer notes than this share got a finger")
    a = ap.parse_args()
    os.makedirs(a.out_dir, exist_ok=True)
    if a.folder:
        for v in sorted(glob.glob(os.path.join(a.folder, "*"))):
            if os.path.splitext(v)[1].lower() not in (".mp4", ".mkv", ".webm", ".mov", ".avi"):
                continue
            base = os.path.splitext(v)[0]
            m = next((base + e for e in (".mid", ".midi") if os.path.exists(base + e)), None)
            if m:
                process(v, m, a.out_dir, a)
            else:
                print(f"[{os.path.basename(v)}] no .mid with the same name, skipped")
    elif a.video and a.midi:
        process(a.video, a.midi, a.out_dir, a)
    else:
        ap.error("give --video and --midi, or --folder")


if __name__ == "__main__":
    main()