import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  rigManifestSchema,
  rigPackageManifestSchema,
  type ParameterBindingSpec,
  type PhysicsChainSpec,
  type PuppetPart,
  type RigManifest,
  type RigPackageManifest,
} from "@blueprint/puppet-2d";
import {
  decodePng,
  encodePng,
  resizePngBilinear,
  stripSolidBackground,
  tightCropWithOrigin,
} from "./image-ops.ts";
import {
  CANONICAL_TAXONOMY,
  DEFAULT_CLOTHING_GROUPS,
  TAXONOMY_BY_ID,
  type TaxonomyPartSpec,
} from "./taxonomy.ts";

export interface ProcessRigInput {
  characterId: string;
  name: string;
  canvasWidth?: number;
  canvasHeight?: number;
  /** Map from canonical part ID (e.g. "head_base") to raw PNG buffer. */
  layers: Map<string, Buffer>;
  outputDir?: string;
}

export interface ProcessRigOutput {
  rig: RigManifest;
  manifest: RigPackageManifest;
  files: Map<string, Buffer>;
}

function computePivot(
  rect: { x: number; y: number; width: number; height: number },
  anchor: TaxonomyPartSpec["pivotAnchor"],
): { x: number; y: number } {
  switch (anchor) {
    case "top_center":
      return { x: rect.x + rect.width * 0.5, y: rect.y + rect.height * 0.08 };
    case "bottom_center":
      return { x: rect.x + rect.width * 0.5, y: rect.y + rect.height * 0.92 };
    case "top_left":
      return { x: rect.x + rect.width * 0.15, y: rect.y + rect.height * 0.15 };
    case "top_right":
      return { x: rect.x + rect.width * 0.85, y: rect.y + rect.height * 0.15 };
    case "center":
    default:
      return { x: rect.x + rect.width * 0.5, y: rect.y + rect.height * 0.5 };
  }
}

function resolveNearestParent(
  preferredParent: string | null,
  availableIds: Set<string>,
): string | null {
  let cursor = preferredParent;
  const guard = new Set<string>();
  while (cursor) {
    if (availableIds.has(cursor)) return cursor;
    if (guard.has(cursor)) return null;
    guard.add(cursor);
    cursor = TAXONOMY_BY_ID.get(cursor)?.parentId ?? null;
  }
  return null;
}

