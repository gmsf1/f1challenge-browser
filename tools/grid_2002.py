"""Livery and cockpit details for the 1999–2002 grids."""

import io

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

# Pushbuttons and rotary switches, in 512 x 512 wheel coordinates.
CONTROLS = {
    "Arrows": (
        [(132, 162), (136, 240), (379, 162), (377, 235)],
        [(192, 324), (212, 381), (320, 324), (301, 381), (256, 420)],
    ),
    "BAR": ([(79, 39), (115, 20), (393, 19), (432, 41), (175, 336), (200, 352), (308, 353), (335, 336)], []),
    "Ferrari": (
        [(72, 59), (440, 59), (153, 285), (358, 285), (152, 385), (361, 386)],
        [(178, 332), (258, 334), (333, 331), (214, 381), (298, 381), (258, 420)],
    ),
    "Jaguar": ([(126, 70), (126, 125), (385, 72), (122, 244), (395, 245), (191, 328), (322, 328)], []),
    "Jordan": (
        [(114, 81), (147, 74), (174, 144), (365, 74), (398, 81), (336, 144), (193, 367), (321, 365)],
        [],
    ),
    "McLaren": (
        [(125, 96), (157, 140), (115, 205), (380, 103), (390, 196), (335, 140)],
        [(160, 407), (224, 471), (290, 471), (345, 407)],
    ),
    "Minardi": ([], [(224, 360), (224, 406), (294, 360), (294, 406)]),
    "Renault": ([(107, 36), (405, 36), (110, 230), (403, 229)], [(136, 354), (378, 354), (257, 374)]),
    "Sauber": (
        [(153, 130), (184, 143), (154, 171), (359, 130), (328, 143), (359, 171)],
        [(158, 409), (186, 460), (254, 430), (322, 460), (350, 409)],
    ),
    "Williams": (
        [
            (134, 87),
            (372, 87),
            (147, 123),
            (359, 122),
            (158, 161),
            (352, 161),
            (159, 202),
            (352, 202),
            (134, 267),
            (377, 267),
            (132, 365),
            (376, 346),
        ],
        [],
    ),
    "Toyota": (
        [
            (128, 79),
            (384, 78),
            (153, 126),
            (358, 126),
            (140, 247),
            (371, 245),
            (174, 396),
            (340, 396),
            (205, 453),
            (307, 455),
        ],
        [(189, 340), (329, 340), (224, 407), (293, 407)],
    ),
}

# Earlier wheel atlases. Ferrari uses its original layout across all four seasons.
EARLY_CONTROLS = {
    "Arrows": CONTROLS["Arrows"],
    "BAR": ([(114, 37), (397, 37), (174, 333), (194, 360), (318, 360), (340, 332)], []),
    "Benetton": ([(107, 37), (405, 37), (110, 230), (403, 229)], [(257, 370)]),
    "Ferrari": CONTROLS["Ferrari"],
    "Jordan": CONTROLS["Jordan"],
    "McLaren": (
        [(130, 83), (382, 83), (118, 165), (391, 157), (159, 118), (324, 118)],
        [(150, 329), (225, 371), (287, 371), (362, 330)],
    ),
    "Jaguar": CONTROLS["Jaguar"],
    "Minardi": ([(138, 196), (375, 191), (216, 337), (299, 337)], []),
    "Prost": ([(128, 60), (160, 122), (375, 60), (353, 122), (129, 202), (378, 202)], [(256, 385)]),
    "Sauber": ([(67, 40), (442, 40)], [(256, 365)]),
    "Stewart": CONTROLS["Jaguar"],
    "Williams": (
        [
            (153, 79),
            (356, 79),
            (153, 125),
            (356, 121),
            (153, 168),
            (356, 168),
            (141, 227),
            (369, 224),
            (130, 294),
            (383, 286),
            (130, 352),
            (370, 340),
        ],
        [],
    ),
}

