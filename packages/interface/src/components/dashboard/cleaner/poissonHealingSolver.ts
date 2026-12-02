export type CloneSourceMode = 'current' | 'original';

export interface PoissonTileInput {
  readonly targetRgba: Uint8ClampedArray;
  readonly sourceRgba: Uint8ClampedArray;
  readonly mask: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly maxIterations?: number;
  readonly omega?: number;
  readonly cancelToken?: { readonly cancelled: boolean };
}

export interface PoissonTileOutput {
  readonly rgba: Uint8ClampedArray;
  readonly iterations: number;
  readonly cancelled: boolean;
}

export interface CloneStampParams {
  readonly targetRgba: Uint8ClampedArray;
  readonly sourceRgba: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  readonly srcX: number;
  readonly srcY: number;
  readonly dstX: number;
  readonly dstY: number;
  readonly radius: number;
  readonly aligned: boolean;
  readonly anchorOffset?: { readonly dx: number; readonly dy: number };
}

export const solvePoissonTileRedBlackSOR = (
  input: PoissonTileInput,
): PoissonTileOutput => {
  const { targetRgba, sourceRgba, mask, width, height } = input;
  const out = new Uint8ClampedArray(targetRgba);
  if (width <= 2 || height <= 2) {
    return { rgba: out, iterations: 0, cancelled: false };
  }

  const total = width * height;
  const maxIter = Math.max(1, Math.min(400, input.maxIterations ?? 80));
  const omega = Math.max(1.0, Math.min(1.95, input.omega ?? 1.72));

  const bufR = new Float32Array(total);
  const bufG = new Float32Array(total);
  const bufB = new Float32Array(total);
  const divR = new Float32Array(total);
  const divG = new Float32Array(total);
  const divB = new Float32Array(total);

  for (let i = 0; i < total; i += 1) {
    const p = i * 4;
    bufR[i] = targetRgba[p] ?? 0;
    bufG[i] = targetRgba[p + 1] ?? 0;
    bufB[i] = targetRgba[p + 2] ?? 0;
  }

  for (let y = 1; y < height - 1; y += 1) {
    const row = y * width;
    for (let x = 1; x < width - 1; x += 1) {
      const idx = row + x;
      if ((mask[idx] ?? 0) === 0) continue;
      const p = idx * 4;
      const pL = (idx - 1) * 4;
      const pR = (idx + 1) * 4;
      const pU = (idx - width) * 4;
      const pD = (idx + width) * 4;

      divR[idx] =
        4 * (sourceRgba[p] ?? 0) -
        (sourceRgba[pL] ?? 0) -
        (sourceRgba[pR] ?? 0) -
        (sourceRgba[pU] ?? 0) -
        (sourceRgba[pD] ?? 0);
      divG[idx] =
        4 * (sourceRgba[p + 1] ?? 0) -
        (sourceRgba[pL + 1] ?? 0) -
        (sourceRgba[pR + 1] ?? 0) -
        (sourceRgba[pU + 1] ?? 0) -
        (sourceRgba[pD + 1] ?? 0);
      divB[idx] =
        4 * (sourceRgba[p + 2] ?? 0) -
        (sourceRgba[pL + 2] ?? 0) -
        (sourceRgba[pR + 2] ?? 0) -
        (sourceRgba[pU + 2] ?? 0) -
        (sourceRgba[pD + 2] ?? 0);
    }
  }

  let completed = 0;
  let cancelled = false;
  for (let iter = 0; iter < maxIter; iter += 1) {
    if (input.cancelToken?.cancelled) {
      cancelled = true;
      break;
    }
    for (let parity = 0; parity < 2; parity += 1) {
      for (let y = 1; y < height - 1; y += 1) {
        const row = y * width;
        const startX = 1 + ((y + parity) & 1);
        for (let x = startX; x < width - 1; x += 2) {
          const idx = row + x;
          if ((mask[idx] ?? 0) === 0) continue;
          const nL = idx - 1;
          const nR = idx + 1;
          const nU = idx - width;
          const nD = idx + width;

          const gsR =
            0.25 *
            ((bufR[nL] ?? 0) +
              (bufR[nR] ?? 0) +
              (bufR[nU] ?? 0) +
              (bufR[nD] ?? 0) +
              (divR[idx] ?? 0));
          const gsG =
            0.25 *
            ((bufG[nL] ?? 0) +
              (bufG[nR] ?? 0) +
              (bufG[nU] ?? 0) +
              (bufG[nD] ?? 0) +
              (divG[idx] ?? 0));
          const gsB =
            0.25 *
            ((bufB[nL] ?? 0) +
              (bufB[nR] ?? 0) +
              (bufB[nU] ?? 0) +
              (bufB[nD] ?? 0) +
              (divB[idx] ?? 0));

          bufR[idx] = (1 - omega) * (bufR[idx] ?? 0) + omega * gsR;
          bufG[idx] = (1 - omega) * (bufG[idx] ?? 0) + omega * gsG;
          bufB[idx] = (1 - omega) * (bufB[idx] ?? 0) + omega * gsB;
        }
      }
    }
    completed += 1;
  }

  for (let i = 0; i < total; i += 1) {
    if ((mask[i] ?? 0) === 0) continue;
    const p = i * 4;
    out[p] = Math.max(0, Math.min(255, Math.round(bufR[i] ?? 0)));
    out[p + 1] = Math.max(0, Math.min(255, Math.round(bufG[i] ?? 0)));
    out[p + 2] = Math.max(0, Math.min(255, Math.round(bufB[i] ?? 0)));
  }

  return { rgba: out, iterations: completed, cancelled };
};

export const computeCloneStampPatch = (
  params: CloneStampParams,
): Uint8ClampedArray => {
  const {
    targetRgba,
    sourceRgba,
    width,
    height,
    srcX,
    srcY,
    dstX,
    dstY,
    radius,
    aligned,
    anchorOffset,
  } = params;
  const out = new Uint8ClampedArray(targetRgba);
  const r = Math.max(1, Math.round(radius));
  const rSq = r * r;
  const dx = aligned && anchorOffset ? anchorOffset.dx : srcX - dstX;
  const dy = aligned && anchorOffset ? anchorOffset.dy : srcY - dstY;

  for (let oy = -r; oy <= r; oy += 1) {
    const ty = Math.round(dstY + oy);
    if (ty < 0 || ty >= height) continue;
    for (let ox = -r; ox <= r; ox += 1) {
      const distSq = ox * ox + oy * oy;
      if (distSq > rSq) continue;
      const tx = Math.round(dstX + ox);
      if (tx < 0 || tx >= width) continue;
      const sx = Math.max(0, Math.min(width - 1, Math.round(tx + dx)));
      const sy = Math.max(0, Math.min(height - 1, Math.round(ty + dy)));
      const feather = Math.max(0, Math.min(1, 1 - Math.sqrt(distSq) / (r + 0.5)));
      const alpha = Math.min(1, feather * 1.4);
      const tIdx = (ty * width + tx) * 4;
      const sIdx = (sy * width + sx) * 4;
      out[tIdx] = Math.round((out[tIdx] ?? 0) * (1 - alpha) + (sourceRgba[sIdx] ?? 0) * alpha);
      out[tIdx + 1] = Math.round(
        (out[tIdx + 1] ?? 0) * (1 - alpha) + (sourceRgba[sIdx + 1] ?? 0) * alpha,
      );
      out[tIdx + 2] = Math.round(
        (out[tIdx + 2] ?? 0) * (1 - alpha) + (sourceRgba[sIdx + 2] ?? 0) * alpha,
      );
    }
  }
  return out;
};
