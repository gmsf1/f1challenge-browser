"""Build Pages deltas from matching pairs of original and upgraded game folders."""

import argparse
import hashlib
import json
import struct
import zlib
from pathlib import Path

import mas
import numpy as np


def patch(source, target):
    old, base, entries = mas.read(source)
    new, start, changes = mas.read(target)
    delta = bytearray()
    for index, (a, b) in enumerate(zip(entries, changes, strict=True)):
        if a["name"] != b["name"]:
            raise ValueError(f"Archive order changed in {target}")
        before = mas.blob(old, base, a)
        after = mas.blob(new, start, b)
        if before == after:
            continue
        name = a["name"]
        if not name.endswith((".BMP", ".MTS")) or not before:
            raise ValueError(f"Unexpected edit to {name}")
        # Subtract before compression. Resized wheel meshes wrap around the original.
        original = np.frombuffer(before, np.uint8)
        if len(after) != len(before):
            original = np.resize(original, len(after))
        delta += struct.pack("<II", index, len(after))
        delta += (np.frombuffer(after, np.uint8) - original).tobytes()
    if not delta:
        raise ValueError(f"No graphics changes in {target}")
    return hashlib.sha256(old).hexdigest(), zlib.compress(delta, 5)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument(
        "--pair", nargs=2, action="append", required=True, type=Path, metavar=("SOURCE", "PREVIEW")
    )
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    manifest = {}
    for game, preview in args.pair:
        root = game / "SeasonData/Vehicles"
        teams = sorted(root.glob("*/*/TEAM.MAS"))
        if len(teams) != 44:
            parser.error(f"Expected 44 team archives in {root}")
        for source in teams + [root / "cmaps.mas"]:
            key, data = patch(source, preview / source.relative_to(game))
            digest = hashlib.sha256(data).hexdigest()
            if len(data) >= 25 * 1024**2 or manifest.get(key, digest) != digest:
                raise ValueError(f"Oversized or conflicting patch for {source}")
            (args.output / f"{digest}.bin").write_bytes(data)
            manifest[key] = digest
            print(len(manifest), source.parent.name, len(data), flush=True)
    (args.output / "index.json").write_text(json.dumps(manifest, sort_keys=True))
