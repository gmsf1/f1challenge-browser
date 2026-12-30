"""Build a separate 1999–2002 preview with 3D trees and upgraded grids."""

import argparse
import hashlib
import io
import math
import re
import shutil
import struct
import tempfile
from pathlib import Path

import mas
import upscale_mas
import numpy as np
from car_mesh import mclaren_nose, pack_part, triangles
from grid_2002 import CONTROLS, EARLY_CONTROLS, paint
from PIL import Image, ImageDraw, ImageFilter


def remodel(raw, part, build):
    start = raw.index(b"CUBE_MTS", 1)
    m = raw[start:]
    header = 280 if m.startswith(b"CUBE_MTS_4.10") else 184
    _, table, _, fo, nn, no, _, _ = struct.unpack_from("<8I", m, header)
    nv, vo, ni, ip = struct.unpack_from("<4I", m, table + 64 * part + 8)
    vertices = np.frombuffer(m, "<f4", nv * 12, vo).reshape(-1, 12)
    verts, faces = build(vertices, triangles(m, ni, ip))
    v = np.asarray(verts, dtype="<f4")
    if not np.isfinite(v).all() or len(v) >= 65536 or np.min(faces) < 0 or np.max(faces) >= len(v):
        raise ValueError("Invalid replacement vertices")
    assert np.allclose(
        [v[:, 1].min(), v[:, 1].max()], [vertices[:, 1].min(), vertices[:, 1].max()], atol=2e-6
    )
    p, q, r = v[np.asarray(faces), :3].transpose(1, 0, 2)
    normals = np.cross(r - p, q - p)
    lengths = np.linalg.norm(normals, axis=1, keepdims=True)
    if np.any(lengths < 1e-10):
        raise ValueError("Collapsed replacement triangle")
    records = [m[i : i + 36] for i in range(fo, no, 36) if struct.unpack_from("<I", m, i + 8)[0] != part]
    for index, tri in enumerate(faces, nn):
        records.append(struct.pack("<3H2xIIf16x", *tri, part, index, 1.0))
    return raw[:start] + pack_part(m, header, part, v, faces, records, normals / lengths)


def tall_tree(raw, template):
    # These taller trees store their crown in four separate image quadrants.
    if len(raw) != 2588 or raw.find(b"CUBE_MTS", 1) != 788 or b"FTREEA.BMP" not in raw[:788]:
        raise ValueError("Expected a four-section elm")
    mesh = bytearray(template)
    mesh[468:480] = raw[1044:1056]  # preserve the scene pivot
    points = np.ndarray((4, 4, 3), "<f4", raw, 788 + 1000, (200, 48, 4))
    quad = np.ndarray((4, 3), "<f4", mesh, 212 + 496, (48, 4))
    quad[:, :2] = np.sign(quad[:, :2]) * np.abs(points[:, :, :2]).max(axis=(0, 1))
    return tree(bytes(mesh))


def grove(v, faces, angle, species):
    # Crossed and double-sided quads share a diagonal midpoint, sometimes offset
    # by a few centimetres to prevent z-fighting. Keep one tree per location.
    trees = []
    for face in faces:
        tri = v[list(face), :3]
        low, high = tri.min(0), tri.max(0)
        x, _, z = (low + high) * 0.5
        height = high[1] - low[1]
        width = math.hypot(*(high - low)[::2])
        if height < 1 or width < 0.5:
            raise ValueError("Expected an upright tree")
        for j, (tx, tz, w, h, bottom) in enumerate(trees):
            if math.hypot(x - tx, z - tz) < 0.22 * width:
                y = min(bottom, float(low[1]))
                trees[j] = tx, tz, max(width, w), max(bottom + h, float(high[1])) - y, y
                break
        else:
            trees.append((float(x), float(z), width, float(high[1]) - float(low[1]), float(low[1])))

    verts, tris = [], []
    for location in trees:
        add_tree(verts, tris, location, angle, species)
    return verts, tris


