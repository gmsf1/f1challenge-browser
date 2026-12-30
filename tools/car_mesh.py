"""Refine the painted body of stock F1 Challenge 4.01 and 4.10 meshes."""

import itertools
import struct
from collections import Counter, defaultdict

import numpy as np


def triangles(data, size, pos):
    strip = struct.unpack_from(f"<{size}H", data, pos)
    return [
        (strip[i + i % 2], strip[i + 1 - i % 2], strip[i + 2])
        for i in range(size - 2)
        if len(set(strip[i : i + 3])) == 3
    ]


def refine(raw):
    start = raw.index(b"CUBE_MTS", 1)
    m = raw[start:]
    modern = raw.startswith(b"CUBE_MTS_4.10")
    header, first, stride = (280, 20, 192) if modern else (184, 4, 176)
    if not m.startswith(b"CUBE_MTS_4.10" if modern else b"CUBE_MTS_4.01"):
        raise ValueError("Unsupported mesh version")
    count, table, nf, fo, nn, no, _, end = struct.unpack_from("<8I", m, header)
    body, remainder = divmod(raw.index(b"WCCARBODY\0", 0, start) - first, stride)
    if remainder or not 0 <= body < count or table != header + 48 or table + count * 64 > len(m):
        raise ValueError("Invalid material table")
    parts = [struct.unpack_from("<7I", m, table + i * 64) for i in range(count)]
    flags, index, nv, vo, ni, io, aux = parts[body]
    if not (
        flags == 386
        and index == body
        and fo == table + count * 64
        and no == fo + nf * 36
        and end == parts[0][3] == no + nn * 16
        and aux == (0 if modern else vo + nv * 48)
        and io == vo + nv * (48 if modern else 68)
        and (not aux or not any(m[aux:io]))
        and all(p[5] + p[4] * 2 == q[3] for p, q in itertools.pairwise(parts))
        and parts[-1][5] + parts[-1][4] * 2 == len(m)
    ):
        raise ValueError("Unexpected mesh layout")

    # The strip determines visible winding. Face records can be reversed or interleaved.
    records = [m[i : i + 36] for i in range(fo, no, 36)]
    lookup = defaultdict(list)
    for i, record in enumerate(records):
        if struct.unpack_from("<I", record, 8)[0] == body:
            lookup[tuple(sorted(struct.unpack_from("<3H", record)))].append(i)
    faces = triangles(m, ni, io)
    if not faces or max(map(max, faces)) >= nv:
        raise ValueError("Invalid body strip")
    rows = []
    for tri in faces:
        matches = lookup[tuple(sorted(tri))]
        if not matches:
            raise ValueError("Body strip disagrees with face table")
        rows.append(matches.pop())
    if any(lookup.values()):
        raise ValueError("Missing body triangles")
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
    mid[:, 3:6] /= np.maximum(1e-9, np.linalg.norm(mid[:, 3:6], axis=1, keepdims=True))
    v = np.concatenate([vertices, mid])
    sub = []
    for a, b, c in faces:
        x, y, z = (mids[tuple(sorted(edge))] for edge in ((a, b), (b, c), (c, a)))
        sub.extend([(a, x, z), (x, b, y), (z, y, c), (x, y, z)])

    def cross(tris):
        p, q, r = v[np.asarray(tris), :3].transpose(1, 0, 2)
        return np.cross(r - p, q - p)

    # Thin panels can fold over. Flatten their shared edges and recheck adjacent panels.
    parent = np.repeat(cross(faces), 4, axis=0)
    centers = np.asarray(sub[3::4]) - nv
    while True:
        v[nv:, :3] = (mid[:, :3] + offset).astype("<f4")
        normals = cross(sub)
        folded = dot(normals, parent).ravel() <= 0
        bad = folded.reshape(-1, 4).any(axis=1)
        if not np.any(offset[centers[bad]]):
            break
        offset[centers[bad]] = 0
    # At float32 precision a few slivers cannot be split. Keep the original triangle.
    rendered = []
    normals = normals[~np.repeat(bad, 4)]
    normals /= np.linalg.norm(normals, axis=1, keepdims=True)
    next_normal = nn
    # Keep original normals because multiple materials may reference the same one.
    for i, row in enumerate(rows):
        original = records[row]
        children = bytearray()
        for a, b, c in [faces[i]] if bad[i] else sub[4 * i : 4 * i + 4]:
            rendered.append((a, b, c))
            face = bytearray(original)
            struct.pack_into("<3H", face, 0, a, b, c)
            if not bad[i]:
                struct.pack_into("<I", face, 12, next_normal)
                next_normal += 1
            children += face
        records[row] = children
    if len(v) >= 65536 or not np.isfinite(v).all():
        raise ValueError("Invalid subdivided geometry")

    return raw[:start] + pack_part(m, header, body, v, rendered, records, normals)


