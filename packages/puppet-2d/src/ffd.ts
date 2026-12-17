/**
 * Clean-room 4x4 Cubic Bezier Free-Form Deformation (FFD) for 2D puppet meshes.
 * Control points are indexed row-major [row * 4 + col] in normalized [0..1]x[0..1]
 * local part coordinates (u = left->right, v = top->bottom).
 */

export type Cage4x4 = Float32Array; // length 32: 16 (x, y) pairs

export interface SubdividedGrid {
  cols: number;
  rows: number;
  uvs: Float32Array;
  indices: Uint16Array;
}

const BINOMIAL_3 = [1, 3, 3, 1] as const;

export function bernstein3(i: number, t: number): number {
  const omt = 1 - t;
  switch (i) {
    case 0:
      return omt * omt * omt;
    case 1:
      return BINOMIAL_3[1] * t * omt * omt;
    case 2:
      return BINOMIAL_3[2] * t * t * omt;
    case 3:
      return t * t * t;
    default:
      return 0;
  }
}

export function createRestCage(): Cage4x4 {
  const cage = new Float32Array(32);
  for (let row = 0; row < 4; row++) {
    const v = row / 3;
    for (let col = 0; col < 4; col++) {
      const u = col / 3;
      const idx = (row * 4 + col) * 2;
      cage[idx] = u;
      cage[idx + 1] = v;
    }
  }
  return cage;
}

export function resetRestCage(cage: Cage4x4): void {
  for (let row = 0; row < 4; row++) {
    const v = row / 3;
    for (let col = 0; col < 4; col++) {
      const u = col / 3;
      const idx = (row * 4 + col) * 2;
      cage[idx] = u;
      cage[idx + 1] = v;
    }
  }
}

export function evaluateBezierPatch(
  cage: Cage4x4,
  u: number,
  v: number,
): [number, number] {
  const bu0 = bernstein3(0, u);
  const bu1 = bernstein3(1, u);
  const bu2 = bernstein3(2, u);
  const bu3 = bernstein3(3, u);

  const bv0 = bernstein3(0, v);
  const bv1 = bernstein3(1, v);
  const bv2 = bernstein3(2, v);
  const bv3 = bernstein3(3, v);

  const bu = [bu0, bu1, bu2, bu3];
  const bv = [bv0, bv1, bv2, bv3];

  let x = 0;
  let y = 0;
  for (let row = 0; row < 4; row++) {
    const wv = bv[row]!;
    for (let col = 0; col < 4; col++) {
      const w = wv * bu[col]!;
      const idx = (row * 4 + col) * 2;
      x += cage[idx]! * w;
      y += cage[idx + 1]! * w;
    }
  }
  return [x, y];
}

export function buildSubdividedGrid(cols: number, rows: number): SubdividedGrid {
  const vertexCount = (cols + 1) * (rows + 1);
  const uvs = new Float32Array(vertexCount * 2);
  let ptr = 0;
  for (let r = 0; r <= rows; r++) {
    const v = r / rows;
    for (let c = 0; c <= cols; c++) {
      const u = c / cols;
      uvs[ptr++] = u;
      uvs[ptr++] = v;
    }
  }

  const indices = new Uint16Array(cols * rows * 6);
  let iptr = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i0 = r * (cols + 1) + c;
      const i1 = i0 + 1;
      const i2 = i0 + (cols + 1);
      const i3 = i2 + 1;
      indices[iptr++] = i0;
      indices[iptr++] = i1;
      indices[iptr++] = i2;
      indices[iptr++] = i1;
      indices[iptr++] = i3;
      indices[iptr++] = i2;
    }
  }
  return { cols, rows, uvs, indices };
}

export function deformGridVertices(
  cage: Cage4x4,
  rect: { x: number; y: number; width: number; height: number },
  cols: number,
  rows: number,
  out?: Float32Array,
): Float32Array {
  const vertexCount = (cols + 1) * (rows + 1);
  const vertices = out && out.length === vertexCount * 2 ? out : new Float32Array(vertexCount * 2);
  let ptr = 0;
  for (let r = 0; r <= rows; r++) {
    const v = r / rows;
    for (let c = 0; c <= cols; c++) {
      const u = c / cols;
      const [px, py] = evaluateBezierPatch(cage, u, v);
      vertices[ptr++] = rect.x + px * rect.width;
      vertices[ptr++] = rect.y + py * rect.height;
    }
  }
  return vertices;
}

