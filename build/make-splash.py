"""生成 NSIS 安装/便携解压启动画面 build/splash.bmp。

依赖 Pillow：python -m pip install pillow
图标取 build/icon.png（透明背景），每次重绘图标后重跑本脚本即可同步启动画面。
"""
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
BUILD = ROOT / "build"

W, H = 640, 400
img = Image.new("RGB", (W, H), (11, 11, 12))
d = ImageDraw.Draw(img)

# 暗紫色渐变背景
for y in range(H):
    t = y / H
    r = int(90 + 40 * (1 - t))
    g = int(60 + 30 * (1 - t))
    b = int(200 + 40 * (1 - t))
    d.line([(0, y), (W, y)], fill=(r // 6, g // 6, b // 6))

# 图标：用最新 icon.png，按自身 alpha 合成，避免主体外出现白边/光晕
icon = Image.open(BUILD / "icon.png").convert("RGBA")
icon = icon.resize((150, 150), Image.LANCZOS)
img.paste(icon, ((W - 150) // 2, 58), icon)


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


title = "PHP集成开发环境"
sub = "正在启动，首次运行需解压内置环境..."
d.text((W // 2, 236), title, font=font(34, True), fill=(244, 244, 245), anchor="mm")
d.text((W // 2, 288), sub, font=font(15), fill=(160, 160, 170), anchor="mm")

# 进度条装饰
bar_x, bar_y, bar_w, bar_h = 120, 340, 400, 4
d.rounded_rectangle(
    [bar_x, bar_y, bar_x + bar_w, bar_y + bar_h], radius=2, fill=(44, 44, 49)
)
d.rounded_rectangle(
    [bar_x, bar_y, bar_x + int(bar_w * 0.65), bar_y + bar_h],
    radius=2,
    fill=(124, 92, 240),
)

# NSIS BgImage 需要 BMP
out = BUILD / "splash.bmp"
img.save(out, format="BMP")
print(out, img.size)
