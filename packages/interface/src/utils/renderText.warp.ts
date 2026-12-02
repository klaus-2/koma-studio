import type {
  RenderTextBoutenStyle,
  RenderTextWarpMode,
} from "../typography/renderStyle";

export interface RubySegment {
  readonly base: string;
  readonly ruby: string | null;
}

export interface VerticalRunToken {
  readonly text: string;
  readonly tateChuYoko: boolean;
}

export interface BezierArcSample {
  readonly t: number;
  readonly distance: number;
  readonly x: number;
  readonly y: number;
  readonly angle: number;
}

export type Point2D = readonly [number, number];
export type Quad2D = readonly [Point2D, Point2D, Point2D, Point2D];
export type Matrix3x3 = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

const RUBY_PATTERN = /\{([^|{}]+)\|([^{}]+)\}|｜([^｜《》]+?)《([^《》]+)》/g;
const TCY_PATTERN = /(!\?|!!|\?\?|\?!|\d{2,4})/g;

const KINSOKU_NO_START = new Set(
  Array.from("、。，．！？）」』】〉》〕］｝ー々"),
);
const KINSOKU_NO_END = new Set(Array.from("（「『【〈《〔［｛"));

export const parseRubySegments = (text: string): RubySegment[] => {
  const segments: RubySegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(RUBY_PATTERN)) {
    const start = match.index ?? 0;
    if (start > cursor) {
      segments.push({ base: text.slice(cursor, start), ruby: null });
    }
    const base = match[1] ?? match[3] ?? "";
    const ruby = match[2] ?? match[4] ?? "";
    segments.push({ base, ruby: ruby || null });
    cursor = start + match[0].length;
  }
  if (cursor < text.length) {
    segments.push({ base: text.slice(cursor), ruby: null });
  }
  return segments;
};

export const tokenizeTateChuYoko = (text: string): VerticalRunToken[] => {
  const tokens: VerticalRunToken[] = [];
  let cursor = 0;
  for (const match of text.matchAll(TCY_PATTERN)) {
    const start = match.index ?? 0;
    if (start > cursor) {
      for (const ch of text.slice(cursor, start)) {
        tokens.push({ text: ch, tateChuYoko: false });
      }
    }
    tokens.push({ text: match[0], tateChuYoko: true });
    cursor = start + match[0].length;
  }
  if (cursor < text.length) {
    for (const ch of text.slice(cursor)) {
      tokens.push({ text: ch, tateChuYoko: false });
    }
  }
  return tokens;
};

export const applyVerticalKinsoku = (lines: readonly string[]): string[] => {
  const result = lines.map((line) => line);
  for (let i = 0; i < result.length - 1; i += 1) {
    const current = Array.from(result[i] ?? "");
    const next = Array.from(result[i + 1] ?? "");
    if (next.length > 0 && KINSOKU_NO_START.has(next[0] ?? "") && current.length > 1) {
      const moved = next.shift();
      if (moved) current.push(moved);
    } else if (
      current.length > 0 &&
      KINSOKU_NO_END.has(current[current.length - 1] ?? "")
    ) {
      const moved = current.pop();
      if (moved) next.unshift(moved);
    }
    result[i] = current.join("");
    result[i + 1] = next.join("");
  }
  return result.filter((line) => line.length > 0);
};

export const resolveBoutenGlyph = (style: RenderTextBoutenStyle): string => {
  if (style === "dot") return "・";
  if (style === "circle") return "○";
  if (style === "sesame") return "﹅";
  return "";
};

const evalCubic = (
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  p3: Point2D,
  t: number,
): Point2D => {
  const u = 1 - t;
  const uu = u * u;
  const tt = t * t;
  const b0 = uu * u;
  const b1 = 3 * uu * t;
  const b2 = 3 * u * tt;
  const b3 = tt * t;
  return [
    b0 * p0[0] + b1 * p1[0] + b2 * p2[0] + b3 * p3[0],
    b0 * p0[1] + b1 * p1[1] + b2 * p2[1] + b3 * p3[1],
  ];
};

