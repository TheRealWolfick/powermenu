"""Generates the pane textures in assets/textures/.

Each is a 256x256 tileable grey+alpha PNG laid over a pane's background:
white pixels lighten, black pixels darken, and alpha says by how much.
MAX_ALPHA keeps every texture low-contrast, and most of them vary only at
the scale of a pixel or two — the point is to give the surface some tooth
without the broad bright/dark blotches of the original frost grain, which
sit behind text at about the size of a letter and make it hard to read.

Run with any Python that has numpy and Pillow:  python tools/make-textures.py
"""
import os
import numpy as np
from PIL import Image

SIZE = 256
MAX_ALPHA = 10  # out of 255; frost.png peaks at 18, in blotches tens of pixels wide
OUT = os.path.join(os.path.dirname(__file__), "..", "assets", "textures")
rng = np.random.default_rng(7)


def blur(a, sx, sy):
    """Gaussian blur that wraps at the edges, so the result still tiles."""
    fy = np.fft.fftfreq(a.shape[0])[:, None]
    fx = np.fft.fftfreq(a.shape[1])[None, :]
    kernel = np.exp(-2 * (np.pi**2) * ((sx * fx) ** 2 + (sy * fy) ** 2))
    return np.real(np.fft.ifft2(np.fft.fft2(a) * kernel))


def norm(a):
    """Centre on zero and scale so nearly all values fall within -1..1."""
    a = a - a.mean()
    return np.clip(a / (2.5 * a.std() + 1e-9), -1, 1)


def save(name, v, strength=1.0):
    """v in -1..1: positive lightens, negative darkens."""
    alpha = np.clip(np.abs(v) * MAX_ALPHA * strength, 0, 255).astype(np.uint8)
    grey = np.where(v > 0, 255, 0).astype(np.uint8)
    Image.fromarray(np.dstack([grey, alpha]), "LA").save(os.path.join(OUT, f"{name}.png"), optimize=True)


noise = lambda: rng.standard_normal((SIZE, SIZE))
yy, xx = np.mgrid[0:SIZE, 0:SIZE]

# Fine photographic grain: per-pixel noise, barely softened.
save("grain", norm(blur(noise(), 0.6, 0.6)))

# Paper: soft mottling with a little fine tooth on top.
save("paper", norm(0.7 * norm(blur(noise(), 3, 3)) + 0.3 * norm(blur(noise(), 0.7, 0.7))))

# Linen: a fine woven crosshatch, slightly irregular.
weave = np.sin(xx * 2 * np.pi / 4) * 0.5 + np.sin(yy * 2 * np.pi / 4) * 0.5
save("linen", norm(weave + 0.5 * norm(blur(noise(), 6, 0.5)) + 0.5 * norm(blur(noise(), 0.5, 6))), 0.8)

# Brushed: long horizontal streaks, like brushed metal.
save("brushed", norm(blur(noise(), 28, 0.5)))

# Mist: large, slow variations only; no visible grain at all.
save("mist", norm(blur(noise(), 22, 22)), 0.8)

# Soft frost: the original grain at a fraction of its contrast.
frost = np.asarray(Image.open(os.path.join(OUT, "..", "frost.png")).convert("LA")).astype(float)
soft = frost.copy()
soft[..., 1] *= 0.4
Image.fromarray(soft.astype(np.uint8), "LA").save(os.path.join(OUT, "soft-frost.png"), optimize=True)

print("frost.png alpha: max", int(frost[..., 1].max()), "mean", round(float(frost[..., 1].mean()), 1))
for f in sorted(os.listdir(OUT)):
    a = np.asarray(Image.open(os.path.join(OUT, f)).convert("LA"))[..., 1]
    print(f"{f}: alpha max {a.max()} mean {a.mean():.1f}, {os.path.getsize(os.path.join(OUT, f))} bytes")
