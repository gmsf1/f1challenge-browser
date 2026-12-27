"""Build a private Toyota #25 preview from an installed game and a 2x TEAM.MAS (see README)."""

import argparse
import shutil
import struct
import zlib
from collections import Counter
from pathlib import Path

import mas
import numpy as np


def refine(raw):
    """CUBE_MTS 4.01, Toyota body material 0. Keep seams, hard edges and all other materials intact."""
    start = raw.index(b"CUBE_MTS_4.01")
    m = raw[start:]
    count, table, nf, fo, nn, no, _, end = struct.unpack_from("<8I", m, 184)
    if not count or table + count * 64 > len(m):
        raise ValueError("Invalid material table")
    parts = [struct.unpack_from("<7I", m, table + i * 64) for i in range(count)]
    _, _, nv, vo, ni, io, aux = parts[0]
    if not (
        raw[4:14] == b"WCCARBODY\0"
        and table == 232
        and fo == table + count * 64
        and nf == nn
        and no == fo + nf * 36
        and end == vo == no + nn * 16
        and aux == vo + nv * 48
        and io == aux + nv * 20
        and io + ni * 2 <= len(m)
        and not any(m[aux:io])
    ):
        raise ValueError("Unexpected Toyota mesh layout")
    faces = [
        struct.unpack_from("<3H", m, fo + i * 36)
        for i in range(nf)
        if struct.unpack_from("<I", m, fo + i * 36 + 8)[0] == 0
    ]
    if not faces or any(struct.unpack_from("<I", m, fo + i * 36 + 8)[0] for i in range(len(faces))):
        raise ValueError("Expected contiguous body faces")
    vertices = np.frombuffer(m, "<f4", nv * 12, vo).reshape(-1, 12).astype(float)
    if len({m[vo + i * 48 + 24 : vo + i * 48 + 32] for i in range(nv)}) != 1:
        raise ValueError("Expected uniform vertex colors")
    edges = Counter(tuple(sorted(pair)) for a, b, c in faces for pair in ((a, b), (b, c), (c, a)))
    mids = {edge: nv + i for i, edge in enumerate(edges)}
    left, right = np.array(list(edges)).T
    a, b = vertices[left], vertices[right]
    mid = (a + b) * 0.5
    mid[:, 6:8] = a[:, 6:8]
    na, nb = a[:, 3:6], b[:, 3:6]
    # Phong tessellation (Boubekeur & Alexa). Project onto both tangent planes and blend.
    delta = b[:, :3] - a[:, :3]

    def dot(x, y):
        return (x * y).sum(axis=1, keepdims=True)

    offset = (nb * dot(delta, nb) - na * dot(delta, na)) * 0.125
    smooth = (np.array(list(edges.values()))[:, None] == 2) & (dot(na, nb) > 0.8)
    offset *= smooth * 0.003 / np.maximum(0.003, np.linalg.norm(offset, axis=1, keepdims=True))
    mid[:, :3] += offset
    mid[:, 3:6] /= np.maximum(1e-9, np.linalg.norm(mid[:, 3:6], axis=1, keepdims=True))
    v = np.concatenate([vertices, mid])
    sub = []
    for a, b, c in faces:
        x, y, z = (mids[tuple(sorted(edge))] for edge in ((a, b), (b, c), (c, a)))
        sub.extend([(a, x, z), (x, b, y), (z, y, c), (x, y, z)])
    p, q, r = v[np.array(sub), :3].transpose(1, 0, 2)
    normals = np.cross(r - p, q - p)
    normals /= np.maximum(1e-12, np.linalg.norm(normals, axis=1, keepdims=True))
    original = np.frombuffer(m, "<f4", len(faces) * 4, no).reshape(-1, 4)[:, :3]
    if not np.all(dot(normals, np.repeat(original, 4, axis=0)) > 0):
        raise ValueError("Subdivision flipped or collapsed a face")
    # Stitch the strips with degenerate triangles, keeping each new face at even parity.
    indices = []
    for a, b, c in sub:
        if indices:
            indices.extend([indices[-1], a, a])
        indices.extend([a, b, c])
    if len(v) >= 65536 or max(indices) >= len(v) or not np.isfinite(v).all():
        raise ValueError("Invalid subdivided geometry")
    new_faces = bytearray()
    for i, tri in enumerate(sub):
        new_faces += struct.pack("<4HII5f", *tri, 0, 0, i, 1, 0, 0, 0, 0)
    for i in range(len(faces), nf):
        f = bytearray(m[fo + i * 36 : fo + (i + 1) * 36])
        struct.pack_into("<I", f, 12, len(new_faces) // 36)
        new_faces += f
    n = len(new_faces) // 36
    out = bytearray(m[:fo]) + new_faces
    struct.pack_into("<4I", out, 192, n, fo, n, len(out))
    out += np.pad(normals, ((0, 0), (0, 1))).astype("<f4").tobytes() + m[no + len(faces) * 16 : vo]
    struct.pack_into("<I", out, 212, len(out))
    struct.pack_into(
        "<5I", out, table + 8, len(v), len(out), len(indices), len(out) + 68 * len(v), len(out) + 48 * len(v)
    )
    out += v.astype("<f4").tobytes() + bytes(len(v) * 20) + np.array(indices, "<u2").tobytes()
    shift = len(out) - (io + ni * 2)
    for j, part in enumerate(parts[1:], 1):
        for field in (3, 5, 6):
            struct.pack_into("<I", out, table + j * 64 + field * 4, part[field] + shift)
    out += m[io + ni * 2 :]
    # Check the encoded strip against the face table, including winding on odd triangles.
    _, _, _, _, size, pos, _ = struct.unpack_from("<7I", out, table)
    strip = struct.unpack_from(f"<{size}H", out, pos)
    triangles = [
        (strip[i + i % 2], strip[i + 1 - i % 2], strip[i + 2])
        for i in range(size - 2)
        if len(set(strip[i : i + 3])) == 3
    ]
    assert triangles == [struct.unpack_from("<3H", out, fo + i * 36) for i in range(len(sub))]
    curved = np.count_nonzero(np.linalg.norm(offset, axis=1) > 1e-6)
    print(f"{nf} -> {n} faces, {curved} curved edges")
    return raw[:start] + out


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
            print(name, end=": ")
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