def add_tree(verts, tris, location, angle, species):
    cx, cz, width, height, bottom = location
    distant = species == "row"
    palm = species == "palm"
    pine = species == "pine"
    phase = (angle + cx + cz) % math.tau
    fork = 0.55 if palm else 0.12 if pine else 0.34

    def vertex(x, h, z, normal, u, t, light):
        color = struct.unpack("<f", bytes([int(light)] * 3 + [0]))[0]
        verts.append([cx + x * width, bottom + h * height, cz + z * width, *normal, color, 0, u, -t, 0, 0])

    def limb(a, end, reach, radius, start, sides):
        j = len(verts)
        for i in range(sides + 1):
            theta = phase + math.tau * i / sides
            c, s = math.cos(theta), math.sin(theta)
            for h, r, offset in [(start, radius, 0), (end, radius * 0.38, reach)]:
                vertex(
                    c * r + offset * math.cos(a),
                    h,
                    s * r + offset * math.sin(a),
                    (c, 0, s),
                    0.50 + 0.009 * c,
                    0.035 if not offset and h == 0 else 0.13,
                    175 + 60 * c,
                )
            if i:
                tris.extend([(j, j + 2, j + 1), (j + 1, j + 2, j + 3)])
                j += 2

    limb(phase, fork + 0.21, 0, 0.035 if palm else 0.025, 0, 8)
    if not palm and not pine and not distant:
        for i in range(5):
            limb(phase + i * math.tau / 5, 0.52 + 0.06 * (i % 2), 0.21, 0.014, fork - 0.035 + 0.016 * i, 5)

    # Wrap an uneven crown around the trunk. The outer boughs below break
    # up the silhouette and reveal darker leaves behind gaps in the canopy.
    if not palm and not distant:
        rings = (
            ((0.16, 0.20), (0.40, 0.15), (0.66, 0.095), (0.85, 0.025))
            if pine
            else ((0.45, 0.115), (0.55, 0.235), (0.69, 0.21), (0.80, 0.09))
        )
        first = len(verts)
        for level, (h, radius) in enumerate(rings):
            for i in range(9):
                a = phase + i * math.tau / 8 + level * 0.21
                c, s = math.cos(a), math.sin(a)
                r = radius * (1 + 0.15 * math.sin(3 * a + level))
                vertex(
                    r * c,
                    h + 0.025 * math.cos(5 * a),
                    r * s,
                    (0.8 * c, 0.6, 0.8 * s),
                    0.5 + 0.32 * math.cos(i * math.pi / 2),
                    h,
                    116 + 31 * level + 25 * c,
                )
                if level and i:
                    j = first + level * 9 + i - 10
                    tris.extend([(j, j + 1, j + 9), (j + 9, j + 1, j + 10)])

    for i in range(8 if distant else 14):
        a = phase + i * 2.39996
        c, s = math.cos(a), math.sin(a)
        upper = i >= (4 if distant else 7)
        reach = (0.39 if upper else 0.51) * (0.95 + 0.07 * math.sin(7 * a))
        if palm:
            base, top, spread = 0.49, 0.83 if not upper else 1, 0.15
        elif pine:
            base, top, spread = (0.43, 1, 0.22) if upper else (0.065, 0.70, 0.37)
        else:
            base, top, spread = (0.53, 1, 0.27) if upper else (0.34, 0.82, 0.315)
        j = len(verts)
        # Fold each bough back at both edges and tilt it out from the core.
        for side in (-1, 0, 1):
            for high in (0, 1):
                h = top if high else base
                if i != 7 and high:
                    h -= 0.075 * math.sin(2 * a) ** 2
                r = reach * ((0.70 if high else 0.34) if palm else (0.46 if high else 0.81))
                if not palm and not pine:
                    r = reach * (0.83 if high else 0.65)
                r -= 0.115 * abs(side)
                vertex(
                    c * r - s * spread * side,
                    h,
                    s * r + c * spread * side,
                    (c * 0.8, 0.6, s * 0.8),
                    (side + 1) / 2,
                    1 if high else 0.42 if palm else 0.06 if pine else 0.17,
                    (219 if high else 130) + 30 * c + 6 * side,
                )
            if side > -1:
                tris.extend(
                    [(j, j + 1, j + 2), (j + 2, j + 1, j + 3), (j + 2, j + 1, j), (j + 3, j + 1, j + 2)]
                )
                j += 2


def tree(raw, species="elm"):
    start = raw.index(b"CUBE_MTS", 1)
    if not raw.startswith(b"CUBE_MTS_4.10") or not raw[start:].startswith(b"CUBE_MTS_4.10"):
        raise ValueError("Expected a 4.10 tree mesh")
    if species == "row":
        for letter, texture in zip(b"ABC", (b"TREEA", b"TREEF", b"TREEC"), strict=True):
            old = b"TREWALL" + bytes([letter])
            raw = (
                raw[:start]
                .replace(old + b".BMP", texture + b".BMP" + bytes(3))
                .replace(old, texture + bytes(3))
                + raw[start:]
            )
    count, table = struct.unpack_from("<2I", raw, start + 280)
    x, _, z = struct.unpack_from("<3f", raw, start + 256)
    for i in range(count):
        flags, index = struct.unpack_from("<2I", raw, start + table + 64 * i)
        if flags != 128 or index != i:
            raise ValueError("Unexpected tree material")
        raw = remodel(raw, i, lambda v, f: grove(v, f, x + z, species))
    return raw


