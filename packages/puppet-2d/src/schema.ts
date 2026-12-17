import { z } from "zod";

export const PART_ROLES = [
  "hair_back",
  "body_torso",
  "neck_inner",
  "arm_upper_L",
  "arm_lower_L",
  "arm_upper_R",
  "arm_lower_R",
  "clothes_inner",
  "clothes_outer",
  "clothes_sleeve_L",
  "clothes_sleeve_R",
  "clothes_skirt",
  "clothes_ribbon",
  "head_base",
  "eye_sclera_L",
  "eye_sclera_R",
  "eye_iris_L",
  "eye_iris_R",
  "eye_highlight_L",
  "eye_highlight_R",
  "eyelash_L",
  "eyelash_R",
  "eyelid_closed_L",
  "eyelid_closed_R",
  "eyebrow_L",
  "eyebrow_R",
  "mouth_cavity",
  "mouth_tongue",
  "mouth_teeth",
  "mouth_lip_open",
  "mouth_lip_closed",
  "hair_side_L",
  "hair_side_R",
  "hair_bangs_center",
  "hair_bangs_L",
  "hair_bangs_R",
  "blush",
  "accessory",
] as const;

export type PartRole = (typeof PART_ROLES)[number];

export const PARAMETER_KEYS = [
  "headYaw",
  "headPitch",
  "headRoll",
  "bodySwayX",
  "bodyBreath",
  "eyeOpenL",
  "eyeOpenR",
  "eyeSmileL",
  "eyeSmileR",
  "eyeGazeX",
  "eyeGazeY",
  "browY_L",
  "browY_R",
  "browAngle",
  "mouthOpen",
  "mouthForm",
  "vowelA",
  "vowelI",
  "vowelU",
  "vowelE",
  "vowelO",
  "blush",
  "armWaveL",
  "armWaveR",
  "nodOffset",
  "thinkPose",
] as const;

export type ParameterKey = (typeof PARAMETER_KEYS)[number];
export type ParameterMap = Record<ParameterKey, number>;

export const EXPRESSION_IDS = [
  "neutral",
  "happy",
  "relaxed",
  "sad",
  "surprised",
  "angry",
] as const;
export type ExpressionId = (typeof EXPRESSION_IDS)[number];

export const MOTION_IDS = [
  "idle",
  "wave",
  "stand",
  "nod",
  "think",
] as const;
export type MotionId = (typeof MOTION_IDS)[number];

const safeId = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[a-zA-Z0-9._-]+$/, "Invalid identifier");

const safeRelativePath = z
  .string()
  .min(1)
  .max(240)
  .refine(
    (p) =>
      !p.startsWith("/") &&
      !p.startsWith("\\") &&
      !p.includes("..") &&
      !/^[a-zA-Z]:/.test(p) &&
      /^[a-zA-Z0-9._/-]+$/.test(p),
    "Path must be a clean relative path",
  );

export const rectSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().positive(),
  height: z.number().finite().positive(),
});

export const pointSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
});

export const puppetPartSchema = z.object({
  id: safeId,
  role: z.enum(PART_ROLES),
  label: z.string().min(1).max(120).optional(),
  file: safeRelativePath,
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  parentId: safeId.nullable().default(null),
  zIndex: z.number().finite(),
  rect: rectSchema,
  pivot: pointSchema,
  clipMaskId: safeId.optional(),
  clothingGroup: safeId.optional(),
  deformGrid: z
    .object({
      cols: z.number().int().min(1).max(24).default(8),
      rows: z.number().int().min(1).max(24).default(8),
    })
    .default({ cols: 8, rows: 8 }),
  defaultVisible: z.boolean().default(true),
});

export type PuppetPart = z.infer<typeof puppetPartSchema>;

export const physicsChainSchema = z.object({
  id: safeId,
  targetPartId: safeId,
  deformMode: z.enum(["rotate", "bend_bottom", "bend_sides"]).default("bend_bottom"),
  segments: z.number().int().min(2).max(4).default(3),
  length: z.number().finite().positive().default(60),
  mass: z.number().finite().positive().default(1),
  stiffness: z.number().finite().positive().default(24),
  damping: z.number().finite().positive().default(4.2),
  gravity: z.number().finite().default(18),
  windAmplitude: z.number().finite().min(0).max(2).default(0.18),
  inputCoupling: z
    .array(
      z.object({
        param: z.enum(PARAMETER_KEYS),
        weight: z.number().finite(),
      }),
    )
    .default([{ param: "headYaw", weight: 1 }]),
  maxAngleRad: z.number().finite().positive().max(1.2).default(0.45),
});

export type PhysicsChainSpec = z.infer<typeof physicsChainSchema>;