function buildAutoBindings(parts: PuppetPart[]): ParameterBindingSpec[] {
  const bindings: ParameterBindingSpec[] = [];
  for (const part of parts) {
    switch (part.role) {
      case "body_torso":
        bindings.push(
          { partId: part.id, param: "bodySwayX", property: "tx", scale: 14, offset: 0 },
          { partId: part.id, param: "bodySwayX", property: "rot", scale: 0.035, offset: 0 },
          { partId: part.id, param: "bodyBreath", property: "ffd_breath", scale: 1, offset: 0 },
          { partId: part.id, param: "bodyBreath", property: "ty", scale: -4, offset: 0 },
        );
        break;
      case "head_base":
        bindings.push(
          { partId: part.id, param: "headYaw", property: "tx", scale: 10, offset: 0 },
          { partId: part.id, param: "headPitch", property: "ty", scale: -8, offset: 0 },
          { partId: part.id, param: "headRoll", property: "rot", scale: 0.16, offset: 0 },
          { partId: part.id, param: "headYaw", property: "ffd_head_yaw", scale: 1, offset: 0 },
          { partId: part.id, param: "headPitch", property: "ffd_head_pitch", scale: 1, offset: 0 },
        );
        break;
      case "eye_sclera_L":
      case "eyelash_L":
        bindings.push(
          { partId: part.id, param: "eyeOpenL", property: "ffd_eye_open", scale: 1, offset: 0 },
          { partId: part.id, param: "headYaw", property: "tx", scale: 6, offset: 0 },
          { partId: part.id, param: "headPitch", property: "ty", scale: -5, offset: 0 },
        );
        break;
      case "eye_sclera_R":
      case "eyelash_R":
        bindings.push(
          { partId: part.id, param: "eyeOpenR", property: "ffd_eye_open", scale: 1, offset: 0 },
          { partId: part.id, param: "headYaw", property: "tx", scale: 6, offset: 0 },
          { partId: part.id, param: "headPitch", property: "ty", scale: -5, offset: 0 },
        );
        break;
      case "eye_iris_L":
        bindings.push(
          { partId: part.id, param: "eyeGazeX", property: "tx", scale: 8, offset: 0 },
          { partId: part.id, param: "eyeGazeY", property: "ty", scale: -6, offset: 0 },
          { partId: part.id, param: "eyeOpenL", property: "ffd_eye_open", scale: 1, offset: 0 },
        );
        break;
      case "eye_iris_R":
        bindings.push(
          { partId: part.id, param: "eyeGazeX", property: "tx", scale: 8, offset: 0 },
          { partId: part.id, param: "eyeGazeY", property: "ty", scale: -6, offset: 0 },
          { partId: part.id, param: "eyeOpenR", property: "ffd_eye_open", scale: 1, offset: 0 },
        );
        break;
      case "eyebrow_L":
        bindings.push(
          { partId: part.id, param: "browY_L", property: "ty", scale: -10, offset: 0 },
          { partId: part.id, param: "browAngle", property: "rot", scale: 0.14, offset: 0 },
        );
        break;
      case "eyebrow_R":
        bindings.push(
          { partId: part.id, param: "browY_R", property: "ty", scale: -10, offset: 0 },
          { partId: part.id, param: "browAngle", property: "rot", scale: -0.14, offset: 0 },
        );
        break;
      case "mouth_cavity":
      case "mouth_lip_open":
        bindings.push(
          { partId: part.id, param: "mouthOpen", property: "ffd_mouth_open", scale: 1, offset: 0 },
          { partId: part.id, param: "mouthForm", property: "ffd_mouth_form", scale: 1, offset: 0 },
          { partId: part.id, param: "headYaw", property: "tx", scale: 5, offset: 0 },
        );
        break;
      case "mouth_lip_closed":
        bindings.push(
          { partId: part.id, param: "mouthForm", property: "ffd_mouth_form", scale: 0.7, offset: 0 },
          { partId: part.id, param: "headYaw", property: "tx", scale: 5, offset: 0 },
        );
        break;
      case "arm_upper_R":
        bindings.push(
          { partId: part.id, param: "armWaveR", property: "rot", scale: -0.58, offset: 0 },
          { partId: part.id, param: "armWaveR", property: "ty", scale: -12, offset: 0 },
        );
        break;
      case "arm_lower_R":
        bindings.push(
          { partId: part.id, param: "armWaveR", property: "rot", scale: -0.45, offset: 0 },
        );
        break;
      case "arm_upper_L":
        bindings.push(
          { partId: part.id, param: "armWaveL", property: "rot", scale: 0.35, offset: 0 },
        );
        break;
      case "clothes_inner":
      case "clothes_outer":
        bindings.push(
          { partId: part.id, param: "bodyBreath", property: "ffd_breath", scale: 1.05, offset: 0 },
        );
        break;
      default:
        break;
    }
  }
  return bindings;
}

/**
 * Deterministically process raw layer PNGs into a tight-cropped, 0px-aligned,
 * auto-rigged 2D puppet package with SHA-256 integrity manifest.
 */