def steering(v, faces, team, controls):
    verts = list(v)
    buttons, dials = controls
    # Intersect the control centres with the frontmost face. Some wheels map both
    # sides onto the same bitmap, and the Sauber reverses the horizontal axis.
    surface = v[np.asarray(faces)]
    uv = (surface[:, :, 8:10] + [0, 1]) * 512
    matrix = np.concatenate((uv, np.ones((*uv.shape[:2], 1))), axis=2)
    valid = abs(np.linalg.det(matrix)) > 1e-5
    inverse = np.linalg.inv(matrix[valid])
    xyz = inverse @ surface[valid, :, :3]
    for px, py in buttons + dials:
        dial = (px, py) in dials
        radius, depth = (0.008, 0.007) if dial else (0.0045, 0.004)
        point = np.array([px, py, 1])
        inside = (point @ inverse >= -1e-5).all(axis=1)
        if not inside.any():
            raise ValueError(f"{team} wheel has no surface at {px}, {py}")
        planes = xyz[inside]
        plane = planes[np.argmax((point @ planes)[:, 2])]
        cx, cy, cz = point @ plane
        if not 0.002 < cz < 0.018:
            raise ValueError(f"Unexpected {team} control depth")
        to_uv = np.linalg.inv(plane[:2, :2])
        center = len(verts)
        for scale, rise, slope in [(0, 1, 0), (0.8, 0.93, 0.38), (1, 0.66, 0.92), (1.03, -0.1, 1)]:
            for i in range(16 if scale else 1):
                a = i * math.tau / 16
                c, s = math.cos(a), math.sin(a)
                x, y = cx + radius * scale * c, cy + radius * scale * s
                u, t = [px, py] + [x - cx, y - cy] @ to_uv
                verts.append(
                    [
                        x,
                        y,
                        cz + rise * depth,
                        slope * c,
                        slope * s,
                        math.sqrt(1 - slope * slope),
                        *v[0, 6:8],
                        u / 512,
                        t / 512 - 1,
                        0,
                        0,
                    ]
                )
        for i in range(16):
            j, k = center + 1 + i, center + 1 + (i + 1) % 16
            faces.append((center, k, j))
            for a, b in [(j, k), (j + 16, k + 16)]:
                faces.extend([(a, b, a + 16), (a + 16, b, b + 16)])
    assert len(verts) == len(v) + 49 * (len(buttons) + len(dials))
    extra = np.asarray(verts[len(v) :])
    assert (extra[:, :3] >= v[:, :3].min(axis=0)).all() and (extra[:, :3] <= v[:, :3].max(axis=0)).all()
    assert (np.abs(extra[:, 8:10]) <= 1).all()
    return verts, faces


def wing(v, faces):
    # Retain the endplates. Loft each of the three foil profiles between the original mounts.
    verts = list(v)
    faces = [t for t in faces if max(v[list(t), 0]) - min(v[list(t), 0]) < 0.6]
    for upper, lower in [
        ([56, 23, 21, 17, 18], [24, 26, 28, 30]),
        ([36, 34, 32], [38, 40, 42]),
        ([48, 46, 44], [50, 52, 54]),
    ]:
        for side, ids in [(1, upper), (-1, lower)]:
            profile = v[ids].copy()
            if ids[0] == 56:  # Continue the upper livery across the seam at the nose.
                profile[0, 9] = profile[1, 9]
            # Cut corners twice, keeping the leading and trailing edges joined exactly.
            for _ in range(2):
                a, b = profile[:-1], profile[1:]
                curve = np.stack((0.75 * a + 0.25 * b, 0.25 * a + 0.75 * b), axis=1)
                profile = np.vstack((profile[0], curve.reshape(-1, 12), profile[-1]))
            dy, dz = np.gradient(profile[:, 1:3], axis=0).T
            for i, row in enumerate(profile):
                n = side * np.array([0, dz[i], -dy[i]]) / math.hypot(dy[i], dz[i])
                j = len(verts)
                for sign in (-1, 1):
                    p = row.copy()
                    p[0], p[3:6], p[8] = sign * abs(row[0]), n, v[17 if side * sign < 0 else 20, 8]
                    verts.append(p)
                if i:
                    for tri in [(j - 2, j - 1, j), (j, j - 1, j + 1)]:
                        faces.append(tri if side == 1 else tri[::-1])
    return verts, faces


