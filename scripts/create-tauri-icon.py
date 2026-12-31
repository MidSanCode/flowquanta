from pathlib import Path
from PIL import Image, ImageDraw

folder = Path('apps/desktop/src-tauri/icons')
folder.mkdir(parents=True, exist_ok=True)
image = Image.new('RGBA', (256, 256), '#203943')
draw = ImageDraw.Draw(image)
teal = '#9dd6c7'
draw.line([(75, 76), (128, 76), (128, 180), (181, 180)], fill=teal, width=12)
draw.line([(128, 76), (181, 76)], fill=teal, width=12)
draw.rounded_rectangle((36, 42, 100, 110), radius=14, fill='#f4f8f6', outline='#b7dacf', width=4)
draw.rounded_rectangle((156, 42, 220, 110), radius=14, fill='#dcece6', outline='#8dbeb0', width=4)
draw.rounded_rectangle((156, 146, 220, 214), radius=14, fill='#dcece6', outline='#8dbeb0', width=4)
image.save(folder / 'icon.png')
image.save(folder / 'icon.ico', format='ICO', sizes=[(32, 32), (64, 64), (128, 128), (256, 256)])
