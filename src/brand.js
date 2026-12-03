// ZAK brand: orange background, navy + white double stroke. Colours taken from the app icon.
export const BRAND = { orange: '#F26A1B', navy: '#13233F', white: '#FFFFFF', textOrange: '#C2410C' };   // textOrange: orange text on white (readable)

/** The ZAK mark as SVG shapes in a 512×512 box: orange square, navy stroke, white stroke. */
export const MARK_PATHS = `<rect width="512" height="512" fill="${BRAND.orange}"/><path d="M210 136h63l-71 240h-63z" fill="${BRAND.navy}"/><path d="M310 136h64l-72 240h-64z" fill="${BRAND.white}"/>`;

/** The mark at any size (for HTML pages and reports). */
export const markSvg = (px, radius = Math.round(px / 4)) =>
  `<svg width="${px}" height="${px}" viewBox="0 0 512 512" role="img" aria-label="Zak" style="display:block;flex-shrink:0;border-radius:${radius}px">${MARK_PATHS}</svg>`;