# Source paint sample, target midtone. Weight nearby colours so antialiased
# lettering, emblems, shaded panels and the brighter decal inks survive.
PAINT = {
    "Benetton": [((0, 143, 238), (10, 129, 211))],
    "Prost": [((0, 19, 99), (8, 25, 86))],
    "Stewart": [((255, 255, 255), (239, 240, 237))],
    "1999_FW21": [((255, 0, 0), (222, 19, 26)), ((255, 255, 255), (242, 242, 237))],
    "1999_M01": [((6, 11, 71), (12, 21, 65)), ((255, 255, 255), (241, 243, 249))],
    "2000_M02": [((165, 171, 0), (157, 155, 6)), ((240, 240, 0), (236, 221, 14))],
    "Arrows": [((255, 124, 13), (239, 114, 19))],
    "BAR": [((255, 255, 255), (239, 239, 235)), ((245, 28, 38), (208, 22, 40))],
    "Ferrari": [((248, 20, 24), (215, 14, 24))],
    "Jaguar": [((18, 112, 78), (9, 94, 62)), ((0, 53, 30), (3, 45, 33))],
    "Jordan": [((255, 233, 0), (249, 207, 9))],
    "McLaren": [
        ((255, 255, 255), (218, 222, 225)),
        ((155, 172, 187), (151, 156, 162)),
        ((231, 0, 0), (255, 54, 16)),
    ],
    "Minardi": [((31, 30, 32), (20, 22, 26)), ((240, 0, 0), (204, 9, 22))],
    "Renault": [((0, 164, 255), (20, 130, 212)), ((255, 223, 69), (249, 211, 46))],
    "Sauber": [((0, 22, 179), (12, 33, 136)), ((0, 206, 209), (1, 173, 178))],
    "Williams": [((0, 32, 99), (13, 33, 75)), ((255, 255, 255), (242, 242, 237))],
}

# Centre of each nose panel, half-width at the tub, joint and tip, and
# longitudinal position of the quick-release seam in the 2048px body atlas.
NOSES = {
    "Arrows": ((1009, 1254), 106, 78, 45, 1606),
    "BAR": ((1010, 1252), 111, 73, 44, 1622),
    "Ferrari": ((1007, 1251), 116, 76, 43, 1659),
    "Jaguar": ((1010, 1258), 107, 76, 48, 1591),
    "Jordan": ((1010, 1224), 99, 77, 42, 1599),
    "McLaren": ((1010,), 119, 76, 46, 1642),
    "Minardi": ((1013,), 109, 75, 40, 1609),
    "Renault": ((1009, 1255), 106, 82, 45, 1567),
    "Sauber": ((1009, 1254), 101, 78, 48, 1604),
    "Williams": ((1013, 1250), 119, 85, 48, 1583),
}


# A single centre denotes a separate bitmap per driver.
EARLY_NOSES = {
    "Arrows": ((1010, 1254), 106, 78, 45, 1635),
    "BAR": ((1010, 1255), 111, 75, 46, 1643),
    "Benetton": ((1010,), 119, 80, 47, 1632),
    "Ferrari": ((1007, 1251), 116, 76, 43, 1650),
    "Jaguar": ((1010,), 107, 76, 48, 1647),
    "Jordan": ((1010,), 99, 77, 42, 1646),
    "McLaren": NOSES["McLaren"],
    "Minardi": ((1013,), 109, 75, 40, 1620),
    "Prost": ((1009,), 106, 82, 45, 1640),
    "Sauber": ((1009, 1254), 101, 78, 48, 1626),
    "Stewart": ((1009,), 112, 80, 47, 1650),
    "Williams": ((1013,), 119, 85, 48, 1606),
    "1999_BAR001": ((1010,), 111, 75, 46, 1643),
    "1999_C18": ((1009,), 101, 78, 48, 1626),
    "2000_B200": ((1010, 1254), 119, 80, 47, 1603),
    "2001_R2": ((1010, 1258), 107, 76, 48, 1610),
    "2001_C20": ((1009,), 101, 78, 48, 1626),
    "2001_FW23": ((1013, 1250), 119, 85, 48, 1606),
}


