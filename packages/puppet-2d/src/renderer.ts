import {
  applyBreathDeform,
  applyEyeSquash,
  applyHeadTurnPerspective,
  applyMouthWarp,
  applyPendulumBend,
  buildSubdividedGrid,
  createRestCage,
  deformGridVertices,
  resetRestCage,
  type Cage4x4,
  type SubdividedGrid,
} from "./ffd.ts";
import type { PhysicsOutput } from "./physics.ts";
import type { ParameterMap, PuppetPart, RigManifest } from "./schema.ts";

type Mat2D = [number, number, number, number, number, number]; // [a, b, c, d, tx, ty]

interface PartRuntime {
  part: PuppetPart;
  texture: WebGLTexture;
  grid: SubdividedGrid;
  vao: WebGLVertexArrayObject;
  posBuffer: WebGLBuffer;
  uvBuffer: WebGLBuffer;
  idxBuffer: WebGLBuffer;
  vertices: Float32Array;
  cage: Cage4x4;
}

const VERT_SRC = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aPos;
layout(location = 1) in vec2 aUv;
uniform vec2 uViewport;
uniform vec3 uCamera; // x: offsetX, y: offsetY, z: scale
uniform vec4 uMatAB;  // a, b, c, d
uniform vec2 uMatT;   // tx, ty
out vec2 vUv;
void main() {
  vec2 world = vec2(
    uMatAB.x * aPos.x + uMatAB.z * aPos.y + uMatT.x,
    uMatAB.y * aPos.x + uMatAB.w * aPos.y + uMatT.y
  );
  vec2 screen = world * uCamera.z + uCamera.xy;
  vec2 ndc = vec2(
    (screen.x / uViewport.x) * 2.0 - 1.0,
    1.0 - (screen.y / uViewport.y) * 2.0
  );
  gl_Position = vec4(ndc, 0.0, 1.0);
  vUv = aUv;
}`;

const FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTex;
uniform float uAlpha;
uniform int uMaskOnly;
out vec4 outColor;
void main() {
  vec4 tex = texture(uTex, vUv);
  if (uMaskOnly == 1) {
    if (tex.a < 0.05) discard;
    outColor = vec4(1.0);
    return;
  }
  outColor = tex * uAlpha;
}`;

function identityMat(): Mat2D {
  return [1, 0, 0, 1, 0, 0];
}

function mulMat(p: Mat2D, c: Mat2D): Mat2D {
  return [
    p[0] * c[0] + p[2] * c[1],
    p[1] * c[0] + p[3] * c[1],
    p[0] * c[2] + p[2] * c[3],
    p[1] * c[2] + p[3] * c[3],
    p[0] * c[4] + p[2] * c[5] + p[4],
    p[1] * c[4] + p[3] * c[5] + p[5],
  ];
}

function localTransformMat(
  pivotX: number,
  pivotY: number,
  tx: number,
  ty: number,
  rot: number,
  sx: number,
  sy: number,
): Mat2D {
  const cos = Math.cos(rot);
  const sin = Math.sin(rot);
  const a = cos * sx;
  const b = sin * sx;
  const c = -sin * sy;
  const d = cos * sy;
  // T(pivot + t) * R * S * T(-pivot)
  const ox = pivotX + tx - (a * pivotX + c * pivotY);
  const oy = pivotY + ty - (b * pivotX + d * pivotY);
  return [a, b, c, d, ox, oy];
}

export interface CameraView {
  offsetX: number;
  offsetY: number;
  scale: number;
}

export function computeAutoFitCamera(
  bounds: { x: number; y: number; width: number; height: number },
  viewportWidth: number,
  viewportHeight: number,
  reservedBottom = 160,
  zoomFactor = 1,
  framing: "full" | "portrait" = "full",
): CameraView {
  if (framing === "portrait") {
    const visibleHeight = bounds.height * 0.72;
    const topPad = Math.max(24, Math.min(56, viewportHeight * 0.055));
    const usableHeight = Math.max(
      120,
      viewportHeight - topPad - Math.max(0, reservedBottom * 0.15),
    );
    const usableWidth = Math.max(120, viewportWidth - 24);
    const baseScale = Math.min(
      usableWidth / Math.max(1, bounds.width),
      usableHeight / Math.max(1, visibleHeight),
    );
    const scale = baseScale * Math.max(0.5, Math.min(2.5, zoomFactor));
    const cx = bounds.x + bounds.width * 0.5;
    return {
      scale,
      offsetX: viewportWidth * 0.5 - cx * scale,
      offsetY: topPad - bounds.y * scale,
    };
  }
  const usableHeight = Math.max(120, viewportHeight - reservedBottom - 24);
  const usableWidth = Math.max(120, viewportWidth - 24);
  const baseScale = Math.min(
    usableWidth / Math.max(1, bounds.width),
    usableHeight / Math.max(1, bounds.height),
  );
  const scale = baseScale * Math.max(0.5, Math.min(2.5, zoomFactor));
  const cx = bounds.x + bounds.width * 0.5;
  const cy = bounds.y + bounds.height * 0.5;
  const targetScreenX = viewportWidth * 0.5;
  const targetScreenY = Math.max(24, (viewportHeight - reservedBottom) * 0.52);
  return {
    scale,
    offsetX: targetScreenX - cx * scale,
    offsetY: targetScreenY - cy * scale,
  };
}

