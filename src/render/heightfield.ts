export interface HeightfieldBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export function sampleHeightBilinear(
  data: Float32Array,
  width: number,
  height: number,
  bounds: HeightfieldBounds,
  x: number,
  y: number,
): number {
  const u = clamp01((x - bounds.minX) / (bounds.maxX - bounds.minX)) * (width - 1);
  const v = clamp01((y - bounds.minY) / (bounds.maxY - bounds.minY)) * (height - 1);
  const x0 = Math.floor(u);
  const y0 = Math.floor(v);
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const tx = u - x0;
  const ty = v - y0;
  const a = data[y0 * width + x0] ?? 0;
  const b = data[y0 * width + x1] ?? a;
  const c = data[y1 * width + x0] ?? a;
  const d = data[y1 * width + x1] ?? a;
  return lerp(lerp(a, b, tx), lerp(c, d, tx), ty);
}

export function sampleByteNearest(
  data: Uint8Array,
  width: number,
  height: number,
  bounds: HeightfieldBounds,
  x: number,
  y: number,
): number {
  const column = Math.round(clamp01((x - bounds.minX) / (bounds.maxX - bounds.minX)) * (width - 1));
  const row = Math.round(clamp01((y - bounds.minY) / (bounds.maxY - bounds.minY)) * (height - 1));
  return data[row * width + column] ?? 0;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function lerp(a: number, b: number, amount: number): number {
  return a + (b - a) * amount;
}
