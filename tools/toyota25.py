"""Build a private Toyota #25 preview from an installed game and a 2x TEAM.MAS (see README)."""

import argparse
import shutil
import struct
import zlib
from pathlib import Path

import mas
from car_mesh import refine


def sample(team, enhanced):
    data, base, entries = mas.read(team)
    up, ub, ue = mas.read(enhanced)
    textures = {e["name"]: mas.blob(up, ub, e) for e in ue if e["name"].startswith("TOYOTA")}
    models = {"MG25VA.MTS", "MG25CPIT.MTS"}
    names = {e["name"] for e in entries}
    if not models <= names or any(n.startswith("TF102X") for n in names):
        raise ValueError("Expected the original TF102 archive")
    for name, size in [("TOYOTA.BMP", 2048), ("TOYOTAWING.BMP", 1024), ("TOYOTASTEERING.BMP", 512)]:
        bmp = textures.get(name, b"")
        if name not in names or bmp[:2] != b"BM" or struct.unpack_from("<ii", bmp, 18) != (size, size):
            raise ValueError(f"Expected {size}x{size} {name}")
    header = bytearray(data[:24])
    body = bytearray()

    def add(entry, name, raw):
        row = bytearray(entry["entry"])
        compressed = zlib.compress(raw, 9)
        struct.pack_into("<III", row, 4, len(body), len(raw), len(compressed))
        row[20 : 20 + len(name)] = name.encode("ascii")
        header.extend(row)
        body.extend(compressed)

    for e in entries:
        name = e["name"]
        raw = mas.blob(data, base, e)
        if name in models:
            print(f"Refining {name}")
            raw = refine(raw)
        if name.startswith("MG25") and name.endswith(".MTS"):
            i = raw.index(b"CUBE_MTS")
            raw = raw[:i].replace(b"TOYOTA", b"TF102X") + raw[i:]
        add(e, name, raw)
    for e in entries:
        name = e["name"]
        if name in textures:
            add(e, name.replace("TOYOTA", "TF102X"), textures[name])
    delta = struct.unpack_from("<I", data, 20)[0] - (len(data) - base)
    struct.pack_into("<II", header, 16, (len(header) - 24) // 256, len(body) + delta)
    return header + body


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("game", type=Path)
    parser.add_argument("textures", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    team = Path("SeasonData/Vehicles/Toyota/2002_TF102")
    if args.output.exists() or args.output.resolve().is_relative_to(args.game.resolve()):
        parser.error("Choose a new directory outside the game")
    archive = sample(args.game / team / "TEAM.MAS", args.textures)
    vehicle = team / "2002_toyota25.veh"
    config = (args.game / vehicle).read_bytes()
    if b'DefaultLivery="Toyota"' not in config:
        parser.error("Expected the original #25 livery")
    shutil.copytree(args.game, args.output)
    (args.output / team / "TEAM.MAS").write_bytes(archive)
    (args.output / vehicle).write_bytes(config.replace(b'DefaultLivery="Toyota"', b'DefaultLivery="TF102X"'))
    # Only preselect the car in the preview's bundled GMS profile.
    plr = args.output / "Save/GMS/GMS.PLR"
    if plr.exists():
        plr.write_bytes(
            plr.read_bytes()
            .replace(rb"FERRARI\2002_F2002\2002_FERRARI01.VEH", rb"TOYOTA\2002_TF102\2002_TOYOTA25.VEH")
            .replace(b'Driver Name="Michael Schumacher"', b'Driver Name="Allan McNish"')
        )