def fastener(draw, x, y):
    draw.ellipse((x - 4, y - 4, x + 4, y + 4), (34, 34, 37))
    draw.ellipse((x - 3, y - 3, x + 2, y + 2), (166, 163, 157))
    draw.line((x - 2, y + 1, x + 1, y - 2), (47, 45, 43), 2)


def nose(image, team, model):
    layouts = NOSES if model.startswith("2002_") else EARLY_NOSES
    centers, tub, joint, tip, seam = layouts.get(model, layouts[team])
    for index, cy in enumerate(centers):
        start = 1188 if index else 735
        # The second driver uses a separate number panel, sometimes only
        # for a few triangles. Keep the shading aligned at both UV joins.
        y, x = np.ogrid[-120:120, start:2048]
        width = np.interp(x, [735, 1150, seam, 2000, 2048], [117, tub, joint, tip, 28])
        edge = np.clip(abs(y) / width, 0, 1)
        fade = np.clip((width - abs(y)) / 9, 0, 1) * np.clip((x - 735) / 80, 0, 1)
        shade = 0.19 * edge**3 + 0.13 * np.exp(-(((x - 1172) / 62) ** 2))
        shade += 0.20 * np.exp(-(((x - seam) / 2.2) ** 2))
        box = (start, cy - 120, 2048, cy + 120)
        panel = np.array(image.crop(box), dtype=np.float32)
        if team == "Ferrari":
            # Subdue the pair of white streaks painted into the F2002 gelcoat.
            r, g, _ = panel.transpose(2, 0, 1)
            red = np.clip((r - g - 60) / 70, 0, 1) * np.clip((edge - 0.62) * 6, 0, 1)
            panel[:, :, 1:] *= 1 - 0.62 * red[:, :, None]
        panel *= (1 - fade * shade)[:, :, None]
        image.paste(Image.fromarray(panel.astype("uint8")), box)
        draw = ImageDraw.Draw(image)
        for side in (-1, 1):
            fastener(draw, seam - 15, cy + side * int(0.74 * joint))
            if team in ("McLaren", "Ferrari"):
                fastener(draw, 1402, cy + side * 79)
                fastener(draw, 1306, cy + side * 87)
                draw.line(
                    [(1190, cy + side * 100), (1290, cy + side * 92), (1425, cy + side * 82)],
                    (75, 15, 23) if team == "Ferrari" else (68, 74, 78),
                    1,
                )


def ferrari(image):
    # The unlettered white engine cover in the 2002 race photograph.
    # Follow the separate left and right airbox UVs and retain the red intake.
    draw = ImageDraw.Draw(image)
    for x0, y0, sign in [(0, 0, 1), (8, 2050, -1)]:

        def point(x, y, x0=x0, y0=y0, sign=sign):
            return x + x0, y0 + sign * y

        draw.polygon(
            [
                point(309, 295),
                point(447, 280),
                point(673, 266),
                point(691, 273),
                point(692, 434),
                point(552, 396),
            ],
            (231, 231, 227),
        )
        draw.line([point(310, 295), point(447, 280), point(673, 266), point(690, 273)], (141, 145, 146), 2)
        draw.line([point(607, 271), point(607, 336), point(633, 403)], (170, 173, 173), 1)
        for xy in [(612, 281), (612, 329), (685, 299), (685, 395)]:
            fastener(draw, *point(*xy))
        draw.rounded_rectangle(
            [point(642, 318 if sign > 0 else 337), point(654, 337 if sign > 0 else 318)], 4, fill=(33, 35, 36)
        )
    # Recessed cockpit surround and the two Italian tricolours on the pylons.
    for y in (884, 1130):
        draw.line([(811, y), (1026, y), (1102, y + (10 if y < 1007 else -10))], (58, 12, 18), 3)
        for x in (831, 970, 1068):
            fastener(draw, x, y)
    for x in (1450, 1608):
        for i, ink in enumerate(((0, 121, 74), (243, 242, 235), (203, 17, 34))):
            draw.rectangle((x + 26 * i, 458, x + 26 * i + 25, 495), ink)