const evalCubicTangentAngle = (
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  p3: Point2D,
  t: number,
): number => {
  const u = 1 - t;
  const dx =
    3 * u * u * (p1[0] - p0[0]) +
    6 * u * t * (p2[0] - p1[0]) +
    3 * t * t * (p3[0] - p2[0]);
  const dy =
    3 * u * u * (p1[1] - p0[1]) +
    6 * u * t * (p2[1] - p1[1]) +
    3 * t * t * (p3[1] - p2[1]);
  return Math.atan2(dy, dx);
};

export const buildCubicBezierArcLengthLut = (
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  p3: Point2D,
  samplesPerSegment = 100,
): BezierArcSample[] => {
  const count = Math.max(8, samplesPerSegment);
  const lut: BezierArcSample[] = [];
  let accum = 0;
  let prev = p0;
  for (let i = 0; i <= count; i += 1) {
    const t = i / count;
    const pt = evalCubic(p0, p1, p2, p3, t);
    if (i > 0) {
      accum += Math.hypot(pt[0] - prev[0], pt[1] - prev[1]);
    }
    lut.push({
      t,
      distance: accum,
      x: pt[0],
      y: pt[1],
      angle: evalCubicTangentAngle(p0, p1, p2, p3, t),
    });
    prev = pt;
  }
  return lut;
};

export const sampleBezierAtDistance = (
  lut: readonly BezierArcSample[],
  distance: number,
): { x: number; y: number; angle: number } => {
  const first = lut[0];
  const last = lut[lut.length - 1];
  if (!first || !last) return { x: 0, y: 0, angle: 0 };
  if (distance <= 0) return { x: first.x, y: first.y, angle: first.angle };
  if (distance >= last.distance) return { x: last.x, y: last.y, angle: last.angle };

  let lo = 0;
  let hi = lut.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if ((lut[mid]?.distance ?? 0) <= distance) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const a = lut[lo];
  const b = lut[hi];
  if (!a || !b) return { x: last.x, y: last.y, angle: last.angle };
  const span = Math.max(1e-6, b.distance - a.distance);
  const alpha = (distance - a.distance) / span;
  return {
    x: a.x + (b.x - a.x) * alpha,
    y: a.y + (b.y - a.y) * alpha,
    angle: a.angle + (b.angle - a.angle) * alpha,
  };
};

export const computeHomographyMatrix = (
  srcQuad: Quad2D,
  dstQuad: Quad2D,
): Matrix3x3 => {
  const a: number[][] = [];
  const b: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    const srcPt = srcQuad[i];
    const dstPt = dstQuad[i];
    if (!srcPt || !dstPt) continue;
    const [sx, sy] = srcPt;
    const [dx, dy] = dstPt;
    a.push([sx, sy, 1, 0, 0, 0, -dx * sx, -dx * sy]);
    b.push(dx);
    a.push([0, 0, 0, sx, sy, 1, -dy * sx, -dy * sy]);
    b.push(dy);
  }

  for (let col = 0; col < 8; col += 1) {
    const colRow = a[col];
    if (!colRow) continue;
    let pivotRow = col;
    let pivotVal = Math.abs(colRow[col] ?? 0);
    for (let row = col + 1; row < 8; row += 1) {
      const candidate = Math.abs(a[row]?.[col] ?? 0);
      if (candidate > pivotVal) {
        pivotVal = candidate;
        pivotRow = row;
      }
    }
    if (pivotRow !== col) {
      const swapRow = a[pivotRow];
      if (swapRow) {
        a[col] = swapRow;
        a[pivotRow] = colRow;
      }
      const tmpB = b[col] ?? 0;
      b[col] = b[pivotRow] ?? 0;
      b[pivotRow] = tmpB;
    }
    const activeRow = a[col];
    if (!activeRow) continue;
    const pivotEntry = activeRow[col] ?? 0;
    const diag = Math.abs(pivotEntry) < 1e-10 ? 1e-10 : pivotEntry;
    for (let j = col; j < 8; j += 1) {
      activeRow[j] = (activeRow[j] ?? 0) / diag;
    }
    b[col] = (b[col] ?? 0) / diag;
    for (let row = 0; row < 8; row += 1) {
      if (row === col) continue;
      const targetRow = a[row];
      if (!targetRow) continue;
      const factor = targetRow[col] ?? 0;
      if (factor === 0) continue;
      for (let j = col; j < 8; j += 1) {
        targetRow[j] = (targetRow[j] ?? 0) - factor * (activeRow[j] ?? 0);
      }
      b[row] = (b[row] ?? 0) - factor * (b[col] ?? 0);
    }
  }

  return [
    b[0] ?? 1,
    b[1] ?? 0,
    b[2] ?? 0,
    b[3] ?? 0,
    b[4] ?? 1,
    b[5] ?? 0,
    b[6] ?? 0,
    b[7] ?? 0,
    1,
  ];
};

