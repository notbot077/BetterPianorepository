#!/usr/bin/env python3
"""
Turns plain MIDI files (e.g. MAESTRO) into PIG-format fingering files for train_fingering.py.
"""
import argparse
import glob
import math
import os
from functools import lru_cache
from itertools import combinations
from multiprocessing import Pool

BLACK_PC = {1, 3, 6, 8, 10}
GROUP = 0.04
NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]

SPAN = {
    (0, 1): (-5, -3, 1, 5, 8, 10), (0, 2): (-4, -2, 3, 7, 10, 12), (0, 3): (-3, -1, 5, 9, 12, 14),
    (0, 4): (-2, 0, 7, 10, 12, 14), (1, 2): (1, 1, 1, 2, 3, 5), (1, 3): (1, 1, 3, 4, 5, 7),
    (1, 4): (2, 2, 5, 6, 8, 10), (2, 3): (1, 1, 1, 2, 2, 4), (2, 4): (1, 1, 3, 4, 5, 7), (3, 4): (1, 1, 1, 2, 3, 5),
}
REST = [0, 2, 4, 5, 7]


def midi_to_pitch_name(n):
    return f"{NAMES[n % 12]}{n // 12 - 1}"


# ----------------------------------------------------------------------------- MIDI

def parse_midi_file(path):
    import mido
    mid = mido.MidiFile(path)
    t = 0.0
    active = {}
    out = []
    for msg in mid:
        t += msg.time
        if msg.type == "note_on" and msg.velocity > 0:
            if msg.note in active:
                t0, v = active.pop(msg.note)
                out.append(dict(midi=msg.note, t0=t0, t1=t, vel_on=v, vel_off=0))
            active[msg.note] = (t, msg.velocity)
        elif msg.type == "note_off" or (msg.type == "note_on" and msg.velocity == 0):
            if msg.note in active:
                t0, v = active.pop(msg.note)
                out.append(dict(midi=msg.note, t0=t0, t1=t, vel_on=v, vel_off=getattr(msg, "velocity", 0)))
    out.sort(key=lambda n: (n["t0"], n["midi"]))
    return out


def onset_groups(notes):
    groups = []
    for i, n in enumerate(notes):
        if groups and n["t0"] - notes[groups[-1][0]]["t0"] <= GROUP:
            groups[-1].append(i)
        else:
            groups.append([i])
    return groups


# ----------------------------------------------------------------------------- hand separation

