"""生成 NSIS 便携版首次解压期间的引导图与动画：

- build/splash.bmp : electron-builder 要求的静态 BMP，同时作为 GIF 加载失败时的回退图
- build/splash.gif : AnimGif 插件在 BgImage 背景窗口上叠加播放的循环动画

Electron 尚未启动时 NSIS 只能显示静态位图，但内置 AnimGif 插件后可以在
BgImage 创建的背景窗口上叠加 GIF。Electron 启动后的实时进度动画仍由
renderer/splash.html 接管。

依赖 Pillow：python -m pip install pillow
图标取 build/icon.png（透明背景），每次重绘图标后重跑本脚本即可同步。
"""
import math
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
BUILD = ROOT / "build"

W, H = 640, 400
TEXT = "正在初始化，请稍候..."
FRAME_COUNT = 16
GIF_DURATION_MS = 90


def font(size, bold=False):
    candidates = [
        "C:/Windows/Fonts/msyhbd.ttc" if bold else "C:/Windows/Fonts/msyh.ttc",
        "C:/Windows/Fonts/segoeuib.ttf" if bold else "C:/Windows/Fonts/segoeui.ttf",
    ]
    for p in candidates:
        try:
            return ImageFont.truetype(p, size)
        except Exception:
            pass
    return ImageFont.load_default()


def rounded_spinner(size, angle, color=(150, 118, 255), thickness=4, sweep=315):
    """超采样绘制圆角转圈指示器，避免缩小后端点尖锐。"""
    scale = 4
    s = size * scale
    layer = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)

    cx = cy = s / 2
    radius = (size / 2 - thickness / 2) * scale
    width = round(thickness * scale)
    cap_r = width / 2
    rgba = color + (255,)

    d.arc(
        [cx - radius, cy - radius, cx + radius, cy + radius],
        start=angle,
        end=angle + sweep,
        fill=rgba,
        width=width,
    )
    # 给圆弧两端补圆帽，视觉上是圆润的胶囊形端点而不是直角切口
    for deg in (angle, angle + sweep):
        rad = math.radians(deg)
        px = cx + radius * math.cos(rad)
        py = cy + radius * math.sin(rad)
        d.ellipse(
            [px - cap_r, py - cap_r, px + cap_r, py + cap_r],
            fill=rgba,
        )

    return layer.resize((size, size), Image.LANCZOS)


def make_frame(index):
    img = Image.new("RGB", (W, H), (11, 11, 12))
    d = ImageDraw.Draw(img)

    # 暗紫色渐变背景
    for y in range(H):
        t = y / H
        r = int(90 + 40 * (1 - t))
        g = int(60 + 30 * (1 - t))
        b = int(200 + 40 * (1 - t))
        d.line([(0, y), (W, y)], fill=(r // 6, g // 6, b // 6))

    # 图标：按自身 alpha 合成，避免主体外出现白边/光晕
    icon = Image.open(BUILD / "icon.png").convert("RGBA")
    icon = icon.resize((140, 140), Image.LANCZOS)
    img.paste(icon, ((W - 140) // 2, 46), icon)

    # 标题
    d.text(
        (W // 2, 214),
        "PHP集成开发环境",
        font=font(32, True),
        fill=(244, 244, 245),
        anchor="mm",
    )

    # 旋转指示器 + 状态文字（整体水平居中）
    f = font(15)
    bbox = d.textbbox((0, 0), TEXT, font=f)
    text_w = bbox[2] - bbox[0]
    spinner_d = 18
    gap = 10
    start_x = (W - (spinner_d + gap + text_w)) // 2
    cy = 270
    angle = (index * 360) // FRAME_COUNT
    spinner = rounded_spinner(spinner_d, angle)
    img.paste(spinner, (start_x, cy - spinner_d // 2), spinner)
    d.text((start_x + spinner_d + gap, cy), TEXT, font=f, fill=(176, 176, 186), anchor="lm")

    # 进度条：GIF 只表达“正在工作”，不伪装真实解压百分比
    bar_x, bar_y, bar_w, bar_h = 120, 330, 400, 6
    d.rounded_rectangle(
        [bar_x, bar_y, bar_x + bar_w, bar_y + bar_h], radius=3, fill=(44, 44, 49)
    )
    highlight_w = 100
    offset = int((bar_w + highlight_w) * index / FRAME_COUNT) - highlight_w
    left = max(bar_x, bar_x + offset)
    right = min(bar_x + bar_w, bar_x + offset + highlight_w)
    if right > left:
        d.rounded_rectangle(
            [left, bar_y, right, bar_y + bar_h], radius=3, fill=(124, 92, 240)
        )

    return img


def quantize_frames(frames):
    """用统一调色板量化，避免 GIF 播放时背景颜色闪烁。"""
    sheet = Image.new("RGB", (W, H * len(frames)))
    for i, frame in enumerate(frames):
        sheet.paste(frame, (0, i * H))
    palette_img = sheet.quantize(colors=256, method=Image.Quantize.MEDIANCUT)
    return [frame.quantize(palette=palette_img, dither=Image.Dither.NONE) for frame in frames]


def main():
    frames = [make_frame(i) for i in range(FRAME_COUNT)]

    # NSIS BgImage 只接受 BMP，保留第一帧作为背景/回退图
    bmp_out = BUILD / "splash.bmp"
    frames[0].save(bmp_out, format="BMP")

    # AnimGif 插件叠加播放的循环动画
    gif_frames = quantize_frames(frames)
    gif_out = BUILD / "splash.gif"
    gif_frames[0].save(
        gif_out,
        format="GIF",
        save_all=True,
        append_images=gif_frames[1:],
        duration=GIF_DURATION_MS,
        loop=0,
        optimize=True,
        disposal=2,
    )

    print(f"generated {bmp_out} and {gif_out} ({FRAME_COUNT} frames)")


if __name__ == "__main__":
    main()
