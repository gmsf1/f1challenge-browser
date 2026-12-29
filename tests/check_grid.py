"""Compare a generated four-season preview with its source installation."""

import argparse
import math
import re
import struct
import sys
from collections import Counter
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
import mas


def unpack(path):
    data, base, entries = mas.read(path)
    return {e["name"]: mas.blob(data, base, e) for e in entries}


def check_nose(old, new):
    start = old.index(b"CUBE_MTS", 1)
    table = struct.unpack_from("<I", old, start + 188)[0]
    part = (old.index(b"WCCARBODY\0") - 4) // 176
    count, offset = struct.unpack_from("<II", old, start + table + 64 * part + 8)
    first = start + offset
    end = first + count * 48
    assert old[start:first] == new[start:first] and old[end:] == new[end:]
    changed = 0
    for i in range(first, end, 48):
        before = struct.unpack_from("<6f", old, i)
        after = struct.unpack_from("<6f", new, i)
        assert before[1:3] == after[1:3] and old[i + 24 : i + 48] == new[i + 24 : i + 48]
        if before[0] != after[0]:
            assert abs(before[0]) < 0.0004 and after[0] == 0
        if before[3:] != after[3:]:
            assert math.isclose(math.hypot(*after[3:]), 1, abs_tol=1e-5)
            changed += 1
    assert changed > 0


def check(source, preview):
    cars = Counter()
    maps = noses = 0
    for team in source.glob("SeasonData/Vehicles/*/*/TEAM.MAS"):
        dest = preview / team.relative_to(source)
        year = int(team.parent.name[:4])
        if year not in range(1999, 2003):
            assert team.read_bytes() == dest.read_bytes(), team
            continue
        old, new = unpack(team), unpack(dest)
        assert list(old) == list(new), team
        for driver in team.parent.iterdir():
            if driver.suffix.lower() != ".veh":
                continue
            assert driver.read_bytes() == (preview / driver.relative_to(source)).read_bytes()
            config = driver.read_text("latin1")
            name = re.search(r'(?im)^DefaultLivery\s*=\s*"([^"]+)"', config)[1].upper()
            model = re.search(r"(?im)^GenString\s*=\s*(\w{4})", config)[1].upper()
            for key in (name + ".BMP", name + "WING.BMP", model + "VA.MTS", model + "CPIT.MTS"):
                assert old[key] != new[key], (team, key)
            wheel = model + "SWA.MTS"
            assert len(new[wheel]) > len(old[wheel]), wheel
            cars[year] += 1
        for key, raw in new.items():
            if raw == old[key]:
                continue
            if key.endswith(".BMP"):
                assert raw[:2] == b"BM" and raw[18:26] == old[key][18:26], key
                width, height = struct.unpack_from("<ii", raw, 18)
                assert len(raw) == 54 + width * height * 3, key
                maps += 1
            elif team.parts[-3] == "McLaren" and key.endswith(("VA.MTS", "CPIT.MTS")):
                check_nose(old[key], raw)
                noses += 1
            elif not key.endswith("SWA.MTS") and key != "MG25RWA.MTS":
                # Only the material headers may change on the remaining meshes.
                assert key.endswith(".MTS") and len(raw) == len(old[key]), key
                offset = old[key].index(b"CUBE_MTS", 1)
                assert raw[offset:] == old[key][offset:], key
    assert cars == {year: 22 for year in range(1999, 2003)}, cars
    assert (maps, noses) == (130, 16), (maps, noses)
    print(f"Checked {sum(cars.values())} cars, {maps} maps and {noses} McLaren meshes across four seasons.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("preview", type=Path)
    args = parser.parse_args()
    check(args.source, args.preview)
