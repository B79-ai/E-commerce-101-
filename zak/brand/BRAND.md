# ZAK brand guide

Use this file when building any ZAK screen: the Telegram mini app, the website, the seller bot and the POS app.

## Logo

The logo is two forward-leaning strokes (the master number 11: merchant and courier moving forward together), followed by the lowercase wordmark "zak".

| File | Use |
|---|---|
| `zak-logo.svg` | Mark + "zak" wordmark on light backgrounds (website header, invoices). The wordmark uses Space Grotesk Bold, so load that font on the page |
| `zak-mark.svg` | Mark only, navy + orange, on white or light backgrounds |
| `zak-mark-on-orange.svg` | Mark in navy + white, on orange backgrounds |
| `zak-mark-on-navy.svg` | Mark in white + orange, on navy backgrounds |
| `zak-app-icon.svg` / `zak-app-icon-512.png` / `zak-app-icon-1024.png` | Telegram bot avatar (upload the PNG in @BotFather → /setuserpic), mini app icon, favicon, POS launcher icon |
| `zak-mark-1024.png` | Large transparent mark for slides and print |

Rules:
- Never stretch, rotate or recolor the strokes outside the three color versions above.
- Keep clear space around the mark at least half the mark's width.
- Smallest size: 16 px tall for the mark, 24 px tall for the full logo.

## Colors: 70 / 20 / 10

| Token | Hex | Share | Use |
|---|---|---|---|
| `--zak-bg` | `#FFFAF5` | 70% | Page background (warm white) |
| `--zak-surface` | `#FFFFFF` | (part of 70%) | Cards, header, bottom bars |
| `--zak-navy` | `#13233F` | 20% | Text, headings, dark panels, secondary buttons |
| `--zak-orange` | `#F26A1B` | 10% | Primary buttons, cart, main Telegram button, active tab |
| `--zak-orange-text` | `#B8460C` | | Orange text (prices, links) on light backgrounds. Plain orange text is too light to read |
| `--zak-peach` | `#FFF0E4` | | Highlight panels, selected chips |
| `--zak-line` | `#E8DCCF` | | Borders and dividers |
| `--zak-muted` | `#3D4659` | | Secondary text |

Text on orange buttons is **navy (#13233F), bold**, never white, because white on this orange fails contrast.

## Numerology system (ZAK = 10 → 1 Chaldean, 11 → 2 Pythagorean)

- **Font sizes** (digits add up to 10 → 1, plus 11): 55 / 37 / 28 / 19 px on web. On mobile: 28 / 22 / 19 / 16, labels 11.
- **Fonts:** Space Grotesk Bold for headings and the wordmark; Inter for body text.
- **Spacing:** base 10: 10, 20, 40, 80 px.
- **Corner radius:** 10 px. Pills: half their height.
- **Button height:** 46 px (4 + 6 = 10). Never below 44 px for touch.
- **Ratios:** product photos 1:1, banners 2:1, product grids 2 columns on mobile.
- **Page width:** max 1180 px (1 + 1 + 8 + 0 = 10).
- **Counts:** show 10 categories and 10 products per "picks" section where possible.

## Telegram mini app notes

- Use Telegram's MainButton for the main action ("View cart", "Add to cart") and set its color to `#F26A1B` and text color to `#13233F`.
- Use the header color `#FFFFFF` and background color `#FFFAF5` (`Telegram.WebApp.setHeaderColor` / `setBackgroundColor`).
- All text must work in Burmese, so leave room for longer and taller lines.