export async function processLayersToRig(
  input: ProcessRigInput,
): Promise<ProcessRigOutput> {
  const canonicalW = input.canvasWidth ?? 864;
  const canonicalH = input.canvasHeight ?? 1152;
  const availableIds = new Set<string>();
  const croppedParts = new Map<
    string,
    {
      spec: TaxonomyPartSpec;
      pngBuffer: Buffer;
      sha256: string;
      rect: { x: number; y: number; width: number; height: number };
    }
  >();

  // 1. Clean alpha / matte, normalize to canonical canvas, tight-crop with 0px origin
  for (const spec of CANONICAL_TAXONOMY) {
    const raw = input.layers.get(spec.id);
    if (!raw) continue;
    const decoded = decodePng(raw);
    const resized = resizePngBilinear(decoded, canonicalW, canonicalH);
    const matted = stripSolidBackground(resized, { autoDetect: true });
    let cropped;
    try {
      cropped = tightCropWithOrigin(matted, 2);
    } catch {
      // Skip completely empty layers safely
      continue;
    }
    const pngBuffer = encodePng(cropped.png);
    const sha256 = createHash("sha256").update(pngBuffer).digest("hex");
    availableIds.add(spec.id);
    croppedParts.set(spec.id, {
      spec,
      pngBuffer,
      sha256,
      rect: cropped.rect,
    });
  }

  if (availableIds.size === 0) {
    throw new Error("no_non_empty_layers");
  }

  // 2. Assemble PuppetParts, bounds, physics chains, clothing groups, and bindings
  const parts: PuppetPart[] = [];
  const physicsChains: PhysicsChainSpec[] = [];
  const usedClothingGroups = new Set<string>();
  let minX = canonicalW;
  let minY = canonicalH;
  let maxX = 0;
  let maxY = 0;

  for (const { spec, sha256, rect } of croppedParts.values()) {
    minX = Math.min(minX, rect.x);
    minY = Math.min(minY, rect.y);
    maxX = Math.max(maxX, rect.x + rect.width);
    maxY = Math.max(maxY, rect.y + rect.height);

    const parentId = resolveNearestParent(spec.parentId, availableIds);
    const clipMaskId =
      spec.clipMaskId && availableIds.has(spec.clipMaskId)
        ? spec.clipMaskId
        : undefined;

    if (spec.clothingGroup) usedClothingGroups.add(spec.clothingGroup);

    parts.push({
      id: spec.id,
      role: spec.role,
      label: spec.label,
      file: `parts/${spec.id}.png`,
      sha256,
      parentId,
      zIndex: spec.zIndex,
      rect,
      pivot: computePivot(rect, spec.pivotAnchor),
      ...(clipMaskId ? { clipMaskId } : {}),
      ...(spec.clothingGroup ? { clothingGroup: spec.clothingGroup } : {}),
      deformGrid: spec.deformGrid ?? { cols: 8, rows: 8 },
      defaultVisible: spec.defaultVisible ?? true,
    });

    if (spec.physics) {
      physicsChains.push({
        id: `phys_${spec.id}`,
        targetPartId: spec.id,
        ...spec.physics,
      });
    }
  }

  const clothingGroups = DEFAULT_CLOTHING_GROUPS.filter((g) =>
    usedClothingGroups.has(g.id),
  );

  const rig = rigManifestSchema.parse({
    schemaVersion: 1,
    characterId: input.characterId,
    name: input.name,
    canvas: { width: canonicalW, height: canonicalH },
    bounds: {
      x: minX,
      y: minY,
      width: Math.max(1, maxX - minX),
      height: Math.max(1, maxY - minY),
    },
    parts,
    physicsChains,
    bindings: buildAutoBindings(parts),
    expressions: ["neutral", "happy", "relaxed", "sad", "surprised", "angry"],
    motions: ["idle", "wave", "stand", "nod", "think"],
    clothingGroups,
  });

  const rigBuffer = Buffer.from(JSON.stringify(rig, null, 2), "utf8");
  const files = new Map<string, Buffer>();
  const fileHashes: Record<string, string> = {
    "rig.json": createHash("sha256").update(rigBuffer).digest("hex"),
  };
  files.set("rig.json", rigBuffer);

  for (const [id, entry] of croppedParts.entries()) {
    const rel = `parts/${id}.png`;
    files.set(rel, entry.pngBuffer);
    fileHashes[rel] = entry.sha256;
  }

  const manifest = rigPackageManifestSchema.parse({
    schemaVersion: 1,
    characterId: input.characterId,
    name: input.name,
    rigFile: "rig.json",
    files: fileHashes,
  });
  const manifestBuffer = Buffer.from(JSON.stringify(manifest, null, 2), "utf8");
  files.set("manifest.json", manifestBuffer);

  if (input.outputDir) {
    await mkdir(path.join(input.outputDir, "parts"), { recursive: true });
    for (const [rel, buf] of files.entries()) {
      await writeFile(path.join(input.outputDir, rel), buf);
    }
  }

  return { rig, manifest, files };
}
