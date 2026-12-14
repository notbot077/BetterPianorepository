#!/usr/bin/env python3
"""
Converts a trained .pth into models/fingering.json for hands-ai.js.

Uses export_json() from train_fingering.py, so the JSON has everything hands-ai.js needs:
  * BOTH directions of every GRU layer (fwd + bwd) - the network is bidirectional,
  * the self-test block (test.x / test.logits) that hands-ai.js checks on load.
By default the weights are then packed as base64 float32 (about 1 MB instead of ~5 MB), which is what you want on a
website; pass --plain to keep readable number arrays.
Run it from the folder that contains train_fingering.py.
"""
import argparse
import array
import base64
import json
import sys

import torch
from train_fingering import export_json


def pack(values):
    a = array.array("f", values)
    if sys.byteorder == "big":
        a.byteswap()
    return base64.b64encode(a.tobytes()).decode("ascii")


def compact(path):
    with open(path, "r") as fh:
        m = json.load(fh)
    for layer in m["layers"]:
        for d in ("fwd", "bwd"):
            for k in ("wih", "whh", "bih", "bhh"):
                layer[d][k] = pack(layer[d][k])
    m["out"]["w"] = pack(m["out"]["w"])
    m["out"]["b"] = pack(m["out"]["b"])
    with open(path, "w") as fh:
        json.dump(m, fh)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--pth", default="najlepszy_model_fingering.pth")
    ap.add_argument("--out", default="models/fingering.json")
    ap.add_argument("--temp", type=float, default=None, help="softmax temperature (train_fingering.py prints the calibrated value)")
    ap.add_argument("--plain", action="store_true", help="keep weights as number arrays (bigger file)")
    a = ap.parse_args()
    sd = torch.load(a.pth, map_location="cpu")
    export_json(sd, a.out, None, a.temp)
    if not a.plain:
        compact(a.out)
        print("[BetterAI] packed weights as base64 float32")
    # same model as a <script> (player.html loads models/fingering.js first): works where fetch() of the .json does not
    js_path = a.out[:-5] + ".js" if a.out.endswith(".json") else a.out + ".js"
    with open(a.out, "r") as fh:
        body = fh.read()
    with open(js_path, "w") as fh:
        fh.write("window.HANDS_AI_MODEL = " + body + ";\n")
    print("[BetterAI] also wrote " + js_path)