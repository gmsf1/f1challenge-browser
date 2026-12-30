"""Compare a generated four-season preview with its source installation."""

import argparse
import filecmp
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


def check_trees(source, preview):
    changes = Counter()
    for path in (source / "SeasonData/Circuits").rglob("*"):
        target = preview / path.relative_to(source)
        suffix = path.suffix.lower()
        if suffix not in (".mas", ".scn") or filecmp.cmp(path, target, shallow=False):
            continue
        changes[suffix] += 1
        if suffix == ".scn":
            old, new = path.read_bytes(), target.read_bytes()
            flag = b"Billboard=True"
            assert old.replace(flag, b" " * len(flag)) == new.replace(flag, b" " * len(flag))
            if "Australia" in path.parts:
                assert flag not in new
            continue
        before, after = unpack(path), unpack(target)
        assert list(before) == list(after), path
        for name, raw in after.items():
            if raw == before[name]:
                continue
            if name in {"TREEA.BMP", "TREEC.BMP", "TREEF.BMP", "TREPLM.BMP"}:
                assert path.name == "Australiamap.mas" and raw.startswith(b"BM")
                changes["maps"] += 1
                continue
            assert name.endswith(".MTS"), name
            old = before[name].index(b"CUBE_MTS", 1)
            start = raw.index(b"CUBE_MTS", 1)
            assert before[name][old + 256 : old + 268] == raw[start + 256 : start + 268], name
            parts, table = struct.unpack_from("<II", raw, start + 280)
            assert parts
            for part in range(parts):
                count, offset = struct.unpack_from("<II", raw, start + table + 64 * part + 8)
                assert count > 64, name
                first = start + offset
                points = struct.iter_unpack("<3f36x", raw[first : first + count * 48])
                assert all(max(axis) - min(axis) > 0.1 for axis in zip(*points, strict=True)), name
            changes["meshes"] += 1
    assert changes == {".mas": 18, ".scn": 32, "meshes": 1424, "maps": 4}, changes
    print("Checked 1,424 tree meshes, 4 maps and 32 scenes.")


def check(source, preview):
    check_trees(source, preview)
    cars = Counter()
    maps = noses = suits = 0
    mp417 = {
        driver + suffix + ".BMP": size
        for driver in ("COULTHARD", "RAIKKONEN")
        for suffix, size in [("", (2048, 2048)), ("WING", (512, 1024)), ("HELMET", (512, 512)), ("ARMS", (512, 512))]
    }
    mp417["MCLARENSTEERING.BMP"] = (1024, 512)
    for team in source.glob("SeasonData/Vehicles/*/*/TEAM.MAS"):
        dest = preview / team.relative_to(source)
        year = int(team.parent.name[:4])
        if year not in range(1999, 2003):
            assert team.read_bytes() == dest.read_bytes(), team
            continue
        old, new = unpack(team), unpack(dest)
        assert list(old) == list(new), team
        if team.parent.name == "2002_MP4-17":
            for name, size in mp417.items():
                assert struct.unpack_from("<ii", new[name], 18) == size, name
            for name in ("COULTHARD.BMP", "RAIKKONEN.BMP"):
                # Sample the left, top and right islands of the orange lip (bottom-up BMP).
                for x, y in [(2015, 161), (2010, 1008), (2015, 1875)]:
                    offset = 54 + ((2047 - y) * 2048 + x) * 3
                    b, g, r = new[name][offset : offset + 3]
                    assert r > 220 and 30 < g < 110 and b < 50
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
                assert raw[:2] == b"BM"
                width, height = struct.unpack_from("<ii", raw, 18)
                assert len(raw) == 54 + width * height * 3, key
                if key.endswith("DRIVER.BMP"):
                    assert team.parent.name == "2002_MP4-17"
                    assert key in {"COULTHARDDRIVER.BMP", "RAIKKONENDRIVER.BMP"}
                    assert (width, height) == (256, 1024)
                    # BMP rows run bottom up. Bright highlights stretch into stripes behind the wheel.
                    for y in range(150 * 4, 172 * 4):
                        row = 54 + (height - 1 - y) * width * 3
                        assert 30 < max(raw[row + 19 * 3 : row + 238 * 3]) < 160
                    suits += 1
                elif team.parent.name == "2002_MP4-17" and key in mp417:
                    if key.endswith(("WING.BMP", "COULTHARD.BMP", "RAIKKONEN.BMP")):
                        maps += 1
                else:
                    assert raw[18:26] == old[key][18:26], key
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
    assert (maps, noses, suits) == (130, 16, 2), (maps, noses, suits)
    print(f"Checked {sum(cars.values())} cars, {maps} maps, {suits} suits and {noses} McLaren meshes.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("preview", type=Path)
    args = parser.parse_args()
    check(args.source, args.preview)
