# Genera el icono de la app (nota musical verde sobre fondo oscuro) en todos los tamaños.
from PIL import Image, ImageDraw
import os, sys
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BG = (12, 13, 14, 255)
ACC = (43, 212, 111, 255)

def notes(draw, x0, y0, s):
    hw, hh = s*0.26, s*0.20
    h1 = (x0 + s*0.14, y0 + s*0.62)
    h2 = (x0 + s*0.52, y0 + s*0.52)
    for (hx, hy) in (h1, h2):
        draw.ellipse([hx, hy, hx+hw, hy+hh], fill=ACC)
    sw = s*0.065
    s1x, s1t = h1[0]+hw-sw, y0 + s*0.16
    s2x, s2t = h2[0]+hw-sw, y0 + s*0.06
    draw.rectangle([s1x, s1t, s1x+sw, h1[1]+hh*0.5], fill=ACC)
    draw.rectangle([s2x, s2t, s2x+sw, h2[1]+hh*0.5], fill=ACC)
    draw.polygon([(s1x, s1t), (s2x+sw, s2t), (s2x+sw, s2t+s*0.11), (s1x, s1t+s*0.11)], fill=ACC)

def icon(size, pad=0.18, bg=True, round_=False, radius=0.22):
    scale = 4
    S = size*scale
    img = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    if bg:
        if round_: d.ellipse([0, 0, S-1, S-1], fill=BG)
        else: d.rounded_rectangle([0, 0, S-1, S-1], radius=int(S*radius), fill=BG)
    inner = S*(1-2*pad)
    notes(d, S*pad, S*pad, inner)
    return img.resize((size, size), Image.LANCZOS)

icon(512, radius=0.22).save(os.path.join(ROOT, 'www', 'icon.png'))
res = os.path.join(ROOT, 'android-res')
dens = {'mdpi': 1, 'hdpi': 1.5, 'xhdpi': 2, 'xxhdpi': 3, 'xxxhdpi': 4}
for name, f in dens.items():
    dd = os.path.join(res, f'mipmap-{name}')
    os.makedirs(dd, exist_ok=True)
    icon(int(48*f), pad=0.16, radius=0.18).save(os.path.join(dd, 'ic_launcher.png'))
    icon(int(48*f), pad=0.2, round_=True).save(os.path.join(dd, 'ic_launcher_round.png'))
    icon(int(108*f), pad=0.31, bg=False).save(os.path.join(dd, 'ic_launcher_foreground.png'))
os.makedirs(os.path.join(res, 'values'), exist_ok=True)
open(os.path.join(res, 'values', 'ic_launcher_background.xml'), 'w').write(
    '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">#0C0D0E</color>\n</resources>\n')
print('icons ok')