def pack_part(m, header, body, v, rendered, records, normals):
    """Replace one material strip and relocate the untouched parts after the new face table."""
    modern = header == 280
    count, table, _, fo, nn, no, _, end = struct.unpack_from("<8I", m, header)
    parts = [struct.unpack_from("<7I", m, table + i * 64) for i in range(count)]
    indices = []
    for a, b, c in rendered:
        if indices:
            indices.extend([indices[-1], a, a])
        indices.extend([a, b, c])
    out = bytearray(m[:fo]) + b"".join(records)
    n = (len(out) - fo) // 36
    struct.pack_into("<4I", out, header + 8, n, fo, nn + len(normals), len(out))
    out += m[no:end] + np.pad(normals, ((0, 0), (0, 1))).astype("<f4").tobytes()
    struct.pack_into("<I", out, header + 28, len(out))
    for i, (_, _, size, pos, length, ip, extra) in enumerate(parts):
        dest = table + 64 * i + 8
        if i == body:
            vp = len(out)
            out += v.astype("<f4").tobytes()
            ap = 0 if modern else len(out)
            if ap:
                out += bytes(len(v) * 20)
            struct.pack_into("<5I", out, dest, len(v), vp, len(indices), len(out), ap)
            out += np.array(indices, "<u2").tobytes()
        else:
            shift = len(out) - pos
            struct.pack_into(
                "<5I", out, dest, size, len(out), length, ip + shift, extra + shift if extra else 0
            )
            out += m[pos : ip + 2 * length]
    size, pos = struct.unpack_from("<II", out, table + 64 * body + 16)
    assert triangles(out, size, pos) == rendered
    return out


def mclaren_nose(raw):
    """Rejoin the mirrored nose seam and smooth the upper monocoque on MP4/14 through MP4-17."""
    start = raw.index(b"CUBE_MTS", 1)
    if not raw[start:].startswith(b"CUBE_MTS_4.01"):
        raise ValueError("Expected the original McLaren body layout")
    mesh = bytearray(raw)
    count, table = struct.unpack_from("<2I", raw, start + 184)
    part, rem = divmod(raw.index(b"WCCARBODY\0", 0, start) - 4, 176)
    if rem or not 0 <= part < count:
        raise ValueError("Unexpected McLaren material table")
    flags, index, nv, offset, _, ip = struct.unpack_from("<6I", raw, start + table + part * 64)
    if flags != 386 or index != part or ip != offset + 68 * nv:
        raise ValueError("Unexpected McLaren body vertices")
    v = np.ndarray((nv, 12), "<f4", mesh, start + offset)
    x, y, z = v[:, :3].T
    u, t = (v[:, 8:10] + [0, 1]).T * 2048
    panel = (u > 1130) & (u < 1820) & (abs(t - 1010) < 110) & (y > 0.30)
    seam = panel & (abs(x) < 0.0004)
    if not seam.any():
        raise ValueError("Missing McLaren nose seam")
    # Each half of the remastered mesh was subdivided independently.
    x[seam] = 0
    # The cockpit lip normals spill across the long, nearly level nose faces.
    # Retain the vertical return and blend into the original nose and sidewalls.
    top = panel & (v[:, 4] > 0.40) & (y > 0.348) & (z < -0.19)
    width = np.clip((0.218 - abs(x[top])) / 0.045, 0, 1)
    weight = width * np.clip((z[top] + 1.14) / 0.43, 0, 1)
    normal = v[top, 3:6]
    crown = np.stack((0.85 * x[top], np.ones_like(width), 0.07 * z[top]), axis=1)
    normal += weight[:, None] * (crown - normal)
    v[top, 3:6] = normal / np.linalg.norm(normal, axis=1, keepdims=True)
    return bytes(mesh)
