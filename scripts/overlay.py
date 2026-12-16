import json
from pathlib import Path
import sys

from PIL import Image, ImageDraw, ImageFont

folder = Path(sys.argv[1])
model = json.loads((folder / 'geometry.json').read_text(encoding='utf8'))
verts, triangles = model['vertices'], model['triangles']
bones = json.loads((folder / sys.argv[2]).read_text(encoding='utf8'))['bones']
width = max(max(v[i] for v in verts) - min(v[i] for v in verts) for i in (0, 1))
scale = min(515, 640 / max(width, .01))
res = (700, 640)
font = ImageFont.truetype('arial.ttf', 13)
fig = Image.new('RGB', (res[0] * 2, res[1] * 2), '#202431')

for i, (ax, sign, da, ds, title, side) in enumerate([
    (1, 1, 0, 1, 'Left lateral', '.l'), (1, 1, 0, -1, 'Right lateral', '.r'),
    (0, 1, 1, -1, 'Front', None), (0, -1, 1, 1, 'Rear', None),
]):
    img = Image.new('RGB', res, '#202431')
    draw = ImageDraw.Draw(img)
    center = (min(v[ax] for v in verts) + max(v[ax] for v in verts)) / 2
    floor = min(v[2] for v in verts)
    px = lambda p: (round(350 + sign * (p[ax] - center) * scale), round(570 - (p[2] - floor) * scale))
    points = list(map(px, verts))
    for t in sorted(triangles, key=lambda t: ds * sum(verts[j][da] for j in t)):
        a, b, c = [verts[j] for j in t]
        u, v = [[p[j] - a[j] for j in range(3)] for p in [b, c]]
        n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]
        length = sum(x*x for x in n)**.5
        if length:
            val = round(105 + 122 * max(0, (.72 * ds * n[da] - .3 * n[ax] + .42 * n[2]) / length))
            draw.polygon([points[j] for j in t], fill=(val, val, val + 8))
    for bone, coordinates in bones.items():
        head, tail = coordinates['head'], coordinates['tail']
        limb = bone.endswith(('.l', '.r')) and 'ear' not in bone
        if side and bone.endswith(('.l', '.r')) and not bone.endswith(side):
            continue
        if title == 'Front' and limb and 'dupli_001' not in bone:
            continue
        if title == 'Rear' and limb and 'dupli_001' in bone:
            continue
        color = '#6dffbf' if bone.endswith('.l') else '#ff8dc2' if bone.endswith('.r') else '#ffcb70'
        a, b = px(head), px(tail)
        draw.line((a, b), fill='#202431', width=6)
        draw.line((a, b), fill=color, width=3)
        draw.ellipse((a[0]-4, a[1]-4, a[0]+4, a[1]+4), fill=color, outline='#202431', width=1)
        if limb and side and 'toes' not in bone:
            title_text = bone.split('.')[0].replace('_dupli_001', '')
            text_x = a[0] + (11 if 'dupli_001' not in bone else -100)
            draw.text((text_x, a[1]-8), title_text, font=font, fill=color, stroke_width=2, stroke_fill='#202431')
    draw.text((20, 20), title, fill='white', font=font)
    fig.paste(img, ((i % 2) * res[0], (i // 2) * res[1]))

fig.save(folder / 'overlay.png')

poses = folder / (Path(sys.argv[2]).stem + '-poses.json')
if poses.exists():
    frames = json.loads(poses.read_text(encoding='utf8'))
    panel = Image.new('RGB', (1200, 420 * ((len(frames) + 2) // 3)), '#202431')
    for i, frame in enumerate(frames):
        vertices = frame['points']
        horizontal = [y + .28 * x for x, y, z in vertices]
        vertical = [z - .1 * x for x, y, z in vertices]
        cx = (min(horizontal) + max(horizontal)) / 2
        cy = (min(vertical) + max(vertical)) / 2
        zoom = 372 / max(max(horizontal) - min(horizontal), max(vertical) - min(vertical), .01)
        xy = [(200 + (x - cx) * zoom, 220 - (y - cy) * zoom) for x, y in zip(horizontal, vertical)]
        tile = Image.new('RGB', (400, 420), '#202431')
        draw = ImageDraw.Draw(tile)
        for tri in sorted(triangles, key=lambda t: sum(vertices[j][0] for j in t)):
            a, b, c = [vertices[j] for j in tri]
            u, v = [[p[j] - a[j] for j in range(3)] for p in (b, c)]
            nx, ny, nz = (u[1]*v[2]-u[2]*v[1], u[2]*v[0]-u[0]*v[2], u[0]*v[1]-u[1]*v[0])
            length = max(1e-10, (nx*nx + ny*ny + nz*nz)**.5)
            gray = round(65 + 175 * max(0, (.6*nx - .37*ny + .62*nz) / length))
            draw.polygon([xy[j] for j in tri], fill=(gray, gray, gray))
        draw.text((12, 8), frame['name'], fill='white', font=font)
        panel.paste(tile, (400 * (i % 3), 420 * (i // 3)))
    panel.save(folder / 'motion-review.png')