/**
 * Zero-SDK WebGL2 2D Puppet Renderer with hierarchical transforms,
 * 4x4 Cubic Bezier FFD, premultiplied alpha, and hardware stencil clipping.
 */
export class PuppetWebGL2Renderer {
  readonly canvas: HTMLCanvasElement;
  private readonly gl: WebGL2RenderingContext;
  private readonly program: WebGLProgram;
  private readonly uViewport: WebGLUniformLocation;
  private readonly uCamera: WebGLUniformLocation;
  private readonly uMatAB: WebGLUniformLocation;
  private readonly uMatT: WebGLUniformLocation;
  private readonly uTex: WebGLUniformLocation;
  private readonly uAlpha: WebGLUniformLocation;
  private readonly uMaskOnly: WebGLUniformLocation;

  private readonly manifest: RigManifest;
  private readonly runtimes = new Map<string, PartRuntime>();
  private readonly topoOrder: PuppetPart[];
  private readonly drawOrder: PuppetPart[];
  private readonly clothingVisibility = new Map<string, boolean>();
  private zoomFactor = 1;
  private reservedBottom = 160;
  private framing: "full" | "portrait" = "full";
  private disposed = false;

  constructor(
    canvas: HTMLCanvasElement,
    manifest: RigManifest,
    textures: Map<string, TexImageSource>,
    reservedBottom = 160,
    framing: "full" | "portrait" = "full",
  ) {
    this.canvas = canvas;
    const gl = canvas.getContext("webgl2", {
      alpha: true,
      antialias: true,
      premultipliedAlpha: true,
      stencil: true,
      preserveDrawingBuffer: true,
    });
    if (!gl) throw new Error("webgl2_unavailable");
    this.gl = gl;
    this.manifest = manifest;
    this.reservedBottom = reservedBottom;
    this.framing = framing;

    for (const group of manifest.clothingGroups) {
      this.clothingVisibility.set(group.id, group.defaultVisible);
    }

    this.program = createProgram(gl, VERT_SRC, FRAG_SRC);
    this.uViewport = gl.getUniformLocation(this.program, "uViewport")!;
    this.uCamera = gl.getUniformLocation(this.program, "uCamera")!;
    this.uMatAB = gl.getUniformLocation(this.program, "uMatAB")!;
    this.uMatT = gl.getUniformLocation(this.program, "uMatT")!;
    this.uTex = gl.getUniformLocation(this.program, "uTex")!;
    this.uAlpha = gl.getUniformLocation(this.program, "uAlpha")!;
    this.uMaskOnly = gl.getUniformLocation(this.program, "uMaskOnly")!;

    this.topoOrder = sortTopological(manifest.parts);
    this.drawOrder = [...manifest.parts].sort((a, b) => a.zIndex - b.zIndex);

    for (const part of manifest.parts) {
      const image = textures.get(part.id);
      if (!image) throw new Error(`Missing texture for part ${part.id}`);
      this.runtimes.set(part.id, this.createPartRuntime(part, image));
    }
  }

  setClothingVisible(groupId: string, visible: boolean): void {
    this.clothingVisibility.set(groupId, visible);
  }

  getClothingVisibility(): Record<string, boolean> {
    return Object.fromEntries(this.clothingVisibility.entries());
  }

  zoomView(factor: number): void {
    this.zoomFactor = Math.max(0.65, Math.min(2.2, this.zoomFactor * factor));
  }

  resetView(): void {
    this.zoomFactor = 1;
  }

