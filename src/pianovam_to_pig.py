#!/usr/bin/env python3
"""
PianoVAM v1.2  ->  PIG-format files that train_fingering.py reads with --gold.

Input : PianoVAM/Fingering/*.tsv   (header: onset key_offset frame_offset note velocity hand finger)
Output: <out>/pv001-1_fingering.txt, pv002-1_fingering.txt, ...

Rules
  * hand "Noinfo": the note is KEPT (so chords/gaps stay intact) and gets the hand of the nearest labelled note
    (by pitch, within 1.5 s); no such note -> split at middle C.  Its finger is written as 0 = "unknown",
    which train_fingering.py ignores in the loss.
  * finger "Noinfo" -> finger 0 (same).
  * recordings with more than --max_noinfo unlabelled fingers are skipped (rate ranges 2.7%..81.4% per recording).
  * the file name must NOT contain '-' before the id: train_fingering.py groups files by name.split("-")[0],
    so the original names (2024-02-14_19-10-09) would all fall into ONE piece. Hence pv001, pv002, ...
  * offsets use key_offset (finger physically leaves the key), not frame_offset (sound end incl. pedal).

Download only what is needed (a few MB instead of 45 GB):
  pip install huggingface_hub
  huggingface-cli download PianoVAM/PianoVAM_v1 --repo-type dataset --include "Fingering/*" "Fingering_GT/*" metadata.json --local-dir ./PianoVAM
Licence of the data: CC BY-NC 4.0 (non-commercial, attribution) - see the README of the dataset.
"""
import argparse
import csv
import glob
import os

NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]


def pitch_name(n):
    return f"{NAMES[n % 12]}{n // 12 - 1}"


def read_tsv(path):
    rows = []
    with open(path, "r", newline="", errors="ignore") as fh:
        for r in csv.DictReader(fh, delimiter="\t"):
            try:
                rows.append(dict(t0=float(r["onset"]), t1=float(r["key_offset"]), midi=int(float(r["note"])),
                                 vel=int(float(r["velocity"])), hand=(r.get("hand") or "Noinfo").strip(),
                                 finger=(r.get("finger") or "Noinfo").strip()))
            except (KeyError, ValueError):
                continue
    rows.sort(key=lambda n: (n["t0"], n["midi"]))
    return rows


def fill_hands(rows):
    lab = [n for n in rows if n["hand"] in ("L", "R")]
    j0 = 0
    for n in rows:
        if n["hand"] in ("L", "R"):
            continue
        while j0 < len(lab) and lab[j0]["t0"] < n["t0"] - 1.5:
            j0 += 1
        best, bd = None, 1e9
        j = j0
        while j < len(lab) and lab[j]["t0"] <= n["t0"] + 1.5:
            d = abs(lab[j]["midi"] - n["midi"]) + 3 * abs(lab[j]["t0"] - n["t0"])
            if d < bd:
                best, bd = lab[j], d
            j += 1
        n["hand_f"] = best["hand"] if best else ("L" if n["midi"] < 60 else "R")
    for n in rows:
        n.setdefault("hand_f", n["hand"])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True, help="PianoVAM folder (the one that contains Fingering/)")
    ap.add_argument("--out", default="./dane_pianovam")
    ap.add_argument("--max_noinfo", type=float, default=0.40, help="skip recordings with a larger share of unknown fingers")
    ap.add_argument("--min_notes", type=int, default=200)
    a = ap.parse_args()
    files = sorted(glob.glob(os.path.join(a.src, "Fingering", "*.tsv")))
    if not files:
        raise SystemExit(f"no Fingering/*.tsv under {a.src} (did the download use --include \"Fingering/*\"?)")
    os.makedirs(a.out, exist_ok=True)
    kept = tot_notes = tot_lab = 0
    for f in files:
        rows = read_tsv(f)
        if len(rows) < a.min_notes:
            print(f"skip {os.path.basename(f)}: only {len(rows)} notes"); continue
        known = sum(1 for n in rows if n["finger"] in "12345" and len(n["finger"]) == 1)
        share = 1 - known / len(rows)
        if share > a.max_noinfo:
            print(f"skip {os.path.basename(f)}: {share:.0%} fingers unknown"); continue
        fill_hands(rows)
        kept += 1
        out = os.path.join(a.out, f"pv{kept:03d}-1_fingering.txt")
        with open(out, "w", encoding="utf-8") as fh:
            fh.write("//Version: PianoFingering_v170101\n")
            for i, n in enumerate(rows):
                right = n["hand_f"] == "R"
                fv = int(n["finger"]) if (len(n["finger"]) == 1 and n["finger"] in "12345") else 0
                fh.write(f"{i}\t{n['t0']:.4f}\t{max(n['t1'], n['t0']):.4f}\t{pitch_name(n['midi'])}\t{n['vel']}\t0\t"
                         f"{0 if right else 1}\t{fv if right else -fv}\n")
        tot_notes += len(rows); tot_lab += known
        print(f"pv{kept:03d} <- {os.path.basename(f)}: {len(rows)} notes, {known/len(rows):.0%} with a finger")
    print(f"\n{kept}/{len(files)} recordings, {tot_notes} notes, {tot_lab} with a finger -> {a.out}")
    print("next:  python check_pig.py", a.out)


if __name__ == "__main__":
    main()