def repack(source, dest, edits, paint_strength=None, files=None):
    if files is None:
        data, base, entries = mas.read(source)
        files = {e["name"]: mas.blob(data, base, e) for e in entries}
    for name, transform in edits.items():
        files[name] = transform(files[name])
    if paint_strength is not None:
        for name, raw in files.items():
            if name.endswith(".MTS"):
                files[name] = soften_paint(raw, paint_strength)
    if dest != source and dest.exists():
        raise FileExistsError(dest)
    dest.write_bytes(mas.pack(source, files.__getitem__))
    data, base, entries = mas.read(dest)
    assert len(entries) == len(files)
    assert all(mas.blob(data, base, e) == files[e["name"]] for e in entries)


def bitmap(image):
    out = io.BytesIO()
    image.save(out, "BMP")
    return out.getvalue()


def mp417_maps(source):
    # The all-car remaster already doubles body, wing and steering maps.
    data, base, entries = mas.read(source)
    body = next(e for e in entries if e["name"] == "COULTHARD.BMP")
    stock = struct.unpack_from("<i", mas.blob(data, base, body), 18)[0] == 1024
    targets = r"(COULTHARD|RAIKKONEN)(ARMS|HELMET)"
    if stock:
        targets += r"|(COULTHARD|RAIKKONEN)(WING)?|MCLARENSTEERING"
    skip = rf"^(?!(?:{targets})\.BMP$)"
    options = upscale_mas.options([str(source), "--max-out", "4194304", "--skip", skip])
    if not (Path(upscale_mas.BIN) / "realesrgan-ncnn-vulkan").is_file():
        options.method = "lanczos"
    files, _ = upscale_mas.enhance(source, options)
    return files


def mp417_suit(raw):
    image = Image.open(io.BytesIO(raw))
    if image.size != (256, 256):
        raise ValueError("Expected the stock MP4-17 driver map")
    # Both legs occupy just rows 150–172. Increase vertical detail without widening the atlas.
    image = image.convert("RGB").resize((256, 1024), Image.Resampling.BICUBIC)
    y, x = np.mgrid[150 * 4 : 177 * 4, 16:240]
    t = (y + 0.5) / 4 - 150
    leg = abs(x + 0.5 - 129) - 50
    # The gap above the wheel shows rows 166–169. Keep the knee folds visible in shadow.
    light = 19 + 100 * np.exp(-((leg / 30) ** 2)) * np.clip((24 - t) / 10, 0.25, 1)
    for row, slope in ((5, 0.06), (11, -0.04), (15, 0.035), (17.5, -0.025), (19, 0.045)):
        crease = (t - row - slope * leg - 0.0006 * leg**2) / 0.45
        light *= 1 - 0.42 * np.exp(-(crease**2)) + 0.17 * np.exp(-((crease - 1.2) ** 2))
    light += 18 * np.exp(-((leg + 20) ** 2) / 2)
    cloth = light[:, :, None] * [0.94, 0.97, 1]
    image.paste(Image.fromarray(cloth.astype(np.uint8)), (16, 150 * 4))
    return bitmap(image)


def foliage(name, shade=None):
    image = Image.open(Path(__file__).parent / "assets" / name)
    if shade:
        # Separate maps for the other rows of trees. Preserve the exact chroma key.
        pixels = np.array(image)[:, ::-1]
        leaves = np.any(pixels != [255, 0, 255], axis=2)
        pixels[leaves] = np.clip(pixels[leaves] * shade, 0, 255)
        image = Image.fromarray(pixels)
    return bitmap(image)