/** Apply subtle 2.5D head perspective foreshortening across the 4x4 Bezier cage. */
export function applyHeadTurnPerspective(
  cage: Cage4x4,
  yaw: number,
  pitch: number,
): void {
  for (let row = 0; row < 4; row++) {
    const v = row / 3 - 0.5;
    for (let col = 0; col < 4; col++) {
      const u = col / 3 - 0.5;
      const idx = (row * 4 + col) * 2;
      // Spherical bulge in the middle, foreshortening on the far side
      const centerWeight = 1 - Math.abs(u) * 1.1;
      cage[idx]! += yaw * 0.055 * (0.65 + centerWeight * 0.45);
      cage[idx + 1]! += pitch * 0.045 * (0.7 + (1 - Math.abs(v)) * 0.3) + yaw * u * 0.025;
    }
  }
}

/** Gentle chest/shoulder breathing expansion. */
export function applyBreathDeform(cage: Cage4x4, breath: number): void {
  for (let row = 0; row < 4; row++) {
    const v = row / 3;
    const upperWeight = 1 - v;
    for (let col = 0; col < 4; col++) {
      const u = col / 3 - 0.5;
      const idx = (row * 4 + col) * 2;
      cage[idx]! += u * breath * 0.018 * upperWeight;
      cage[idx + 1]! -= breath * 0.014 * upperWeight;
    }
  }
}

/** Smooth root-pinned pendulum bend for hair strands, ribbons, sleeves, and skirts. */
export function applyPendulumBend(
  cage: Cage4x4,
  angleRad: number,
  tipOffsetX: number,
  tipOffsetY: number,
  mode: "rotate" | "bend_bottom" | "bend_sides" = "bend_bottom",
): void {
  for (let row = 0; row < 4; row++) {
    const v = row / 3;
    // Row 0 stays anchored at the root; deeper rows bend quadratically
    const bendWeight = mode === "rotate" ? v : v * v;
    for (let col = 0; col < 4; col++) {
      const u = col / 3 - 0.5;
      const idx = (row * 4 + col) * 2;
      const edgeBoost = mode === "bend_sides" ? 0.5 + Math.abs(u) * 1.4 : 1;
      cage[idx]! += (Math.sin(angleRad) * 0.28 + tipOffsetX * 0.12) * bendWeight * edgeBoost;
      cage[idx + 1]! += ((1 - Math.cos(angleRad)) * -0.14 + tipOffsetY * 0.08) * bendWeight;
    }
  }
}

/** Organic mouth warp driven by openness (0..1) and form (-1..1, sad..happy). */
export function applyMouthWarp(
  cage: Cage4x4,
  open: number,
  form: number,
): void {
  for (let row = 0; row < 4; row++) {
    const v = row / 3 - 0.5;
    for (let col = 0; col < 4; col++) {
      const u = col / 3 - 0.5;
      const idx = (row * 4 + col) * 2;
      // Vertical opening scales around vertical center
      const vScale = 0.35 + Math.max(0, open) * 0.95;
      cage[idx + 1] = 0.5 + v * vScale - Math.abs(u) * form * 0.16;
      // Slight horizontal pinch when forming 'O'/'U', widen on smile
      const hScale = 1 + form * 0.14 - Math.max(0, open) * 0.08;
      cage[idx] = 0.5 + u * hScale;
    }
  }
}

/** Eyelid vertical squash for blinking and happy eye-smile. */
export function applyEyeSquash(
  cage: Cage4x4,
  openness: number,
  smile: number,
): void {
  const clamped = Math.max(0.04, Math.min(1.15, openness));
  for (let row = 0; row < 4; row++) {
    const v = row / 3;
    for (let col = 0; col < 4; col++) {
      const u = col / 3 - 0.5;
      const idx = (row * 4 + col) * 2;
      // Top lid closes downward toward v=0.62
      const restY = v;
      const closedY = 0.62 - Math.abs(u) * 0.06;
      let nextY = closedY + (restY - closedY) * clamped;
      // Happy smile lifts lower lid upward slightly
      if (v > 0.5 && smile > 0) {
        nextY -= smile * (v - 0.5) * 0.25 * (1 - Math.abs(u));
      }
      cage[idx + 1] = nextY;
    }
  }
}