export const parameterBindingSchema = z.object({
  partId: safeId,
  param: z.enum(PARAMETER_KEYS),
  property: z.enum([
    "tx",
    "ty",
    "rot",
    "sx",
    "sy",
    "alpha",
    "ffd_head_yaw",
    "ffd_head_pitch",
    "ffd_breath",
    "ffd_mouth_open",
    "ffd_mouth_form",
    "ffd_eye_open",
  ]),
  scale: z.number().finite().default(1),
  offset: z.number().finite().default(0),
  min: z.number().finite().optional(),
  max: z.number().finite().optional(),
});

export type ParameterBindingSpec = z.infer<typeof parameterBindingSchema>;

export const clothingGroupSchema = z.object({
  id: safeId,
  label: z.string().min(1).max(120),
  defaultVisible: z.boolean().default(true),
});

export type ClothingGroupSpec = z.infer<typeof clothingGroupSchema>;

export const rigManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    characterId: safeId,
    name: z.string().min(1).max(120),
    canvas: z.object({
      width: z.number().int().positive().max(8192),
      height: z.number().int().positive().max(8192),
    }),
    bounds: rectSchema,
    parts: z.array(puppetPartSchema).min(1).max(128),
    physicsChains: z.array(physicsChainSchema).max(64).default([]),
    bindings: z.array(parameterBindingSchema).max(512).default([]),
    expressions: z
      .array(z.enum(EXPRESSION_IDS))
      .default(["neutral", "happy", "relaxed", "sad", "surprised", "angry"]),
    motions: z
      .array(z.enum(MOTION_IDS))
      .default(["idle", "wave", "stand", "nod", "think"]),
    clothingGroups: z.array(clothingGroupSchema).max(32).default([]),
  })
  .superRefine((manifest, ctx) => {
    const byId = new Map<string, PuppetPart>();
    for (const part of manifest.parts) {
      if (byId.has(part.id)) {
        ctx.addIssue({
          code: "custom",
          message: `Duplicate part id: ${part.id}`,
        });
      }
      byId.set(part.id, part);
    }

    for (const part of manifest.parts) {
      if (part.parentId && !byId.has(part.parentId)) {
        ctx.addIssue({
          code: "custom",
          message: `Part ${part.id} references missing parentId ${part.parentId}`,
        });
      }
      if (part.clipMaskId && !byId.has(part.clipMaskId)) {
        ctx.addIssue({
          code: "custom",
          message: `Part ${part.id} references missing clipMaskId ${part.clipMaskId}`,
        });
      }
      // Acyclic parent hierarchy check
      const seen = new Set<string>([part.id]);
      let cursor = part.parentId;
      while (cursor) {
        if (seen.has(cursor)) {
          ctx.addIssue({
            code: "custom",
            message: `Cyclic parent hierarchy detected involving ${part.id}`,
          });
          break;
        }
        seen.add(cursor);
        cursor = byId.get(cursor)?.parentId ?? null;
      }
    }

    for (const chain of manifest.physicsChains) {
      if (!byId.has(chain.targetPartId)) {
        ctx.addIssue({
          code: "custom",
          message: `Physics chain ${chain.id} targets missing part ${chain.targetPartId}`,
        });
      }
    }

    for (const binding of manifest.bindings) {
      if (!byId.has(binding.partId)) {
        ctx.addIssue({
          code: "custom",
          message: `Binding references missing part ${binding.partId}`,
        });
      }
    }
  });

export type RigManifest = z.infer<typeof rigManifestSchema>;

export const rigPackageManifestSchema = z.object({
  schemaVersion: z.literal(1),
  characterId: safeId,
  name: z.string().min(1).max(120),
  rigFile: safeRelativePath.default("rig.json"),
  files: z.record(safeRelativePath, z.string().regex(/^[a-f0-9]{64}$/)),
});

export type RigPackageManifest = z.infer<typeof rigPackageManifestSchema>;

export function createDefaultParameters(): ParameterMap {
  return {
    headYaw: 0,
    headPitch: 0,
    headRoll: 0,
    bodySwayX: 0,
    bodyBreath: 0,
    eyeOpenL: 1,
    eyeOpenR: 1,
    eyeSmileL: 0,
    eyeSmileR: 0,
    eyeGazeX: 0,
    eyeGazeY: 0,
    browY_L: 0,
    browY_R: 0,
    browAngle: 0,
    mouthOpen: 0,
    mouthForm: 0,
    vowelA: 0,
    vowelI: 0,
    vowelU: 0,
    vowelE: 0,
    vowelO: 0,
    blush: 0,
    armWaveL: 0,
    armWaveR: 0,
    nodOffset: 0,
    thinkPose: 0,
  };
}