def tread(raw):
    # Dry compound only. Magenta slots expose the recessed black layer below.
    rubber = np.array(Image.open(io.BytesIO(raw)).convert("RGB"))
    if rubber.shape != (128, 128, 3):
        raise ValueError("Expected the stock dry tread")
    slots = np.all(rubber == [255, 0, 255], axis=2)
    if not slots.any() or not np.all(slots == slots[:, :1]):
        raise ValueError("Unexpected dry tyre grooves")
    rows = np.where(slots[:, 0])[0]
    distance = np.min(abs(np.arange(128)[:, None] - rows), axis=1)
    noise = np.random.default_rng(25)
    wear = noise.normal(0, 3, (128, 1)) + noise.normal(0, 4, (128, 128))
    wear += (5 * np.exp(-distance / 4) - 13 * np.exp(-distance / 1.2))[:, None]
    worn = np.clip(rubber.astype(float) * 0.88 + wear[:, :, None], 0, 255).astype("uint8")
    worn[slots] = rubber[slots]
    return bitmap(Image.fromarray(worn))


def toyota_paint(image):
    # TF102 #25 garage photo and McNish race reference linked in docs/guide.md.
    pixels = np.array(image)
    r, g, b = pixels.transpose(2, 0, 1)
    red = (r > 80) & (g < r * 0.83) & (b < r * 0.72)
    pixels[red] = np.clip(pixels[red] * [0.84, 0.78, 0.82] + r[red, None] * [0, 0.025, 0.115], 0, 255)
    blue = (b > 65) & (r < b * 0.55) & (g < b * 0.65)
    pixels[blue] = pixels[blue] * [0.72, 0.8, 0.82] + b[blue, None] * [0.02, 0.26, 0.02]
    return Image.fromarray(pixels)


def decals(image):
    pixels = np.array(image)
    # Remove the yellow backing without painting over the blue ink or panel lines.
    for x, y in [(888, 1834), (888, 60)]:
        panel = pixels[y : y + 157, x : x + 167]
        yellow = np.maximum(0, panel[:, :, 0].astype(float) - panel[:, :, 2])
        lift = np.clip(yellow / 20, 0, 1) * (panel[:, :, 1] > 120)
        panel[:] = np.clip(panel + lift[:, :, None] * [27, 30, 47], 0, 255)
    image = Image.fromarray(pixels)

    # Both noses share the cockpit and tip. Only the band containing the race number
    # switches UV islands on #25. Match the artwork across both joins.
    for cy in (1009, 1257):
        nose = image.crop((1460, cy - 100, 2048, cy + 100)).transpose(Image.Transpose.ROTATE_270)
        if not (nose.getpixel((100, 145))[0] > 165 and nose.getpixel((65, 280))[1] < 100):
            raise ValueError("Expected the original TF102 nose layout")
        mask = Image.new("L", nose.size, 0)
        brush = ImageDraw.Draw(mask)
        brush.polygon([(0, 162), (200, 9), (200, 433), (0, 555)], 255)
        # Tapered strokes across the top of the access cover and the white nose cap.
        for base, slope in [(161, 0.76), (555, 0.61)]:
            for offset, width, color, start, end in [
                (-17, 3, 255, 15, 83),
                (-10, 2, 255, 52, 190),
                (-6, 5, 255, 0, 123),
                (-4, 3, 255, 133, 199),
                (4, 7, 0, 0, 139),
                (8, 2, 0, 88, 178),
                (12, 1, 0, 34, 96),
                (16, 2, 0, 135, 198),
            ]:
                a, z = base + offset - start * slope, base + offset - end * slope
                if base == 555:
                    color = 255 - color
                brush.polygon([(start, a), (end, z), (start + 12, a + width - 12 * slope)], color)
        y, x = np.mgrid[:588, :200]
        width = np.interp(y, [0, 180, 410, 588], [99, 83, 61, 46])
        side = abs(x - 100) / width
        shine = 1 - 0.14 * side**3 + 0.12 * np.exp(-(((side - 0.81) / 0.08) ** 2))
        shade = shine * (1 - 0.38 * np.exp(-(((y - 190) / 2.1) ** 2)))
        opacity = np.array(mask.filter(ImageFilter.GaussianBlur(0.6))) / 255
        paint = [247, 248, 249] - opacity[:, :, None] * [29, 226, 217]
        cover = Image.fromarray(np.clip(paint * shade[:, :, None], 0, 255).astype("uint8"))
        # Extract the original white sponsor lettering. Give the number a fine dark keyline.
        ink = nose.getchannel("G").point(lambda v: min(255, max(0, (v - 32) * 1.22)))
        ImageDraw.Draw(ink).polygon([(112, 475), (129, 462), (129, 475)], 0)
        for box in [(50, 199, 150, 266), (63, 269, 137, 322), (68, 330, 132, 417), (68, 428, 128, 475)]:
            logo = ink.crop(box)
            if box[1] == 269:
                cover.paste((104, 65, 69), box, logo.filter(ImageFilter.MaxFilter(3)))
                logo = logo.filter(ImageFilter.MinFilter(3))
            cover.paste((249, 249, 247), box, logo)
        draw = ImageDraw.Draw(cover)
        draw.ellipse((54, 34, 146, 166), outline=(131, 112, 112), width=1)
        for cx in (62, 138):
            draw.ellipse((cx - 6, 178, cx + 6, 190), fill=(159, 157, 150))
            draw.ellipse((cx - 4, 179, cx + 4, 188), fill=(38, 35, 37))
            draw.ellipse((cx - 2, 180, cx + 2, 182), fill=(216, 220, 225))
        # Keep the original Toyota badge in the middle of the white tip.
        area = np.clip(np.minimum(y / 24, (1.04 - side) * 19), 0, 1)
        area *= np.clip((533 + (100 - x) * 0.61 - y) / 10, 0, 1)
        area[(y >= 517) & (x + y > 606) & (abs(x - 100) < 19)] = 0
        nose.paste(cover, mask=Image.fromarray((area * 255).astype("uint8")))
        image.paste(nose.transpose(Image.Transpose.ROTATE_90), (1460, cy - 100))
    return image


