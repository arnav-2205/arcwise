// Colours added for the map (cycles, uncertain edges). Same moss palette; contrast is checked in tests/ui.

/** Canvas background of the map (Graph2D draws on this). */
export const MAP_BG = '#363931';
/** Import cycle: the theme's "high" severity tone, reused rather than a new hue. */
export const CYCLE_COLOR = '#F0A472';
/** Heuristic/unresolved edges keep the normal link colour but are dashed; the legend sample uses this tone. */
export const UNCERTAIN_EDGE = '#B9BFAD';

function channel(c: number) {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

/** WCAG relative luminance of a #RRGGBB colour. */
export function luminance(hex: string): number {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) throw new Error(`Not a #RRGGBB colour: ${hex}`);
  const [r, g, b] = [m[1], m[2], m[3]].map(x => channel(parseInt(x, 16)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio between two colours (1 to 21). */
export function contrastRatio(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}
