"""Build a local remastered copy of all stock teams, leaving the installation untouched."""

import argparse
import re
import shutil
import struct
import tempfile
from pathlib import Path

import mas
import upscale_mas
from car_mesh import refine


def remaster(team, dest):
    drivers = [p for p in team.parent.iterdir() if p.suffix.lower() == ".veh"]
    liveries = set()
    for driver in drivers:
        match = re.search(
            r'^DefaultLivery\s*=\s*"([^"]+)"', driver.read_text("latin1"), re.IGNORECASE | re.MULTILINE
        )
        if not match:
            raise ValueError(f"Missing DefaultLivery in {driver}")
        liveries.add(match[1].upper() + ".BMP")

    data, base, entries = mas.read(team)
    names = {e["name"] for e in entries}
    maps = liveries | {name for name in names if name.endswith(("WING.BMP", "STEERING.BMP"))}
    bodies = {name.removesuffix("VA.MTS") for name in names if name.endswith("VA.MTS")}
    cockpits = {name.removesuffix("CPIT.MTS") for name in names if name.endswith("CPIT.MTS")}
    if not drivers or len(bodies) != len(drivers) or bodies != cockpits or not liveries <= names:
        raise ValueError(f"Missing driver models or liveries in {team}")
    skip = "^(?!(?:" + "|".join(map(re.escape, sorted(maps))) + ")$)"
    options = upscale_mas.options([str(team), "--max-out", "4194304", "--skip", skip])
    files, _ = upscale_mas.enhance(team, options)
    for e in entries:
        name = e["name"]
        if name in maps:
            bmp = files[name]
            w, h = struct.unpack_from("<ii", mas.blob(data, base, e), 18)
            if (
                bmp[:2] != b"BM"
                or struct.unpack_from("<ii", bmp, 18) != (2 * w, 2 * h)
                or len(bmp) != 54 + w * h * 12
            ):
                raise ValueError(f"Expected an enlarged 24-bit map for {team} {name}")
        elif name.endswith(("VA.MTS", "CPIT.MTS")):
            files[name] = refine(files[name])
    dest.write_bytes(mas.pack(team, files.__getitem__))
    data, base, packed = mas.read(dest)
    assert [e["name"] for e in packed] == [e["name"] for e in entries]
    assert all(mas.blob(data, base, e) == files[e["name"]] for e in packed)
    return len(drivers), len(maps)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("game", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    game, output = args.game.resolve(), args.output.resolve()
    if output.exists() or output.is_relative_to(game):
        parser.error("Choose a new directory outside the game")
    teams = sorted(game.glob("SeasonData/Vehicles/*/*/TEAM.MAS"), key=lambda p: p.parent.name, reverse=True)
    if not teams:
        parser.error("No TEAM.MAS files found")
    # Publish only complete builds, so the launcher never imports a partially converted season.
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as tmp:
        copy = Path(tmp) / "game"
        shutil.copytree(game, copy)
        cars = textures = 0
        for i, team in enumerate(teams, 1):
            print(f"[{i}/{len(teams)}] {team.parent.name}", flush=True)
            count, maps = remaster(team, copy / team.relative_to(game))
            cars += count
            textures += maps
        copy.rename(output)
        print(f"{cars} cars, {2 * cars} meshes and {textures} maps in {output}")


if __name__ == "__main__":
    main()
