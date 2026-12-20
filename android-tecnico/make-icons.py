"""Genera los íconos de la app (mipmap) y el logo de la pantalla de inicio desde una imagen.
Uso: python make-icons.py imagen.png carpeta_res"""
import os, sys
from PIL import Image

src, res = sys.argv[1], sys.argv[2]
im = Image.open(src).convert("RGBA")
# ICON_CLEAN=1: la imagen trae pegado un fondo claro (cuadritos de "transparente"): todo lo claro pasa a blanco
if os.environ.get("ICON_CLEAN") == "1":
    px = im.load()
    for y in range(im.height):
        for x in range(im.width):
            r, g, b, a = px[x, y]
            if (r + g + b) / 3 > 150:
                px[x, y] = (255, 255, 255, 0)
# Recorta el borde blanco o transparente
bg = Image.new("RGBA", im.size, (255, 255, 255, 255))
flat = Image.alpha_composite(bg, im).convert("RGB")
mask = flat.point(lambda v: 255 if v < 245 else 0).convert("L")
box = mask.getbbox() or (0, 0) + im.size
im = im.crop(box)
w, h = im.size

def square(size, pad):
    canvas = Image.new("RGBA", (size, size), (255, 255, 255, 255))
    inner = int(size * (1 - 2 * pad))
    k = inner / max(w, h)
    t = im.resize((max(1, round(w * k)), max(1, round(h * k))), Image.LANCZOS)
    canvas.alpha_composite(t, ((size - t.width) // 2, (size - t.height) // 2))
    return canvas

for d, px in {"mdpi": 48, "hdpi": 72, "xhdpi": 96, "xxhdpi": 144, "xxxhdpi": 192}.items():
    os.makedirs(f"{res}/mipmap-{d}", exist_ok=True)
    square(px, 0.12).convert("RGB").save(f"{res}/mipmap-{d}/ic_launcher.png")
os.makedirs(f"{res}/drawable-nodpi", exist_ok=True)
k = 360 / max(w, h)
im.resize((round(w * k), round(h * k)), Image.LANCZOS).save(f"{res}/drawable-nodpi/logo.png")
print("íconos listos", box)
