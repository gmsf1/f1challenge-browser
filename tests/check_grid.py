"""Compare a generated 2002 preview with its source installation."""

import argparse
import filecmp
import re
import struct
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
import mas


def unpack(path):
    data, base, entries = mas.read(path)
    return {e["name"]: mas.blob(data, base, e) for e in entries}


def check(source, preview):
    cars = maps = 0
    for team in source.glob("SeasonData/Vehicles/*/*/TEAM.MAS"):
        dest = preview / team.relative_to(source)
        if not team.parent.name.startswith("2002_"):
            assert filecmp.cmp(team, dest, shallow=False), team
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
            cars += 1
        for key, raw in new.items():
            if raw == old[key]:
                continue
            if key.endswith(".BMP"):
                assert raw[:2] == b"BM" and raw[18:26] == old[key][18:26], key
                width, height = struct.unpack_from("<ii", raw, 18)
                assert len(raw) == 54 + width * height * 3, key
                maps += 1
            elif not key.endswith("SWA.MTS") and key != "MG25RWA.MTS":
                # Only the material headers may change on the remaining meshes.
                assert key.endswith(".MTS") and len(raw) == len(old[key]), key
                offset = old[key].index(b"CUBE_MTS", 1)
                assert raw[offset:] == old[key][offset:], key
    assert (cars, maps) == (22, 26), (cars, maps)
    print(f"Checked {cars} cars and {maps} maps. Earlier team archives match the source.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("preview", type=Path)
    args = parser.parse_args()
    check(args.source, args.preview)