def bodywork(raw):
    # Coordinates in the 2x Toyota atlas. Both cockpit cameras use this nose island.
    image = Image.open(io.BytesIO(raw)).convert("RGB")
    if image.size not in ((2048, 2048), (1024, 1024)):
        raise ValueError("Expected the TF102 livery")
    size = image.size
    if size[0] == 1024:
        image = image.resize((2048, 2048), Image.Resampling.LANCZOS)
    pixels = np.array(decals(toyota_paint(image)))
    y, x = np.mgrid[860:1150, 960:1640]
    across = np.abs(y - 1009)
    width = np.interp(x, [960, 1180, 1320, 1490, 1640], [121, 122, 107, 82, 62])
    # Bake the curved flanks and the recess around the cockpit, leaving sponsor art in place.
    side = np.minimum(across / width, 1)
    shade = 0.99 - 0.21 * side**3 - 0.14 * np.exp(-(((x - 1170) / 65) ** 2))
    shade += 0.042 * np.exp(-(((side - 0.65) / 0.105) ** 2))
    blend = np.clip(np.minimum(width - across, np.minimum(x - 960, 1640 - x)) / 12, 0, 1)
    patch = pixels[860:1150, 960:1640]
    patch[:] = np.clip(patch * (1 + (shade - 1) * blend)[:, :, None], 0, 255)
    # Woven carbon lip along the tub and the inner return beneath the windscreen.
    rim = np.interp(across, [0, 40, 63, 80, 95, 112], [1192, 1195, 1186, 1173, 1135, 975])
    weave = 35 + 10 * np.sin((x + y) * 0.94) * np.sign(np.cos((x - y) * 0.62)) + 9 * np.cos((x - y) * 0.96)
    lip = (x < rim) & (x > 975) & (across < 109)
    patch[lip] = np.clip(weave[lip, None] + [0, 3, 6], 0, 255)
    image = Image.fromarray(pixels)
    draw = ImageDraw.Draw(image)
    for sign in (-1, 1):
        points = [
            (x, 1009 + sign * y) for x, y in [(1130, 104), (1210, 97), (1350, 84), (1490, 68), (1550, 63)]
        ]
        draw.line(points, (145, 151, 154), 2)
        for x, y in points[1:-1]:
            draw.ellipse((x - 4, y - 4, x + 4, y + 4), (37, 40, 45))
            draw.ellipse((x - 3, y - 3, x + 2, y + 2), (190, 196, 199))
            draw.line((x - 1, y + 1, x + 1, y - 1), (36, 39, 42), 2)

    return bitmap(image if size[0] == 2048 else image.resize(size, Image.Resampling.LANCZOS))


