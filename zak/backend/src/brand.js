// ZAK brand: orange background, navy + white double stroke. Colours taken from the app icon.
export const BRAND = { orange: '#F26A1B', navy: '#13233F', white: '#FFFFFF', textOrange: '#C2410C' };   // textOrange: orange text on white (readable)

/** The ZAK mark as SVG shapes in a 512×512 box: orange square, navy stroke, white stroke. */
export const MARK_PATHS = `<rect width="512" height="512" fill="${BRAND.orange}"/><path d="M210 136h63l-71 240h-63z" fill="${BRAND.navy}"/><path d="M310 136h64l-72 240h-64z" fill="${BRAND.white}"/>`;

/** The mark at any size (for HTML pages and reports). */
export const markSvg = (px, radius = Math.round(px / 4)) =>
  `<svg width="${px}" height="${px}" viewBox="0 0 512 512" role="img" aria-label="Zak" style="display:block;flex-shrink:0;border-radius:${radius}px">${MARK_PATHS}</svg>`;

/**
 * A QR code (SVG) with the ZAK logo in the middle. Uses the highest error correction (H, up to 30% of the
 * code can be covered) and covers only ~5% of it, so phones still read it reliably.
 */
export async function qrWithLogo(QRCode, text) {
  const svg = await QRCode.toString(text, { type: 'svg', errorCorrectionLevel: 'H', margin: 0 });
  const n = Number(/viewBox="0 0 (\d+) \d+"/.exec(svg)[1]);       // modules across
  const logo = Math.round(n * 0.22); const pad = 1;
  const at = (n - logo) / 2;
  const overlay = `<rect x="${at - pad}" y="${at - pad}" width="${logo + 2 * pad}" height="${logo + 2 * pad}" fill="#FFFFFF"/>`
    + `<svg x="${at}" y="${at}" width="${logo}" height="${logo}" viewBox="0 0 512 512">${MARK_PATHS}</svg>`;
  return svg.replace(/<\/svg>\s*$/, `${overlay}</svg>`);
}
