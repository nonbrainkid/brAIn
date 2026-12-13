"""Рендер баннера brAIn в PNG/PDF через headless Chrome.

Использование:
  python render.py                       # 3 варианта-превью с образцом QR
  python render.py --url https://... --brand lime --final   # финал: настоящий QR, PNG + PDF + PNG без шапки
"""
import argparse, html, pathlib, subprocess, sys
import segno

HERE = pathlib.Path(__file__).resolve().parent
OUT = HERE / "out"
BUILD = HERE / ".build"
CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
W, H = 2276, 5121


def qr_svg(url: str) -> str:
    q = segno.make(url, error="h")  # H = 30% коррекции: переживёт печать и блики
    return q.svg_inline(scale=1, border=0, dark="#0D0F0A", omitsize=True)


def build_html(url: str, placeholder: bool, name: str = "", tg: str = "") -> pathlib.Path:
    src = (HERE / "banner.html").read_text(encoding="utf-8")
    if name and tg:  # контакт представителя вместо красных плейсхолдеров
        src = src.replace('<div class="name ph">Имя Фамилия</div>', f'<div class="name">{html.escape(name)}</div>')
        src = src.replace('<div class="tg ph">Telegram: @username</div>', f'<div class="tg">Telegram: {html.escape(tg)}</div>')
    svg = qr_svg(url)
    if placeholder:
        svg += ('<div style="position:absolute;inset:0;display:grid;place-items:center">'
                '<div style="background:#FF3B30;color:#fff;font:800 64px Unbounded,sans-serif;'
                'padding:18px 34px;border-radius:24px;transform:rotate(-12deg)">ОБРАЗЕЦ QR</div></div>')
    src = src.replace('<div class="qr" id="qr"><!--QR--></div>',
                      f'<div class="qr" id="qr" style="position:relative">{svg}</div>')
    BUILD.mkdir(exist_ok=True)
    p = BUILD / ("banner-placeholder.html" if placeholder else "banner-final.html")
    p.write_text(src, encoding="utf-8")
    return p


def chrome(args):
    base = [CHROME, "--headless=new", "--disable-gpu", "--hide-scrollbars",
            "--force-device-scale-factor=1", "--virtual-time-budget=10000",
            "--run-all-compositor-stages-before-draw"]
    subprocess.run(base + args, check=True, capture_output=True)


def shot(html: pathlib.Path, query: str, out: pathlib.Path):
    chrome([f"--window-size={W},{H}", f"--screenshot={out}", html.as_uri() + query])
    print("PNG", out)


def pdf(html: pathlib.Path, query: str, out: pathlib.Path):
    # размер страницы = размер фрейма; 1px CSS = 1/96 дюйма
    page = html.with_suffix(".pdf.html")
    s = html.read_text(encoding="utf-8").replace(
        "</style>", f"@page {{ size:{W}pt {H}pt; margin:0 }} html{{zoom:1.3333333}} html,body{{-webkit-print-color-adjust:exact;print-color-adjust:exact}}</style>", 1)
    page.write_text(s, encoding="utf-8")
    chrome(["--no-pdf-header-footer", f"--print-to-pdf={out}", page.as_uri() + query])
    print("PDF", out)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default="https://example.com/brain-qr-placeholder")
    ap.add_argument("--brand", default=None)
    ap.add_argument("--final", action="store_true")
    ap.add_argument("--name", default="")
    ap.add_argument("--tg", default="")
    a = ap.parse_args()
    OUT.mkdir(exist_ok=True)
    if not a.final:
        html = build_html(a.url, placeholder=True)
        for b in (a.brand.split(",") if a.brand else ["lime", "coral", "violet", "mint", "pink"]):
            shot(html, f"?brand={b}", OUT / f"preview-{b}.png")
        return
    if not a.brand or a.url.startswith("https://example.com") or not (a.name and a.tg):
        sys.exit("--final требует --brand, настоящий --url, --name и --tg")
    page = build_html(a.url, placeholder=False, name=a.name, tg=a.tg)
    shot(page, f"?brand={a.brand}", OUT / f"brAIn-banner-{a.brand}.png")
    shot(page, f"?brand={a.brand}&header=off", OUT / f"brAIn-banner-{a.brand}-no-header.png")
    pdf(page, f"?brand={a.brand}", OUT / f"brAIn-banner-{a.brand}.pdf")

    tiles(OUT / f"brAIn-banner-{a.brand}-no-header.png", a.brand)


def tiles(png: pathlib.Path, brand: str):
    """Figma ужимает картинки больше 4096 px, поэтому режем на 2 части по пустой полосе фона."""
    from PIL import Image, ImageStat
    im = Image.open(png).convert("RGB")
    split = min(range(3760, 3870), key=lambda y: sum(ImageStat.Stat(im.crop((0, y, W, y + 1))).stddev))
    im.crop((0, 0, W, split)).save(OUT / f"figma-{brand}-1-Y0.png")
    im.crop((0, split, W, H)).save(OUT / f"figma-{brand}-2-Y{split}.png")
    print("TILES split at", split)


if __name__ == "__main__":
    main()