  resize(cssWidth: number, cssHeight: number, dpr = Math.min(window.devicePixelRatio || 1, 2)): void {
    if (this.disposed) return;
    const w = Math.max(1, Math.round(cssWidth * dpr));
    const h = Math.max(1, Math.round(cssHeight * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.gl.viewport(0, 0, w, h);
  }

  render(
    params: ParameterMap,
    physics: Map<string, PhysicsOutput>,
    dpr = Math.min(typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1, 2),
  ): void {
    if (this.disposed) return;
    const gl = this.gl;
    const viewW = this.canvas.width / dpr;
    const viewH = this.canvas.height / dpr;
    const camera = computeAutoFitCamera(
      this.manifest.bounds,
      viewW,
      viewH,
      this.reservedBottom,
      this.zoomFactor,
      this.framing,
    );

    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clearStencil(0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(this.program);
    gl.uniform2f(this.uViewport, viewW, viewH);
    gl.uniform3f(this.uCamera, camera.offsetX, camera.offsetY, camera.scale);
    gl.uniform1i(this.uTex, 0);

    // 1. Evaluate per-part parameter bindings + physics
    const worldMats = new Map<string, Mat2D>();
    const alphas = new Map<string, number>();

    for (const part of this.topoOrder) {
      let tx = 0;
      let ty = 0;
      let rot = 0;
      let sx = 1;
      let sy = 1;
      let alpha = part.defaultVisible ? 1 : 0;

      if (part.clothingGroup && this.clothingVisibility.has(part.clothingGroup)) {
        alpha = this.clothingVisibility.get(part.clothingGroup) ? 1 : 0;
      }

      // Role-aware baseline animation so rigs work smoothly even with minimal bindings
      if (part.role === "eyelid_closed_L") {
        alpha = params.eyeOpenL < 0.25 ? 1 - params.eyeOpenL / 0.25 : 0;
        tx += params.headYaw * 6;
        ty += params.headPitch * -5;
      } else if (part.role === "eyelid_closed_R") {
        alpha = params.eyeOpenR < 0.25 ? 1 - params.eyeOpenR / 0.25 : 0;
        tx += params.headYaw * 6;
        ty += params.headPitch * -5;
      } else if (part.role === "mouth_lip_closed") {
        alpha = params.mouthOpen < 0.12 ? 1 - params.mouthOpen / 0.12 : 0;
      } else if (
        part.role === "mouth_cavity" ||
        part.role === "mouth_lip_open" ||
        part.role === "mouth_tongue" ||
        part.role === "mouth_teeth"
      ) {
        alpha = params.mouthOpen >= 0.05 ? Math.min(1, (params.mouthOpen - 0.04) * 5.0) : 0;
      } else if (part.role === "blush") {
        alpha = params.blush;
      }

      const rt = this.runtimes.get(part.id)!;
      resetRestCage(rt.cage);

      let ffdYaw = 0;
      let ffdPitch = 0;
      let ffdBreath = 0;
      let ffdMouthOpen = 0;
      let ffdMouthForm = 0;
      let ffdEyeOpen: number | null = null;

      for (const b of this.manifest.bindings) {
        if (b.partId !== part.id) continue;
        let val = (params[b.param] ?? 0) * b.scale + b.offset;
        if (b.min !== undefined) val = Math.max(b.min, val);
        if (b.max !== undefined) val = Math.min(b.max, val);
        switch (b.property) {
          case "tx":
            tx += val;
            break;
          case "ty":
            ty += val;
            break;
          case "rot":
            rot += val;
            break;
          case "sx":
            sx *= val;
            break;
          case "sy":
            sy *= val;
            break;
          case "alpha":
            alpha *= Math.max(0, Math.min(1, val));
            break;
          case "ffd_head_yaw":
            ffdYaw += val;
            break;
          case "ffd_head_pitch":
            ffdPitch += val;
            break;
          case "ffd_breath":
            ffdBreath += val;
            break;
          case "ffd_mouth_open":
            ffdMouthOpen += val;
            break;
          case "ffd_mouth_form":
            ffdMouthForm += val;
            break;
          case "ffd_eye_open":
            ffdEyeOpen = val;
            break;
        }
      }

      // Apply FFD deformations on the 4x4 Bezier cage
      if (ffdYaw !== 0 || ffdPitch !== 0) {
        applyHeadTurnPerspective(rt.cage, ffdYaw, ffdPitch);
      }
      if (ffdBreath !== 0) {
        applyBreathDeform(rt.cage, ffdBreath);
      }
      if (ffdMouthOpen !== 0 || ffdMouthForm !== 0) {
        applyMouthWarp(rt.cage, ffdMouthOpen, ffdMouthForm);
      }
      if (ffdEyeOpen !== null) {
        const smile = part.role.endsWith("_R") ? params.eyeSmileR : params.eyeSmileL;
        applyEyeSquash(rt.cage, ffdEyeOpen, smile);
      }

      const phys = physics.get(part.id);
      if (phys) {
        const chainSpec = this.manifest.physicsChains.find((c) => c.targetPartId === part.id);
        applyPendulumBend(
          rt.cage,
          phys.angleRad,
          phys.tipX,
          phys.tipY,
          chainSpec?.deformMode ?? "bend_bottom",
        );
      }

      deformGridVertices(
        rt.cage,
        part.rect,
        part.deformGrid.cols,
        part.deformGrid.rows,
        rt.vertices,
      );
      gl.bindBuffer(gl.ARRAY_BUFFER, rt.posBuffer);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, rt.vertices);

      const local = localTransformMat(
        part.pivot.x,
        part.pivot.y,
        tx,
        ty,
        rot,
        sx,
        sy,
      );
      const parentMat = part.parentId ? (worldMats.get(part.parentId) ?? identityMat()) : identityMat();
      worldMats.set(part.id, mulMat(parentMat, local));
      alphas.set(part.id, alpha);
    }

    // 2. Draw sorted by zIndex with optional hardware stencil clipping
    for (const part of this.drawOrder) {
      const alpha = alphas.get(part.id) ?? 0;
      if (alpha <= 0.004) continue;
      const rt = this.runtimes.get(part.id)!;
      const mat = worldMats.get(part.id)!;

      if (part.clipMaskId && this.runtimes.has(part.clipMaskId)) {
        const maskRt = this.runtimes.get(part.clipMaskId)!;
        const maskMat = worldMats.get(part.clipMaskId)!;
        gl.enable(gl.STENCIL_TEST);
        gl.clearStencil(0);
        gl.clear(gl.STENCIL_BUFFER_BIT);
        gl.colorMask(false, false, false, false);
        gl.stencilFunc(gl.ALWAYS, 1, 0xff);
        gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
        this.drawRuntime(maskRt, maskMat, 1, 1);

        gl.colorMask(true, true, true, true);
        gl.stencilFunc(gl.EQUAL, 1, 0xff);
        gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
        this.drawRuntime(rt, mat, alpha, 0);
        gl.disable(gl.STENCIL_TEST);
      } else {
        this.drawRuntime(rt, mat, alpha, 0);
      }
    }
  }

  private drawRuntime(rt: PartRuntime, mat: Mat2D, alpha: number, maskOnly: number): void {
    const gl = this.gl;
    gl.uniform4f(this.uMatAB, mat[0], mat[1], mat[2], mat[3]);
    gl.uniform2f(this.uMatT, mat[4], mat[5]);
    gl.uniform1f(this.uAlpha, alpha);
    gl.uniform1i(this.uMaskOnly, maskOnly);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, rt.texture);
    gl.bindVertexArray(rt.vao);
    gl.drawElements(gl.TRIANGLES, rt.grid.indices.length, gl.UNSIGNED_SHORT, 0);
  }

  private createPartRuntime(part: PuppetPart, image: TexImageSource): PartRuntime {
    const gl = this.gl;
    const texture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);

    const grid = buildSubdividedGrid(part.deformGrid.cols, part.deformGrid.rows);
    const cage = createRestCage();
    const vertices = deformGridVertices(
      cage,
      part.rect,
      part.deformGrid.cols,
      part.deformGrid.rows,
    );

    const vao = gl.createVertexArray()!;
    gl.bindVertexArray(vao);

    const posBuffer = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const uvBuffer = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, uvBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, grid.uvs, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 0, 0);