def split_hands(notes, beam_w=24):
    groups = onset_groups(notes)
    beam = [(0.0, 50.0, 70.0, -9.0, -9.0, None, 0)]
    for gi, g in enumerate(groups):
        ms = sorted(notes[i]["midi"] for i in g)
        k = len(ms)
        t0 = notes[g[0]]["t0"]
        nxt = []
        sp_range = [k // 2] if k > 10 else range(max(0, k - 5), min(k, 5) + 1)
        for st in beam:
            cost0, lc, rc, lt, rt = st[0], st[1], st[2], st[3], st[4]
            for sp in sp_range:
                left, right = ms[:sp], ms[sp:]
                c = cost0
                nlc, nrc, nlt, nrt = lc, rc, lt, rt
                if left:
                    ctr = sum(left) / len(left)
                    mv = abs(ctr - lc) * (0.14 if t0 - lt < 1.5 else 0.04)
                    span = left[-1] - left[0]
                    c += mv + (3.0 * (span - 14) if span > 14 else 0.0) + 0.3 * max(0.0, ctr - 66)
                    nlc, nlt = ctr, t0
                if right:
                    ctr = sum(right) / len(right)
                    mv = abs(ctr - rc) * (0.14 if t0 - rt < 1.5 else 0.04)
                    span = right[-1] - right[0]
                    c += mv + (3.0 * (span - 14) if span > 14 else 0.0) + 0.3 * max(0.0, 58 - ctr)
                    nrc, nrt = ctr, t0
                if nlc > nrc - 1:
                    c += 1.5 + 0.2 * (nlc - nrc + 1)
                nxt.append((c, nlc, nrc, nlt, nrt, st, sp))
        nxt.sort(key=lambda s: s[0])
        beam = nxt[:beam_w]
    sps = []
    st = beam[0]
    while st[5] is not None:
        sps.append(st[6])
        st = st[5]
    sps.reverse()
    side = ["R"] * len(notes)
    for g, sp in zip(groups, sps):
        order = sorted(g, key=lambda i: (notes[i]["midi"], i))
        for j, i in enumerate(order):
            side[i] = "L" if j < sp else "R"
    return side


# ----------------------------------------------------------------------------- fingering (exact DP)

@lru_cache(maxsize=None)
def seq_cost(dp_, g, f, fast):
    if dp_ == 0:
        return (1.0 if fast else 0.0) if g == f else 0.5
    if g == f:
        return 3.0 if abs(dp_) <= 2 else 1.0 + 0.45 * abs(dp_)
    if g < f:
        a, b, d = g, f, dp_
    else:
        a, b, d = f, g, -dp_
    mnP, mnC, mnR, mxR, mxC, mxP = SPAN[(a, b)]
    shift = abs((dp_ + REST[g]) - REST[f])
    if abs(dp_) >= 4 and (d < mnP or d > mxP):
        return 1.5 + 0.15 * shift + (0.5 if a == 0 and d < 0 else 0.0)
    c = 0.0
    if d < mnC:
        c += 2.0 * (mnC - d)
    elif d > mxC:
        c += 2.0 * (d - mxC)
    if d < mnP or d > mxP:
        c += 3.0
    if d < mnR:
        c += 0.15 * (mnR - d)
    elif d > mxR:
        c += 0.15 * (d - mxR)
    if a == 0 and d < 0:
        c += 0.9
        if b == 1:
            c += 0.9
    c += 0.3 * max(0, shift - 2)
    return c


def unary(f, black):
    c = 0.0
    if f == 3:
        c += 0.45
    if black:
        if f == 0:
            c += 1.7
        elif f == 4:
            c += 0.7
    return c


def chord_cost(ms, combo):
    c = 0.0
    for i in range(len(ms)):
        for j in range(i + 1, len(ms)):
            a, b = combo[i], combo[j]
            d = ms[j] - ms[i]
            mnP, mnC, mnR, mxR, mxC, mxP = SPAN[(a, b)]
            if d < mnC:
                c += 2.5 * (mnC - d)
            elif d > mxC:
                c += 2.5 * (d - mxC)
            if d < mnP or d > mxP:
                c += 6.0
            if d < mnR:
                c += 0.3 * (mnR - d)
            elif d > mxR:
                c += 0.3 * (d - mxR)
    return c


def finger_viterbi(notes):
    if not notes:
        return []
    groups = onset_groups(notes)
    G = []
    for g in groups:
        order = sorted(g, key=lambda i: (notes[i]["m"], i))
        if len(order) <= 5:
            sel = list(range(len(order)))
        else:
            sel = [0, 1, len(order) // 2, len(order) - 2, len(order) - 1]
        ms = [notes[order[s]]["m"] for s in sel]
        combos = list(combinations(range(5), len(sel)))
        un = []
        for cb in combos:
            c = chord_cost(ms, cb)
            for s, f in zip(sel, cb):
                c += unary(f, notes[order[s]]["black"])
            un.append(c)
        G.append((order, sel, ms, combos, un, notes[g[0]]["t0"]))

    cost = list(G[0][4])
    back = [None]
    for gi in range(1, len(G)):
        order, sel, ms, combos, un, t0 = G[gi]
        porder, psel, pms, pcombos, _, pt0 = G[gi - 1]
        fast = (t0 - pt0) < 0.25
        gapw = 1.0 if (t0 - pt0) < 0.6 else max(0.35, 0.6 / (t0 - pt0))
        near = [min(range(len(pms)), key=lambda q: abs(pms[q] - m)) for m in ms]
        ncost, nb = [], []
        for ci, cb in enumerate(combos):
            best, bi = math.inf, 0
            for pi, pcb in enumerate(pcombos):
                t = 0.0
                for j, f in enumerate(cb):
                    t += seq_cost(ms[j] - pms[near[j]], pcb[near[j]], f, fast)
                v = cost[pi] + gapw * t / len(cb)
                if v < best:
                    best, bi = v, pi
            ncost.append(best + un[ci])
            nb.append(bi)
        cost = ncost
        back.append(nb)

    ci = min(range(len(cost)), key=lambda i: cost[i])
    chosen = [None] * len(G)
    for gi in range(len(G) - 1, -1, -1):
        chosen[gi] = ci
        if back[gi] is not None:
            ci = back[gi][ci]
    out = [0] * len(notes)
    for gi, (order, sel, ms, combos, un, _) in enumerate(G):
        cb = combos[chosen[gi]]
        for pos, i in enumerate(order):
            q = min(range(len(sel)), key=lambda s: abs(s - pos))
            out[i] = cb[q]
    return out


# ----------------------------------------------------------------------------- driver

def process(args):
    midi_path, out_dir = args
    name = os.path.basename(midi_path)
    for ext in (".midi", ".mid"):
        if name.endswith(ext):
            name = name[: -len(ext)]
    out_file = os.path.join(out_dir, f"{name}_fingering.txt")
    if os.path.exists(out_file):
        return name, 0, "already exists"
    try:
        notes = parse_midi_file(midi_path)
        if len(notes) < 8:
            return name, 0, "too short"
        side = split_hands(notes)
        fing = [0] * len(notes)
        for s in ("R", "L"):
            idx = [i for i, x in enumerate(side) if x == s]
            el = [dict(m=(120 - notes[i]["midi"]) if s == "L" else notes[i]["midi"],
                       black=notes[i]["midi"] % 12 in BLACK_PC, t0=notes[i]["t0"]) for i in idx]
            for i, f in zip(idx, finger_viterbi(el)):
                fing[i] = f
        lines = ["//Version: PianoFingering_v170101\n"]
        for i, n in enumerate(notes):
            ch = 0 if side[i] == "R" else 1
            fv = fing[i] + 1
            lines.append(f"{i}\t{n['t0']:.4f}\t{n['t1']:.4f}\t{midi_to_pitch_name(n['midi'])}\t{n['vel_on']}\t{n['vel_off']}\t{ch}\t{fv if ch == 0 else -fv}\n")
        with open(out_file, "w", encoding="utf-8") as fh:
            fh.writelines(lines)
        return name, len(notes), "ok"
    except Exception as e:
        return name, 0, f"skipped ({e})"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--midi_dir", required=True, help="folder with MIDI files (searched recursively)")
    ap.add_argument("--out_dir", default="./dane_pig")
    ap.add_argument("--workers", type=int, default=max(1, (os.cpu_count() or 2) - 1))
    a = ap.parse_args()
    os.makedirs(a.out_dir, exist_ok=True)
    files = sorted(set(glob.glob(os.path.join(a.midi_dir, "**", "*.mid*"), recursive=True)))
    print(f"[BetterAI] {len(files)} MIDI files, {a.workers} workers")
    done = 0
    with Pool(a.workers) as pool:
        for name, n, status in pool.imap_unordered(process, [(f, a.out_dir) for f in files], chunksize=2):
            done += 1
            print(f"[{done}/{len(files)}] {name}: {n} notes, {status}")
    print(f"\n[BetterAI] done -> {a.out_dir}")


if __name__ == "__main__":
    main()
