"""Builds test/assets/water_surface.png from the Caustic frame sets.

Usage (from the repo root; needs Pillow):
    python test/assets/Caustic/make_water_sheet.py [--preview DIR]

Output: a 5x4 grid of 128x128 opaque frames (20 frames, read left to right,
top to bottom), each one seamlessly tileable, meant to be stepped through as a
cell material's `albedoFrame` at roughly 140 ms per frame.

Three caustic sets are layered over a flat water colour:

  deep     set 2 (thick net)  blurred and dim, half speed, cross-faded
  mid      set 5 (thin net)   half opacity, half speed, cross-faded
  surface  set 1 (fine net)   crisp, full speed, with a faint glow

The surface layer runs its 10-frame loop twice while the two lower layers run
theirs once, so the combined loop is 20 frames and the lower layers read as
slower, deeper water.

None of the source frames tile, so every layer mask is made seamless before
compositing (see `seamless`).
"""

import argparse
import os

from PIL import Image, ImageChops, ImageFilter

SIZE = 128
SOURCE_FRAMES = 10
OUT_FRAMES = 20
COLS, ROWS = 5, 4

HERE = os.path.dirname(os.path.abspath(__file__))
SOURCE_ROOT = os.path.join(HERE, 'Caustic')
OUT_PATH = os.path.join(HERE, '..', 'water_surface.png')

WATER = (34, 100, 164)
DEEP_COLOR = (64, 146, 204)
MID_COLOR = (132, 190, 236)
SURFACE_COLOR = (186, 226, 255)
NODE_COLOR = (255, 255, 255)


def edge_mask(vertical):
    """0 on the tile border, 1 across the middle, with a soft band between."""
    band_centre, band_width = SIZE / 4, 28.0
    ramp = []
    for i in range(SIZE):
        d = min(i, SIZE - 1 - i) + 0.5
        t = (d - (band_centre - band_width / 2)) / band_width
        t = max(0.0, min(1.0, t))
        ramp.append(round(255 * t * t * (3 - 2 * t)))
    mask = Image.new('L', (SIZE, SIZE))
    mask.putdata(
        [ramp[y if vertical else x] for y in range(SIZE) for x in range(SIZE)]
    )
    return mask


MASK_X = edge_mask(False)
MASK_Y = edge_mask(True)


def seamless(mask):
    """Make an L image tile: near each border, fade to a half-tile-shifted copy.

    The shifted copy is continuous exactly where the original has its seam.
    Done per axis, so no copy is ever visible along its own discontinuity.
    """
    half = SIZE // 2
    x = Image.composite(mask, ImageChops.offset(mask, half, 0), MASK_X)
    return Image.composite(x, ImageChops.offset(x, 0, half), MASK_Y)


def blur_wrapped(mask, radius):
    """Gaussian blur that wraps around the tile, so the result still tiles."""
    tiled = Image.new('L', (SIZE * 3, SIZE * 3))
    for ty in range(3):
        for tx in range(3):
            tiled.paste(mask, (tx * SIZE, ty * SIZE))
    tiled = tiled.filter(ImageFilter.GaussianBlur(radius))
    return tiled.crop((SIZE, SIZE, SIZE * 2, SIZE * 2))


def load_set(index):
    """Returns (line masks, brightest-colour masks) for one source set."""
    lines, nodes = [], []
    for f in range(1, SOURCE_FRAMES + 1):
        im = Image.open(os.path.join(SOURCE_ROOT, str(index), f'{f}.png'))
        im = im.convert('RGBA')
        alpha = im.getchannel('A')
        # The sets are 2-3 flat colours; the brightest marks junctions.
        bright = im.convert('L').point(lambda v: 255 if v >= 250 else 0)
        lines.append(seamless(alpha))
        nodes.append(seamless(ImageChops.multiply(bright, alpha)))
    return lines, nodes


def half_speed(masks, out_index, phase):
    """Source loop stretched over the whole output loop, cross-faded."""
    pos = out_index * SOURCE_FRAMES / OUT_FRAMES + phase
    a = int(pos) % SOURCE_FRAMES
    b = (a + 1) % SOURCE_FRAMES
    return Image.blend(masks[a], masks[b], pos - int(pos))


def scaled(mask, amount):
    return mask.point(lambda v: round(v * amount))


def tint(image, color, mask):
    return Image.composite(Image.new('RGB', image.size, color), image, mask)


def build_frames():
    deep_lines, _ = load_set(2)
    mid_lines, _ = load_set(5)
    surface_lines, surface_nodes = load_set(1)
    deep_lines = [blur_wrapped(m, 2.2) for m in deep_lines]

    frames = []
    for i in range(OUT_FRAMES):
        deep = half_speed(deep_lines, i, 0)
        mid = half_speed(mid_lines, i, 3)
        s = (i + 6) % SOURCE_FRAMES
        surface, nodes = surface_lines[s], surface_nodes[s]

        frame = Image.new('RGB', (SIZE, SIZE), WATER)
        frame = tint(frame, DEEP_COLOR, scaled(deep, 0.75))
        frame = tint(frame, MID_COLOR, scaled(mid, 0.5))
        frame = tint(frame, SURFACE_COLOR, scaled(blur_wrapped(surface, 1.4), 0.3))
        frame = tint(frame, SURFACE_COLOR, scaled(surface, 0.85))
        frame = tint(frame, NODE_COLOR, scaled(nodes, 0.9))
        frames.append(frame)
    return frames


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--preview', help='also write a GIF and a tiling check here')
    args = parser.parse_args()

    frames = build_frames()
    sheet = Image.new('RGB', (COLS * SIZE, ROWS * SIZE))
    for i, frame in enumerate(frames):
        sheet.paste(frame, ((i % COLS) * SIZE, (i // COLS) * SIZE))
    out = os.path.normpath(OUT_PATH)
    sheet.save(out, optimize=True)
    print('wrote', out, sheet.size)

    if args.preview:
        os.makedirs(args.preview, exist_ok=True)
        tiled = []
        for frame in frames:
            t = Image.new('RGB', (SIZE * 2, SIZE * 2))
            for ty in range(2):
                for tx in range(2):
                    t.paste(frame, (tx * SIZE, ty * SIZE))
            tiled.append(t)
        tiled[0].save(
            os.path.join(args.preview, 'water_preview.gif'),
            save_all=True, append_images=tiled[1:], duration=140, loop=0,
        )
        big = tiled[0].resize((SIZE * 6, SIZE * 6), Image.NEAREST)
        big.save(os.path.join(args.preview, 'water_tiled_frame0.png'))
        strip = Image.new('RGB', (SIZE * 4, SIZE))
        for k in range(4):
            strip.paste(frames[k], (k * SIZE, 0))
        strip = strip.resize((SIZE * 12, SIZE * 3), Image.NEAREST)
        strip.save(os.path.join(args.preview, 'water_frames_0_3.png'))


if __name__ == '__main__':
    main()
