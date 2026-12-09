"""生成 NSIS 便携版启动画面的多帧动画 BMP。

- build/splash.bmp                   第 1 帧（electron-builder 的 splashImage 引用）
- build/splash-frames/frame-NN.bmp   全部帧（由 portable-cache.nsi 嵌入安装包）

依赖 Pillow：python -m pip install pillow
图标取 build/icon.png（透明背景），每次重绘图标后重跑本脚本即可同步。
"""
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
BUILD = ROOT / "build"
FRAMES_DIR = BUILD / "splash-frames"

W, H = 640, 400

# (进度百分比, 状态文字) —— 与 portable-cache.nsi 的解压阶段一一对应
FRAMES = [
    (5, "正在初始化，请稍候..."),
    (12, "正在解压程序主体..."),
    (20, "正在解压界面资源..."),
    (28, "正在解压运行库..."),
    (36, "正在解压 Web 服务器..."),
    (46, "正在解压缓存服务..."),
    (56, "正在解压 PHP 8.3..."),
    (66, "正在解压 PHP 8.4..."),
    (78, "正在解压数据库..."),
    (90, "正在解压数据库程序文件..."),
    (100, "正在启动应用..."),
]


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


def make_frame(progress, text, index):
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
    bbox = d.textbbox((0, 0), text, font=f)
    text_w = bbox[2] - bbox[0]
    spinner_d = 18
    gap = 10
    start_x = (W - (spinner_d + gap + text_w)) // 2
    cy = 270
    cx = start_x + spinner_d // 2
    angle = (index * 50) % 360
    d.arc(
        [cx - spinner_d // 2, cy - spinner_d // 2, cx + spinner_d // 2, cy + spinner_d // 2],
        start=angle,
        end=angle + 285,
        fill=(150, 118, 255),
        width=3,
    )
    d.text((start_x + spinner_d + gap, cy), text, font=f, fill=(176, 176, 186), anchor="lm")

    # 进度条
    bar_x, bar_y, bar_w, bar_h = 120, 330, 400, 6
    d.rounded_rectangle(
        [bar_x, bar_y, bar_x + bar_w, bar_y + bar_h], radius=3, fill=(44, 44, 49)
    )
    filled = int(bar_w * progress / 100)
    if filled > 0:
        d.rounded_rectangle(
            [bar_x, bar_y, bar_x + filled, bar_y + bar_h], radius=3, fill=(124, 92, 240)
        )
    d.text(
        (bar_x + bar_w + 14, bar_y + bar_h // 2),
        f"{progress}%",
        font=font(12),
        fill=(140, 140, 150),
        anchor="lm",
    )

    return img


def main():
    FRAMES_DIR.mkdir(parents=True, exist_ok=True)
    for i, (progress, text) in enumerate(FRAMES, 1):
        img = make_frame(progress, text, i)
        out = FRAMES_DIR / f"frame-{i:02d}.bmp"
        img.save(out, format="BMP")
        if i == 1:
            img.save(BUILD / "splash.bmp", format="BMP")
    print(f"generated {len(FRAMES)} frames -> {FRAMES_DIR}")


if __name__ == "__main__":
    main()
