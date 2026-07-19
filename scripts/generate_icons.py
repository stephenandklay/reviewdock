from pathlib import Path

from PIL import Image, ImageDraw, ImageFont


ROOT = Path(__file__).resolve().parents[1]
BUILD = ROOT / "build"
BUILD.mkdir(exist_ok=True)
SIZE = 1024

canvas = Image.new("RGBA", (SIZE, SIZE), "#1d1e1a")
draw = ImageDraw.Draw(canvas)

# Subtle dock grid and a hard-edged signal shadow echo the product UI.
for position in range(96, SIZE, 128):
    draw.line((position, 0, position, SIZE), fill="#292a25", width=3)
    draw.line((0, position, SIZE, position), fill="#292a25", width=3)
draw.rounded_rectangle((202, 222, 854, 874), radius=82, fill="#8f341f")
draw.rounded_rectangle((170, 170, 822, 822), radius=82, fill="#ef5b32")
draw.rounded_rectangle((170, 170, 822, 822), radius=82, outline="#fffdf8", width=18)

font_paths = [
    Path(r"C:\Windows\Fonts\msyhbd.ttc"),
    Path(r"C:\Windows\Fonts\simhei.ttf"),
]
font_path = next((item for item in font_paths if item.exists()), None)
if font_path:
    font = ImageFont.truetype(str(font_path), 430)
    text = "坞"
else:
    font = ImageFont.truetype("DejaVuSans-Bold.ttf", 400)
    text = "R"
bounds = draw.textbbox((0, 0), text, font=font)
width, height = bounds[2] - bounds[0], bounds[3] - bounds[1]
draw.text(((SIZE - width) / 2, (SIZE - height) / 2 - bounds[1] - 12), text, font=font, fill="#fffdf8")

canvas.save(BUILD / "icon.png")
canvas.save(BUILD / "icon.ico", format="ICO", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
canvas.save(BUILD / "icon.icns", format="ICNS")
print(f"Generated icons in {BUILD}")
