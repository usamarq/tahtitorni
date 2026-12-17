/* Color math for the color sampler: sRGB to and from linear light, OKLab
   for perceptual distance, and correlated color temperature, which says
   what kind of star (if any) shines a given color. No DOM in here. */

/** linear-light sRGB, each channel 0..1 */
export type RGB = [number, number, number];
/** OKLab: L 0..1, a and b roughly -0.4..0.4 */
export type Lab = [number, number, number];

/* 8-bit sRGB -> linear light, precomputed once */
const LINEAR = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  LINEAR[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}
export const toLinear = (v8: number) => LINEAR[v8];

export function to8bit(x: number) {
  const c = x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(c * 255)));
}

export function hex8(r: number, g: number, b: number) {
  return '#' + ((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1).toUpperCase();
}

export function hexToRGB(hex: string): RGB {
  const v = parseInt(hex.replace('#', ''), 16);
  return [toLinear((v >> 16) & 255), toLinear((v >> 8) & 255), toLinear(v & 255)];
}

export const luminance = ([r, g, b]: RGB) => 0.2126729 * r + 0.7151522 * g + 0.072175 * b;

/* Björn Ottosson's OKLab, straight from linear sRGB */
export function oklab([r, g, b]: RGB): Lab {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

export function labDist(p: Lab, q: Lab) {
  const dl = p[0] - q[0];
  const da = p[1] - q[1];
  const db = p[2] - q[2];
  return Math.sqrt(dl * dl + da * da + db * db);
}

/** hue in degrees, saturation and lightness in percent, from 8-bit sRGB */
export function hsl(r8: number, g8: number, b8: number): [number, number, number] {
  const r = r8 / 255;
  const g = g8 / 255;
  const b = b8 / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  let h = 0;
  let s = 0;
  if (d > 0) {
    s = d / (1 - Math.abs(2 * l - 1));
    if (max === r) h = ((g - b) / d + 6) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
  }
  return [Math.round(h) % 360, Math.round(s * 100), Math.round(l * 100)];
}

/* ---------------------------------------------------------------- names */

export type Named = { name: string; hex: string; lab: Lab };

/** parses "rrggbb name" lines (see src/data/color-names.ts) */
export function parseNames(src: string): Named[] {
  const out: Named[] = [];
  for (const line of src.split('\n')) {
    if (line.length < 8) continue;
    const hex = '#' + line.slice(0, 6).toUpperCase();
    out.push({ name: line.slice(7), hex, lab: oklab(hexToRGB(hex)) });
  }
  return out;
}

/* Names lean on hue and chroma: lightness counts half. Unweighted, a dark
   neutral gray comes out "dark brown" and a dark brown "dark gray", and
   lightness is the least trustworthy part of a reading anyway, since the
   camera sets its own exposure. */
function nameDist(p: Lab, q: Lab) {
  const dl = (p[0] - q[0]) * 0.5;
  const da = p[1] - q[1];
  const db = p[2] - q[2];
  return Math.sqrt(dl * dl + da * da + db * db);
}

/** The closest name. A little stickiness keeps a color that sits on the
    line between two names from flickering back and forth. */
export function nearestName(names: Named[], lab: Lab, current?: Named | null) {
  let best = names[0];
  let bestD = Infinity;
  let curD = Infinity;
  for (const n of names) {
    const d = nameDist(n.lab, lab);
    if (d < bestD) {
      bestD = d;
      best = n;
    }
    if (n === current) curD = d;
  }
  if (current && curD - bestD < 0.01) return { named: current, d: curD };
  return { named: best, d: bestD };
}

/* ---------------------------------------------------------------- stars */

/* Planckian locus in CIE 1960 uv: Krystek's (1985) rational fit, good
   from 1,000 K to 15,000 K */
function locus(T: number): [number, number] {
  const T2 = T * T;
  return [
    (0.860117757 + 1.54118254e-4 * T + 1.28641212e-7 * T2) / (1 + 8.42420235e-4 * T + 7.08145163e-7 * T2),
    (0.317398726 + 4.22806245e-5 * T + 4.20481691e-8 * T2) / (1 - 2.89741816e-5 * T + 1.61456053e-7 * T2),
  ];
}

/* searched in mireds (1e6 / T), where the locus is evenly spaced */
const MIRED_HOT = 1e6 / 15000;
const MIRED_COOL = 1e6 / 1000;

/** Correlated color temperature in kelvin, and Duv: how far the color sits
    from the blackbody locus (positive is greener, negative pinker). */
export function cct([r, g, b]: RGB): { T: number; duv: number } | null {
  const X = 0.4124564 * r + 0.3575761 * g + 0.1804375 * b;
  const Y = 0.2126729 * r + 0.7151522 * g + 0.072175 * b;
  const Z = 0.0193339 * r + 0.119192 * g + 0.9503041 * b;
  const den = X + 15 * Y + 3 * Z;
  if (!(den > 0)) return null;
  const u = (4 * X) / den;
  const v = (6 * Y) / den;
  const d2 = (mired: number) => {
    const [lu, lv] = locus(1e6 / mired);
    return (u - lu) ** 2 + (v - lv) ** 2;
  };
  /* coarse scan, then a ternary search around the best step */
  let bestM = MIRED_HOT;
  let bestD = Infinity;
  for (let m = MIRED_HOT; m <= MIRED_COOL; m += 4) {
    const d = d2(m);
    if (d < bestD) {
      bestD = d;
      bestM = m;
    }
  }
  let lo = Math.max(MIRED_HOT, bestM - 4);
  let hi = Math.min(MIRED_COOL, bestM + 4);
  for (let i = 0; i < 28; i++) {
    const a = lo + (hi - lo) / 3;
    const c = hi - (hi - lo) / 3;
    if (d2(a) < d2(c)) hi = c;
    else lo = a;
  }
  const m = (lo + hi) / 2;
  const [lu, lv] = locus(1e6 / m);
  return { T: 1e6 / m, duv: Math.sign(v - lv) * Math.hypot(u - lu, v - lv) };
}

/* spectral classes by effective temperature, each with a bright example */
const CLASSES: [number, string, string][] = [
  [10000, 'B', 'Rigel'],
  [7500, 'A', 'Sirius'],
  [6000, 'F', 'Polaris'],
  [5200, 'G', 'the Sun'],
  [3700, 'K', 'Arcturus'],
  [2400, 'M', 'Betelgeuse'],
];
/* how far off the blackbody locus a color may sit and still pass for a
   star; camera white balance is rarely better than this */
const STAR_DUV = 0.02;

/** one line on the star that would shine this color, if any could */
export function starFor(rgb: RGB): string {
  if (luminance(rgb) < 0.005) return 'as dark as the sky between stars';
  const c = cct(rgb);
  if (!c || Math.abs(c.duv) > STAR_DUV) return 'no star shines this color';
  const kelvin = (Math.round(c.T / 100) * 100).toLocaleString('en-US');
  /* 1,000 K is the edge of the search, not a measurement */
  if (c.T < 2400) return c.T < 1050 ? 'redder than any star' : `redder than any star, about ${kelvin} K`;
  if (c.T > 14900) return 'as a star: B-type, over 15,000 K, like Spica';
  const [, cls, like] = CLASSES.find(([min]) => c.T >= min)!;
  return `as a star: ${cls}-type, about ${kelvin} K, like ${like}`;
}