def soften_paint(raw, strength):
    # MTS 4.01 stores optional texture names before the colour vectors.
    # Only change specular RGB. Retain ambient, diffuse, alpha and the exponent.
    end = raw.index(b"CUBE_MTS", 1)
    for match in re.finditer(rb"(?:WCCARBODY|WCWING)\x00", raw[:end]):
        offset = match.start()
        if raw.startswith(b"CUBE_MTS_4.10"):
            colors = offset + 36
        else:
            # F2000 shadow wings have a second diffuse texture slot.
            slots = struct.unpack_from("<I", raw, offset + 32)[0]
            if slots not in (1, 2):
                raise ValueError("Unknown MTS texture layout")
            layers = struct.unpack_from("<I", raw, offset + 40 + 32 * slots)[0]
            if layers not in (0, 1):
                raise ValueError("Unknown MTS environment map layout")
            colors = offset + 48 + 32 * (slots + layers)
        spec = colors + 32
        if spec + 12 > end or struct.unpack_from("<3f", raw, spec) != (1, 1, 1):
            raise ValueError("Expected stock body and wing specular colours")
        raw = raw[:spec] + struct.pack("<3f", strength, strength, strength) + raw[spec + 12 :]
    return raw


def upgrade_team(source, dest):
    team, chassis = source.parts[-3:-1]
    wheel_part = int(team == "Ferrari" or (team == "Sauber" and not chassis.startswith("2002_")))
    drivers = sorted(p for p in source.parent.iterdir() if p.suffix.lower() == ".veh")
    if len(drivers) != 2:
        raise ValueError(f"Expected two cars in {source}")
    edits = {}
    for driver in drivers:
        config = driver.read_text("latin1")
        livery = re.search(r'^DefaultLivery\s*=\s*"([^"]+)"', config, re.IGNORECASE | re.MULTILINE)
        model = re.search(r"^GenString\s*=\s*(\w{4})", config, re.IGNORECASE | re.MULTILINE)
        if not livery or not model:
            raise ValueError(f"Missing livery or mesh in {driver}")
        name = livery[1].upper()
        model = model[1].upper()
        edits[name + ".BMP"] = (
            bodywork if team == "Toyota" else lambda raw: bitmap(paint(raw, team, chassis, False))
        )
        edits[name + "WING.BMP"] = lambda raw: bitmap(
            toyota_paint(Image.open(io.BytesIO(raw)).convert("RGB"))
            if team == "Toyota"
            else paint(raw, team, chassis, True)
        )
        controls = CONTROLS if chassis.startswith("2002_") or name == "HAKKINEN" else EARLY_CONTROLS
        edits[model + "SWA.MTS"] = lambda raw, layout=controls[team]: remodel(
            raw, wheel_part, lambda v, f: steering(v, f, team, layout)
        )
        if team == "McLaren":
            edits[model + "VA.MTS"] = edits[model + "CPIT.MTS"] = mclaren_nose
            if chassis == "2002_MP4-17":
                edits[name + "DRIVER.BMP"] = mp417_suit
    if sum(key.endswith("SWA.MTS") for key in edits) != 2:
        raise ValueError(f"Expected separate wheel meshes for both drivers in {source}")
    if team == "Toyota":

        def rear_wing(raw):
            if (
                hashlib.sha256(raw).hexdigest()
                != "40e371eb9b7df3a411fd1e87fb67b20811026180935e2fbf512afebc133d768e"
            ):
                raise ValueError("Expected the original #25 TF102 rear wing")
            return remodel(raw, 1, wing)

        edits["MG25RWA.MTS"] = rear_wing
    if chassis == "2002_MP4-17":
        repack(source, dest, edits, paint_strength=0.26, files=mp417_maps(source))
    else:
        repack(source, dest, edits, paint_strength=0.19 if team == "McLaren" else 0.12)


# Only single-tree texture layouts. Keep mixed scenery, shadows and collision meshes intact.
TREE_MAPS = {
    "Australia": "TREEA TREEC TREEF TREPLM TREWALLA TREWALLB TREWALLC",
    "Austria": "TREEA TREEB",
    "Belgium": "TREEG TREEH TREEI",
    "Canada": "TREE01 TREE03 TREE04",
    "Europe": "PTREE",
    "France": "TREEA TREEB",
    "Germany": "TREEN",
    "Hungary": "TREE01 TREE02",
    "Italy": "TREEC TREED",
    "Japan": "TREE3 TREE5 TREE6",
    "Malaysia": "TREEA TREEB TREEC",
    "Monaco": "TREEE",
    "San_Marino": "TREEA TREEF PTREE",
    "United_States": "TREEA TREEB TREEI",
}


