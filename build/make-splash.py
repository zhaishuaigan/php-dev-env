"""生成 NSIS 便携版首次解压期间的静态引导图 build/splash.bmp。

Electron 尚未启动时 NSIS 只能显示静态 BMP，因此这里只生成一张引导图；
真正的启动动画由 Electron 启动窗口（renderer/splash.html）接管。

依赖 Pillow：python -m pip install pillow
图标取 build/icon.png（透明背景），每次重绘图标后重跑本脚本即可同步。
"""
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
BUILD = ROOT / "build"

W, H = 640, 400
TEXT = "正在初始化，请稍候..."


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


def main():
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
    cx = start_x + spinner_d // 2
    d.arc(
        [cx - spinner_d // 2, cy - spinner_d // 2, cx + spinner_d // 2, cy + spinner_d // 2],
        start=20,
        end=305,
        fill=(150, 118, 255),
        width=3,
    )
    d.text((start_x + spinner_d + gap, cy), TEXT, font=f, fill=(176, 176, 186), anchor="lm")

    # 进度条（静态引导图只做视觉占位，不给具体百分比）
    bar_x, bar_y, bar_w, bar_h = 120, 330, 400, 6
    d.rounded_rectangle(
        [bar_x, bar_y, bar_x + bar_w, bar_y + bar_h], radius=3, fill=(44, 44, 49)
    )
    d.rounded_rectangle(
        [bar_x, bar_y, bar_x + int(bar_w * 0.12), bar_y + bar_h],
        radius=3,
        fill=(124, 92, 240),
    )

    out = BUILD / "splash.bmp"
    img.save(out, format="BMP")
    print(f"generated {out}")


if __name__ == "__main__":
    main()