def mclaren(image):
    # The two side maps mirror about row 1018. Replace the old stripes
    # together so their taper meets the top map at the same height.
    y, x = np.mgrid[144:176, 1810:2033]
    f = (x - 1810) / 222
    base = 149 + 8 * f
    width = 2 + 12 * f**2
    orange = np.clip(np.minimum(y - base, base + width - y) + 0.5, 0, 1)
    side = [13, 17, 23] + orange[:, :, None] * [242, 48, -4]
    strip = Image.fromarray(side.astype("uint8"))
    image.paste(strip, (1810, 144))
    image.paste(strip.transpose(Image.Transpose.FLIP_TOP_BOTTOM), (1810, 1861))
    draw = ImageDraw.Draw(image)

    # Cool silver crown and darker shoulders. Preserve the number, sponsors and fasteners.
    y, x = np.mgrid[-100:100, 1220:2028]
    edge = abs(y) / np.interp(x, [1220, 1642, 1900, 1970, 2028], [97, 74, 52, 39, 26])
    panel = np.array(image.crop((1220, 910, 2028, 1110)), dtype=float)
    silver = np.clip((panel.min(axis=2) - 90) / 90, 0, 1) * np.clip((x - 1220) / 120, 0, 1)
    silver *= np.clip((1.06 - edge) * 12, 0, 1)
    shine = 14 * np.exp(-((edge - 0.55) / 0.18) ** 2) - 28 * edge**3
    panel += silver[:, :, None] * (shine[:, :, None] + [0, 5, 10])
    image.paste(Image.fromarray(panel.clip(0, 255).astype("uint8")), (1220, 910))

    # Wrap the orange lip onto the top map, leaving a small recessed cooling inlet.
    for t in range(965, 1056):
        d = abs(t - 1008)
        start = round(2002 - 0.008 * d**2)
        draw.line((start, t, 2031, t), (255, 62 + max(0, 20 - d), 18))
    draw.rounded_rectangle((2017, 999, 2022, 1017), radius=2, fill=(31, 26, 26))
    for sign in (-1, 1):
        draw.line(
            [(1640, 1010 + sign * 72), (1870, 1010 + sign * 57), (1960, 1010 + sign * 51)], (45, 50, 57), 3
        )
        draw.line(
            [(827, 1010 + sign * 108), (955, 1010 + sign * 121), (1056, 1010 + sign * 104)], (39, 43, 46), 4
        )
    # Keep the non-tobacco driver names. Carry the red speedmark below both.
    for x, y, sign in [(0, 0, -1), (4, 2070, 1)]:
        draw.polygon(
            [
                (x + 819, y - sign * 96),
                (x + 991, y - sign * 89),
                (x + 1056, y - sign * 98),
                (x + 1021, y - sign * 86),
                (x + 954, y - sign * 81),
            ],
            (217, 33, 21),
        )


def paint(raw, team, model, wing):
    image = Image.open(io.BytesIO(raw)).convert("RGB")
    size = image.size
    if not wing:
        if size not in ((1024, 1024), (2048, 2048)):
            raise ValueError(f"Unexpected {team} body map")
        image = image.resize((2048, 2048), Image.Resampling.LANCZOS)
    pixels = np.array(image)
    for chunk in np.array_split(pixels, 8):
        original = chunk.astype(np.float32)
        result = original.copy()
        for source, target in PAINT.get(model, PAINT[team]):
            delta = original - np.array(source, dtype=np.float32)
            weight = np.maximum(0, 1 - (delta * delta).sum(axis=2) / 110**2) ** 2
            result += weight[:, :, None] * (np.subtract(target, source))
        chunk[:] = np.clip(result, 0, 255).round()
    image = Image.fromarray(pixels)
    if not wing:
        nose(image, team, model)
        if model == "2002_F2002":
            ferrari(image)
        elif model == "2002_MP4-17":
            mclaren(image)
    return image.filter(ImageFilter.UnsharpMask(radius=1.25, percent=46, threshold=6)).resize(
        size, Image.Resampling.LANCZOS
    )