def build_trees(game):
    circuits = game / "SeasonData/Circuits"
    for place, materials in TREE_MAPS.items():
        root = circuits / place
        archives = {place.lower(), "2000_monza", "2001_hockenheim", "2001_nurburgring"}
        fixed = set()
        for path in sorted(root.rglob("*.[Mm][Aa][Ss]")):
            if path.stem.lower() not in archives:
                continue
            data, base, entries = mas.read(path)
            edits = {}
            if place == "Australia":
                template = mas.blob(data, base, next(e for e in entries if e["name"] == "BTREE05.MTS"))
            for entry in entries:
                name = entry["name"]
                if place == "Australia" and name.startswith("BFTREE"):
                    edits[name] = lambda raw, template=template: tall_tree(raw, template)
                    continue
                if not re.fullmatch(r"(?:(?:LP|B|P)?TREE(?:[ADFPX]|TREE|WALL)?\d*|TRESTMP\d+)\.MTS", name):
                    continue
                raw = mas.blob(data, base, entry)
                count = struct.unpack_from("<I", raw, 16)[0]
                if not raw.startswith(b"CUBE_MTS_4.10") or raw.index(b"CUBE_MTS", 1) != 20 + count * 192:
                    continue
                textures = {
                    raw[i : i + 32].split(b"\0")[0].decode("latin1") for i in range(20, 20 + count * 192, 192)
                }
                if not textures or not textures.issubset(materials.split()):
                    continue
                species = "elm"
                if name.startswith("LPTREEWALL"):
                    species = "row"
                elif place == "Malaysia" or "TREPLM" in textures:
                    species = "palm"
                elif (
                    place in ("Belgium", "Germany")
                    or "PTREE" in textures
                    or (place == "Austria" and "TREEA" in textures)
                ):
                    species = "pine"
                edits[name] = lambda raw, kind=species: tree(raw, kind)
            if edits:
                print(path.name, len(edits), flush=True)
                repack(path, path, edits)
                fixed.update(name.encode() for name in edits)
        if not fixed or (place == "Australia" and len(fixed) != 156):
            raise ValueError(f"Unexpected tree set at {place}")
        for scene in root.glob("*/*.[Ss][Cc][Nn]"):
            scn = scene.read_bytes()

            def stationary(match, fixed=fixed):
                if match[1].upper() in fixed:
                    return match[0].replace(b"Billboard=True", b" " * 14)
                return match[0]

            updated = re.sub(
                rb"Billboard=True[^{}]*?MeshFile=(\w+\.MTS)\b", stationary, scn, flags=re.IGNORECASE
            )
            if updated != scn:
                scene.write_bytes(updated)

    atlas = circuits / "Australia/Australiamap.mas"
    repack(
        atlas,
        atlas,
        {
            "TREEA.BMP": lambda _: foliage("elm.png"),
            "TREPLM.BMP": lambda _: foliage("palm.png"),
            "TREEF.BMP": lambda _: foliage("elm.png", (0.74, 0.82, 0.86)),
            "TREEC.BMP": lambda _: foliage("elm.png", (0.89, 0.91, 0.76)),
        },
    )


def build(game):
    build_trees(game)

    for year in range(1999, 2003):
        teams = sorted(game.glob(f"SeasonData/Vehicles/*/{year}_*/TEAM.MAS"))
        expected = (
            CONTROLS.keys()
            if year == 2002
            else EARLY_CONTROLS.keys() - {"Jaguar" if year == 1999 else "Stewart"}
        )
        if len(teams) != 11 or {p.parts[-3] for p in teams} != expected:
            raise ValueError(f"Expected all eleven stock {year} teams")
        for archive in teams:
            print(archive.parent.name, flush=True)
            upgrade_team(archive, archive)
    common = game / "SeasonData/Vehicles/cmaps.mas"
    repack(common, common, {"TREAD.BMP": tread, "TREAD00.BMP": tread})
    plr = game / "Save/GMS/GMS.PLR"
    if plr.exists():
        plr.write_bytes(
            plr.read_bytes()
            .replace(rb"FERRARI\2002_F2002\2002_FERRARI01.VEH", rb"TOYOTA\2002_TF102\2002_TOYOTA25.VEH")
            .replace(b'Driver Name="Michael Schumacher"', b'Driver Name="Allan McNish"')
        )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("game", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    game, output = args.game.resolve(), args.output.resolve()
    if output.exists() or output.is_relative_to(game):
        parser.error("Choose a new folder outside the original game")
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as tmp:
        preview = Path(tmp) / "game"
        shutil.copytree(game, preview)
        build(preview)
        preview.rename(output)
    print(f"Trees at 14 circuits and all 88 cars from 1999–2002 ready in {output}")
