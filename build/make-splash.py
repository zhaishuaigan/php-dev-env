"""生成 NSIS 便携版首次解压期间的引导图与动画：

- build/splash.bmp          : electron-builder 要求的静态 BMP（splashImage 入口）
- build/splash-frames/fNN.bmp : BgImage 逐帧切换播放的动画帧
- build/splash.gif          : 动画预览图（便于查看效果，NSIS 运行时不直接播放）

背景：AnimGif 插件与 electron-builder 自带的 Unicode NSIS 3.0.4.1 不兼容，
实测无法播放 GIF，NSIS 阶段一直只显示静态 splash.bmp。改由 BgImage 插件
原生支持的方式——把动画拆成多张 BMP，NSIS 里循环 SetBg + Redraw + Sleep
切换，形成真正的动画。Electron 启动后的实时进度动画仍由 renderer/splash.html
接管。

依赖 Pillow：python -m pip install pillow
图标取 build/icon.png（透明背景），每次重绘图标后重跑本脚本即可同步。
"""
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

    # 状态文字水平居中（不再绘制转圈指示器）
    f = font(15)
    d.text((W // 2, 270), TEXT, font=f, fill=(176, 176, 186), anchor="mm")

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
    """转成索引色帧，供 GIF 保存。

    AnimGif 是基于 2010 年 Juan Soulie 代码的老插件，对 delta 帧、
    局部调色板、透明 GCE 支持很差。这里强制：
    - 每帧一张完整画布（不做帧间差分）
    - 统一全局调色板（避免逐帧局部调色板）
    - 不透明、不做 dispose
    这是老式 GIF 解码器兼容性最好的组合。
    """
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

    # BgImage 逐帧切换所需的 BMP 序列（NSIS 运行时真正播放这些帧）。
    # 用 24-bit BMP 保证与 BgImage 的 LoadImage(IMAGE_BITMAP) 完全兼容。
    frames_dir = BUILD / "splash-frames"
    frames_dir.mkdir(parents=True, exist_ok=True)
    # 清理旧帧，避免帧数变化后残留
    for old in frames_dir.glob("f*.bmp"):
        old.unlink()
    for i, frame in enumerate(frames):
        frame.save(frames_dir / f"f{i:02d}.bmp", format="BMP")

    # splash.gif 仅作为动画预览（人眼查看效果用），NSIS 运行时不播放它。
    gif_frames = quantize_frames(frames)
    gif_out = BUILD / "splash.gif"
    gif_frames[0].save(
        gif_out,
        format="GIF",
        save_all=True,
        append_images=gif_frames[1:],
        duration=GIF_DURATION_MS,
        loop=0,
        optimize=False,
        disposal=2,
        include_color_table=True,
        interlace=False,
    )

    print(
        f"generated {bmp_out}, {gif_out} and "
        f"{frames_dir} ({FRAME_COUNT} frames)"
    )


if __name__ == "__main__":
    main()