    const idxBuffer = gl.createBuffer()!;
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, grid.indices, gl.STATIC_DRAW);

    gl.bindVertexArray(null);
    return { part, texture, grid, vao, posBuffer, uvBuffer, idxBuffer, vertices, cage };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const gl = this.gl;
    for (const rt of this.runtimes.values()) {
      gl.deleteTexture(rt.texture);
      gl.deleteBuffer(rt.posBuffer);
      gl.deleteBuffer(rt.uvBuffer);
      gl.deleteBuffer(rt.idxBuffer);
      gl.deleteVertexArray(rt.vao);
    }
    this.runtimes.clear();
    gl.deleteProgram(this.program);
  }
}

function sortTopological(parts: PuppetPart[]): PuppetPart[] {
  const byId = new Map(parts.map((p) => [p.id, p]));
  const visited = new Set<string>();
  const ordered: PuppetPart[] = [];
  const visit = (part: PuppetPart) => {
    if (visited.has(part.id)) return;
    visited.add(part.id);
    if (part.parentId) {
      const parent = byId.get(part.parentId);
      if (parent) visit(parent);
    }
    ordered.push(part);
  };
  for (const part of parts) visit(part);
  return ordered;
}

function createProgram(
  gl: WebGL2RenderingContext,
  vertSrc: string,
  fragSrc: string,
): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);
  const program = gl.createProgram()!;
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw new Error(`WebGL2 program link failed: ${log}`);
  }
  return program;
}

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  src: string,
): WebGLShader {
  const shader = gl.createShader(type)!;
  gl.shaderSource(shader, src);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`WebGL2 shader compile failed: ${log}`);
  }
  return shader;
}
