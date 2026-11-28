#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
从 wenxi/docs/images/app-icon.png（512x512 RGBA）生成飞牛规范要求的 4 个图标。

不依赖 PIL：只用 zlib + 手写 PNG 编解码。
算法：高质量面积平均（box filter）缩放 —— 512 -> 256 是精确 2x2 平均，
512 -> 64 是精确 8x8 平均，都是整数因子，不存在降采样锯齿问题。

飞牛规范（developer.fnnas.com）：
  - PNG、sRGB
  - 单文件 <= 1024 KB
  - 主体圆角矩形，留白与阴影贴近系统图标
  - 64 px 下仍清晰，重要内容不贴边

源图本身就是「圆角矩形 + 留白」构图（内容 bbox 29..482，四周留白约 28px/512 ≈ 5.5%），
因此不需要再加圆角遮罩或补留白；直接等比缩放即可保留原有留白比例。
"""

import os
import struct
import sys
import zlib

SRC = __import__("pathlib").Path(__file__).resolve().parents[2] / "docs/images/app-icon.png"
BASE = __import__("pathlib").Path(__file__).resolve().parents[1]

OUTPUTS = [
    (os.path.join(BASE, "ICON.PNG"), 64),
    (os.path.join(BASE, "ICON_256.PNG"), 256),
    (os.path.join(BASE, "app/ui/images/icon_64.png"), 64),
    (os.path.join(BASE, "app/ui/images/icon_256.png"), 256),
]

PNG_SIG = b"\x89PNG\r\n\x1a\n"


# ---------------------------------------------------------------- PNG 解码
def read_png(path):
    """返回 (width, height, channels, bytearray RGBA8 或 RGB8 像素)。"""
    with open(path, "rb") as f:
        data = f.read()

    if data[:8] != PNG_SIG:
        raise ValueError("%s: 不是 PNG" % path)

    pos = 8
    idat = b""
    width = height = None
    bitdepth = colortype = interlace = None
    palette = None
    trns = None

    while pos < len(data):
        (length,) = struct.unpack(">I", data[pos:pos + 4])
        ctype = data[pos + 4:pos + 8]
        chunk = data[pos + 8:pos + 8 + length]
        pos += 12 + length

        if ctype == b"IHDR":
            width, height, bitdepth, colortype, _comp, _filt, interlace = struct.unpack(
                ">IIBBBBB", chunk
            )
        elif ctype == b"PLTE":
            palette = chunk
        elif ctype == b"tRNS":
            trns = chunk
        elif ctype == b"IDAT":
            idat += chunk
        elif ctype == b"IEND":
            break

    if interlace != 0:
        raise ValueError("%s: 暂不支持隔行扫描 PNG (interlace=%d)" % (path, interlace))
    if bitdepth != 8:
        raise ValueError("%s: 仅支持 8bit，实际 %d" % (path, bitdepth))

    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[colortype]
    raw = zlib.decompress(idat)
    stride = width * channels
    out = bytearray(height * stride)
    prev = bytearray(stride)

    p = 0
    for y in range(height):
        ftype = raw[p]
        p += 1
        line = bytearray(raw[p:p + stride])
        p += stride

        if ftype == 0:
            pass
        elif ftype == 1:
            for i in range(channels, stride):
                line[i] = (line[i] + line[i - channels]) & 0xFF
        elif ftype == 2:
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 0xFF
        elif ftype == 3:
            for i in range(stride):
                a = line[i - channels] if i >= channels else 0
                line[i] = (line[i] + ((a + prev[i]) >> 1)) & 0xFF
        elif ftype == 4:
            for i in range(stride):
                a = line[i - channels] if i >= channels else 0
                b = prev[i]
                c = prev[i - channels] if i >= channels else 0
                pp = a + b - c
                pa, pb, pc = abs(pp - a), abs(pp - b), abs(pp - c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                line[i] = (line[i] + pr) & 0xFF
        else:
            raise ValueError("%s: 未知 filter %d (y=%d)" % (path, ftype, y))

        out[y * stride:(y + 1) * stride] = line
        prev = line

    # 统一转成 RGBA8
    if colortype == 6:
        return width, height, 4, out
    if colortype == 2:
        rgba = bytearray(width * height * 4)
        for i in range(width * height):
            rgba[i * 4 + 0] = out[i * 3 + 0]
            rgba[i * 4 + 1] = out[i * 3 + 1]
            rgba[i * 4 + 2] = out[i * 3 + 2]
            rgba[i * 4 + 3] = 255
        return width, height, 4, rgba
    if colortype == 3:
        if palette is None:
            raise ValueError("%s: 调色板 PNG 缺 PLTE" % path)
        rgba = bytearray(width * height * 4)
        for i in range(width * height):
            idx = out[i]
            rgba[i * 4 + 0] = palette[idx * 3 + 0]
            rgba[i * 4 + 1] = palette[idx * 3 + 1]
            rgba[i * 4 + 2] = palette[idx * 3 + 2]
            if trns is not None and idx < len(trns):
                rgba[i * 4 + 3] = trns[idx]
            else:
                rgba[i * 4 + 3] = 255
        return width, height, 4, rgba
    raise ValueError("%s: 暂不支持 colortype %d" % (path, colortype))


# ---------------------------------------------------------------- PNG 编码
def write_png_rgba(path, width, height, pixels):
    """把 RGBA8 像素写成 PNG（color type 6，非隔行，filter 0）。"""
    stride = width * 4
    raw = bytearray()
    for y in range(height):
        raw.append(0)  # filter type 0 (None)
        raw += pixels[y * stride:(y + 1) * stride]

    compressed = zlib.compress(bytes(raw), 9)

    def chunk(tag, payload):
        return (
            struct.pack(">I", len(payload))
            + tag
            + payload
            + struct.pack(">I", zlib.crc32(tag + payload) & 0xFFFFFFFF)
        )

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    with open(path, "wb") as f:
        f.write(PNG_SIG)
        f.write(chunk(b"IHDR", ihdr))
        # sRGB 色彩空间 chunk：明确声明 sRGB，满足飞牛"PNG、sRGB"要求
        f.write(chunk(b"sRGB", b"\x00"))  # 0 = perceptual
        f.write(chunk(b"gAMA", struct.pack(">I", 45455)))  # 1/2.2
        f.write(chunk(b"IDAT", compressed))
        f.write(chunk(b"IEND", b""))


# ---------------------------------------------------------------- 缩放
def downscale_box(src, sw, sh, dw, dh):
    """面积平均降采样。要求 dw<=sw 且 dh<=sh；非整数因子时按浮点覆盖面积加权。"""
    if dw > sw or dh > sh:
        raise ValueError("只支持降采样: %dx%d -> %dx%d" % (sw, sh, dw, dh))

    x_ratio = sw / dw
    y_ratio = sh / dh

    # 预计算每个目标像素覆盖的源像素范围与权重（按面积精确加权）
    x_spans = []
    for dx in range(dw):
        x0, x1 = dx * x_ratio, (dx + 1) * x_ratio
        spans = []
        for sx in range(int(x0), min(int(x1) + 1, sw)):
            overlap = min(x1, sx + 1) - max(x0, sx)
            if overlap > 1e-12:
                spans.append((sx, overlap))
        x_spans.append(spans)

    y_spans = []
    for dy in range(dh):
        y0, y1 = dy * y_ratio, (dy + 1) * y_ratio
        spans = []
        for sy in range(int(y0), min(int(y1) + 1, sh)):
            overlap = min(y1, sy + 1) - max(y0, sy)
            if overlap > 1e-12:
                spans.append((sy, overlap))
        y_spans.append(spans)

    out = bytearray(dw * dh * 4)

    # 预乘 alpha 后再平均，避免透明边缘出现暗边
    for dy in range(dh):
        acc = [[0.0, 0.0, 0.0, 0.0] for _ in range(dw)]
        for sy, wy in y_spans[dy]:
            row_base = sy * sw * 4
            for dx in range(dw):
                a_r = a_g = a_b = a_a = 0.0
                for sx, wx in x_spans[dx]:
                    i = row_base + sx * 4
                    a = src[i + 3] / 255.0
                    w = wx * wy
                    a_r += src[i + 0] * a * w
                    a_g += src[i + 1] * a * w
                    a_b += src[i + 2] * a * w
                    a_a += a * w
                acc[dx][0] += a_r
                acc[dx][1] += a_g
                acc[dx][2] += a_b
                acc[dx][3] += a_a

        for dx in range(dw):
            a_r, a_g, a_b, a_a = acc[dx]
            total = x_ratio * y_ratio
            alpha = a_a / total
            o = (dy * dw + dx) * 4
            if alpha <= 1e-9:
                out[o:o + 4] = b"\x00\x00\x00\x00"
            else:
                out[o + 0] = max(0, min(255, int(round(a_r / a_a))))
                out[o + 1] = max(0, min(255, int(round(a_g / a_a))))
                out[o + 2] = max(0, min(255, int(round(a_b / a_a))))
                out[o + 3] = max(0, min(255, int(round(alpha * 255))))

    return out


def main():
    sw, sh, ch, src = read_png(SRC)
    if ch != 4:
        raise ValueError("源图应为 RGBA，实际 %d 通道" % ch)
    print("源图: %s  %dx%d  RGBA8" % (SRC, sw, sh))

    for path, size in OUTPUTS:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        pixels = downscale_box(src, sw, sh, size, size)
        write_png_rgba(path, size, size, pixels)
        print("生成: %-70s %dx%d" % (path.replace(BASE + "/", "fnos/"), size, size))

    print("完成，共 %d 个文件" % len(OUTPUTS))
    return 0


if __name__ == "__main__":
    sys.exit(main())
