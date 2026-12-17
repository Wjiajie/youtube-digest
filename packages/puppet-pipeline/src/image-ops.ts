import { PNG } from "pngjs";

export interface TightCropResult {
  png: PNG;
  rect: { x: number; y: number; width: number; height: number };
  nonEmptyPixels: number;
  coverage: number;
}

export function decodePng(buffer: Buffer): PNG {
  return PNG.sync.read(buffer);
}

export function encodePng(png: PNG): Buffer {
  return PNG.sync.write(png);
}

/**
 * Official Nano Banana 3 recommendation: threshold sparse nearly-transparent
 * noise pixels (alpha < 16) to 0 so tight bounding boxes stay crisp.
 */
export function cleanNativeAlpha(png: PNG, threshold = 16): PNG {
  const data = png.data;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3]! < threshold) {
      data[i] = 0;
      data[i + 1] = 0;
      data[i + 2] = 0;
      data[i + 3] = 0;
    }
  }
  return png;
}

export interface MatteOptions {
  /** If true, auto-detect whether image already has transparent corners. */
  autoDetect?: boolean;
  /** Color distance tolerance (0..255) for flood-fill background removal. */
  tolerance?: number;
  /** Suppress green chroma spill on semi-transparent boundary pixels. */
  despillGreen?: boolean;
}

/**
 * Deterministic border-seeded flood-fill background removal + green chroma
 * spill suppression for solid-matte outputs (e.g. #00FF00 or pure white).
 * If the image already has transparent corners (native RGBA), only runs
 * sparse alpha cleanup.
 */
export function stripSolidBackground(png: PNG, options: MatteOptions = {}): PNG {
  const { width, height, data } = png;
  const autoDetect = options.autoDetect !== false;
  const tolerance = options.tolerance ?? 64;

  const corners = [
    0,
    (width - 1) * 4,
    (height - 1) * width * 4,
    ((height - 1) * width + (width - 1)) * 4,
  ];

  // If corners are already transparent, this is a native RGBA PNG.
  if (autoDetect && corners.every((idx) => (data[idx + 3] ?? 255) < 16)) {
    return cleanNativeAlpha(png, 16);
  }

  // Average corner RGB as key color
  let kr = 0;
  let kg = 0;
  let kb = 0;
  for (const idx of corners) {
    kr += data[idx]!;
    kg += data[idx + 1]!;
    kb += data[idx + 2]!;
  }
  kr /= corners.length;
  kg /= corners.length;
  kb /= corners.length;

  const isGreenMatte = kg > 160 && kg - Math.max(kr, kb) > 55;
  const despillGreen = options.despillGreen ?? isGreenMatte;

  const visited = new Uint8Array(width * height);
  const bgMask = new Uint8Array(width * height);
  const queue = new Int32Array(width * height);
  let head = 0;
  let tail = 0;

  const matchesBg = (pxIndex: number): boolean => {
    const i = pxIndex * 4;
    const a = data[i + 3]!;
    if (a < 16) return true;
    const r = data[i]!;
    const g = data[i + 1]!;
    const b = data[i + 2]!;
    if (isGreenMatte) {
      // Generous green-screen classification: high green dominance
      const greenExcess = g - Math.max(r, b);
      if (greenExcess > 48 && g > 110) return true;
    }
    const dist = Math.hypot(r - kr, g - kg, b - kb);
    return dist <= tolerance;
  };

  const enqueue = (x: number, y: number) => {
    const idx = y * width + x;
    if (visited[idx]) return;
    visited[idx] = 1;
    if (matchesBg(idx)) {
      bgMask[idx] = 1;
      queue[tail++] = idx;
    }
  };

  for (let x = 0; x < width; x++) {
    enqueue(x, 0);
    enqueue(x, height - 1);
  }
  for (let y = 0; y < height; y++) {
    enqueue(0, y);
    enqueue(width - 1, y);
  }

  while (head < tail) {
    const idx = queue[head++]!;
    const x = idx % width;
    const y = (idx - x) / width;
    if (x > 0) enqueue(x - 1, y);
    if (x + 1 < width) enqueue(x + 1, y);
    if (y > 0) enqueue(x, y - 1);
    if (y + 1 < height) enqueue(x, y + 1);
  }

  // For chroma-green mattes, also strip enclosed interior green pockets (e.g. between hair wisps or arms)
  if (isGreenMatte) {
    for (let idx = 0; idx < width * height; idx++) {
      if (bgMask[idx]) continue;
      const i = idx * 4;
      const r = data[i]!;
      const g = data[i + 1]!;
      const b = data[i + 2]!;
      if (g > 120 && g - Math.max(r, b) > 52) {
        bgMask[idx] = 1;
      }
    }
  }

  // Clear background pixels and softly feather + despill 1px fringe
  for (let idx = 0; idx < width * height; idx++) {
    const i = idx * 4;
    if (bgMask[idx]) {
      data[i] = 0;
      data[i + 1] = 0;
      data[i + 2] = 0;
      data[i + 3] = 0;
    } else if (despillGreen) {
      const r = data[i]!;
      const g = data[i + 1]!;
      const b = data[i + 2]!;
      const maxRB = Math.max(r, b);
      if (g > maxRB) {
        const excess = g - maxRB;
        // Check if adjacent to background
        const x = idx % width;
        const y = (idx - x) / width;
        const nearBg =
          (x > 0 && bgMask[idx - 1]) ||
          (x + 1 < width && bgMask[idx + 1]) ||
          (y > 0 && bgMask[idx - width]) ||
          (y + 1 < height && bgMask[idx + width]);
        if (nearBg) {
          data[i + 1] = Math.round(maxRB + excess * 0.15);
          if (excess > 30) {
            data[i + 3] = Math.max(0, Math.round(data[i + 3]! * (1 - Math.min(0.85, excess / 140))));
          }
        } else if (excess > 24) {
          data[i + 1] = Math.round(maxRB + excess * 0.45);
        }
      }
    }
  }

  return cleanNativeAlpha(png, 16);
}