export const toCssMatrix3d = (h: Matrix3x3): string => {
  const [h0, h1, h2, h3, h4, h5, h6, h7, h8] = h;
  const vals = [
    h0, h3, 0, h6,
    h1, h4, 0, h7,
    0,  0,  1, 0,
    h2, h5, 0, h8,
  ].map((v) => Number(v.toFixed(6)));
  return `matrix3d(${vals.join(", ")})`;
};

export const computeWarpOffset = (
  normalizedX: number,
  warpMode: RenderTextWarpMode,
  warpAmount: number,
  warpFrequency = 1,
): { dy: number; angle: number } => {
  if (warpMode === "none" || !Number.isFinite(warpAmount) || warpAmount === 0) {
    return { dy: 0, angle: 0 };
  }
  const x = Math.max(0, Math.min(1, normalizedX));
  if (warpMode === "bend") {
    const centered = x * 2 - 1;
    const dy = warpAmount * (1 - centered * centered);
    const slope = -4 * warpAmount * centered;
    return { dy, angle: Math.atan(slope * 0.02) };
  }
  const freq = Math.max(0.25, warpFrequency);
  const phase = x * Math.PI * 2 * freq;
  const dy = warpAmount * Math.sin(phase);
  const slope = warpAmount * Math.PI * 2 * freq * Math.cos(phase);
  return { dy, angle: Math.atan(slope * 0.01) };
};

const hash2D = (ix: number, iy: number, seed: number): number => {
  const n = Math.sin(ix * 127.1 + iy * 311.7 + seed * 74.7) * 43758.5453123;
  return n - Math.floor(n);
};

const valueNoise2D = (x: number, y: number, seed: number): number => {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = hash2D(ix, iy, seed);
  const b = hash2D(ix + 1, iy, seed);
  const c = hash2D(ix, iy + 1, seed);
  const d = hash2D(ix + 1, iy + 1, seed);
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
};

export const fbmNoise2D = (
  x: number,
  y: number,
  seed = 1,
  octaves = 3,
): number => {
  let total = 0;
  let amplitude = 0.5;
  let frequency = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i += 1) {
    total += valueNoise2D(x * frequency, y * frequency, seed + i * 17) * amplitude;
    norm += amplitude;
    amplitude *= 0.5;
    frequency *= 2;
  }
  return norm > 0 ? total / norm : 0;
};

export const applyInkBrushFilterToImageData = (
  data: Uint8ClampedArray,
  width: number,
  height: number,
  roughness: number,
  seed = 1,
): void => {
  const strength = Math.max(0, Math.min(1, roughness));
  if (strength <= 0 || width <= 0 || height <= 0) return;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4 + 3;
      const alpha = data[idx] ?? 0;
      if (alpha === 0) continue;
      const isEdge =
        x === 0 ||
        y === 0 ||
        x === width - 1 ||
        y === height - 1 ||
        (data[((y * width + (x - 1)) * 4) + 3] ?? 0) < 128 ||
        (data[((y * width + (x + 1)) * 4) + 3] ?? 0) < 128 ||
        (data[(((y - 1) * width + x) * 4) + 3] ?? 0) < 128 ||
        (data[(((y + 1) * width + x) * 4) + 3] ?? 0) < 128;
      if (!isEdge) continue;
      const n = fbmNoise2D(x * 0.25, y * 0.25, seed, 3);
      if (n < strength * 0.72) {
        data[idx] = Math.round(alpha * (1 - strength * 0.85));
      }
    }
  }
};
