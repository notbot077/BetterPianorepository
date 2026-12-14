#!/usr/bin/env python3
"""
Finds out WHY a folder of PIG-style fingering files does not work with train_fingering.py.
Usage:  python check_pig.py path/to/PianoFingeringDataset   [--show 5]
Prints how many files / notes were read, how many lines were rejected and the first example of each reason.
PIG line format (tab separated):  id  onset  offset  pitch  onset_vel  offset_vel  channel  finger
  channel 0 = right hand, 1 = left hand;  finger 1..5 (left hand written as -1..-5);  "2_1" = finger substitution.
"""
import argparse
import collections
import glob
import os

from train_fingering import pitch_to_midi


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("folder")
    ap.add_argument("--show", type=int, default=3, help="examples to print per problem")
    a = ap.parse_args()
    files = sorted(glob.glob(os.path.join(a.folder, "**", "*.txt"), recursive=True))
    print(f"{len(files)} .txt files under {a.folder}")
    if not files:
        print("-> no .txt files: wrong folder, or the archive was not unpacked (look for a nested folder / .zip).")
        return
    names = collections.Counter("fingering.txt" if f.endswith("fingering.txt") else "other" for f in files)
    print("   ", dict(names), "(train_fingering.py only reads files whose name ends with 'fingering.txt')")
    if not names["fingering.txt"]:
        print("-> no file ends with 'fingering.txt'. Rename or tell me the real names, e.g. 001-1_fingering.txt expected.")
    bad = collections.defaultdict(list)
    notes = labelled = usable_files = 0
    hands = collections.Counter()
    fingers = collections.Counter()
    for f in files:
        if not f.endswith("fingering.txt"):
            continue
        n_f = 0
        with open(f, "r", errors="ignore") as fh:
            for ln, line in enumerate(fh, 1):
                if line.startswith("//") or not line.strip():
                    continue
                c = line.split()
                if len(c) < 8:
                    bad["fewer than 8 columns"].append((f, ln, line.strip()[:80])); continue
                if pitch_to_midi(c[3]) is None:
                    bad["pitch name not understood"].append((f, ln, c[3])); continue
                try:
                    float(c[1]); float(c[2]); ch = int(c[6]); fv = abs(int(c[7].split("_")[0]))
                except ValueError:
                    bad["onset/offset/channel/finger is not a number"].append((f, ln, line.strip()[:80])); continue
                notes += 1; n_f += 1
                hands["R" if ch == 0 else "L"] += 1
                if 1 <= fv <= 5:
                    labelled += 1; fingers[fv] += 1
                else:
                    bad["finger outside 1..5 (note ignored by training)"].append((f, ln, c[7]))
        usable_files += n_f >= 8
    print(f"\nnotes read: {notes}, with a finger 1..5: {labelled}, files with >= 8 notes: {usable_files}")
    print("hands:", dict(hands), " fingers:", dict(sorted(fingers.items())))
    for why, ex in bad.items():
        print(f"\n[{len(ex)}x] {why}")
        for f, ln, t in ex[: a.show]:
            print(f"    {os.path.relpath(f, a.folder)}:{ln}  {t}")
    if labelled == 0:
        print("\n-> nothing usable. Paste the first 3 lines of one file and the list above and I will fix the parser.")
    elif usable_files < 2:
        print("\n-> fewer than 2 usable files: --gold is skipped by train_fingering.py.")
    else:
        print("\nOK: this folder can be passed to  train_fingering.py --gold", a.folder)


if __name__ == "__main__":
    main()