/**
 * Resize PNG using bilinear interpolation to match canonical canvas dimensions.
 */
export function resizePngBilinear(src: PNG, targetW: number, targetH: number): PNG {
  if (src.width === targetW && src.height === targetH) return src;
  const dst = new PNG({ width: targetW, height: targetH });
  const scaleX = src.width / targetW;
  const scaleY = src.height / targetH;

  for (let y = 0; y < targetH; y++) {
    const sy = Math.min(src.height - 1, Math.max(0, (y + 0.5) * scaleY - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(src.height - 1, y0 + 1);
    const fy = sy - y0;

    for (let x = 0; x < targetW; x++) {
      const sx = Math.min(src.width - 1, Math.max(0, (x + 0.5) * scaleX - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(src.width - 1, x0 + 1);
      const fx = sx - x0;

      const i00 = (y0 * src.width + x0) * 4;
      const i10 = (y0 * src.width + x1) * 4;
      const i01 = (y1 * src.width + x0) * 4;
      const i11 = (y1 * src.width + x1) * 4;
      const out = (y * targetW + x) * 4;

      for (let c = 0; c < 4; c++) {
        const top = src.data[i00 + c]! * (1 - fx) + src.data[i10 + c]! * fx;
        const bot = src.data[i01 + c]! * (1 - fx) + src.data[i11 + c]! * fx;
        dst.data[out + c] = Math.round(top * (1 - fy) + bot * fy);
      }
    }
  }
  return dst;
}

/**
 * Tight-crop transparent PNG while recording exact canonical pixel coordinates
 * (Zero-Recenter invariant: placing the cropped image at (rect.x, rect.y)
 * reconstructs the original full-canvas image with 0px drift).
 */
export function tightCropWithOrigin(png: PNG, padding = 2): TightCropResult {
  const { width, height, data } = png;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  let nonEmpty = 0;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const a = data[(y * width + x) * 4 + 3]!;
      if (a > 0) {
        nonEmpty++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < minX || maxY < minY) {
    throw new Error("empty_layer_png");
  }

  const x0 = Math.max(0, minX - padding);
  const y0 = Math.max(0, minY - padding);
  const x1 = Math.min(width - 1, maxX + padding);
  const y1 = Math.min(height - 1, maxY + padding);
  const cropW = x1 - x0 + 1;
  const cropH = y1 - y0 + 1;

  const out = new PNG({ width: cropW, height: cropH });
  for (let y = 0; y < cropH; y++) {
    const srcStart = ((y0 + y) * width + x0) * 4;
    const dstStart = y * cropW * 4;
    data.copy(out.data, dstStart, srcStart, srcStart + cropW * 4);
  }

  return {
    png: out,
    rect: { x: x0, y: y0, width: cropW, height: cropH },
    nonEmptyPixels: nonEmpty,
    coverage: nonEmpty / (width * height),
  };
}
