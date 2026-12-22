#!/usr/bin/env python3
"""Crop + enlarge one image region with Pillow. Called by teach_zoom_image.

argv: <src path> <dst path> <json spec {"x","y","w","h","scale"}>
prints one JSON line: {"ok":true,"width":..,"height":..,"sourceWidth":..,"sourceHeight":..,"crop":[x,y,w,h]}
"""
import json
import sys

try:
    from PIL import Image
except Exception as exc:  # noqa: BLE001
    print("NO_PILLOW: %s" % exc)
    sys.exit(3)


def main():
    if len(sys.argv) < 4:
        print("usage: image_zoom.py <src> <dst> <spec-json>")
        sys.exit(2)
    src, dst = sys.argv[1], sys.argv[2]
    spec = json.loads(sys.argv[3] or "{}")

    im = Image.open(src)
    W, H = im.size

    def num(key, default):
        try:
            v = spec.get(key)
            return default if v is None else int(round(float(v)))
        except Exception:  # noqa: BLE001
            return default

    x = max(0, min(W - 1, num("x", 0)))
    y = max(0, min(H - 1, num("y", 0)))
    w = num("w", W - x)
    h = num("h", H - y)
    w = max(1, min(W - x, w))
    h = max(1, min(H - y, h))

    try:
        scale = float(spec.get("scale") or 2)
    except Exception:  # noqa: BLE001
        scale = 2.0
    scale = max(1.0, min(6.0, scale))

    tw, th = int(round(w * scale)), int(round(h * scale))
    # 控制输出别太大（长边 ≤ 2600px），保持比例
    maxdim = 2600
    if max(tw, th) > maxdim:
        k = maxdim / float(max(tw, th))
        tw, th = max(1, int(tw * k)), max(1, int(th * k))

    crop = im.convert("RGB").crop((x, y, x + w, y + h))
    crop = crop.resize((tw, th), Image.LANCZOS)
    crop.save(dst, "PNG")

    print(json.dumps({
        "ok": True,
        "width": tw,
        "height": th,
        "sourceWidth": W,
        "sourceHeight": H,
        "crop": [x, y, w, h],
        "scale": scale,
    }))


if __name__ == "__main__":
    main()
