/**
 * Zero-Recenter prompt templates for Gemini Nano Banana 3 layer decomposition.
 * Every prompt enforces strict full-canvas coordinate preservation (0px drift)
 * and inward occlusion extension so animated joints never reveal gaps.
 */

export const ZERO_RECENTER_RULES = [
  "Keep the EXACT same canvas dimensions, framing, scale, and pixel coordinates as the reference image.",
  "DO NOT re-center, crop, zoom, shift, or rescale the isolated part.",
  "All pixels outside the requested part MUST be 100% transparent (alpha = 0).",
  "Preserve the exact line art thickness, cel-shading palette, and lighting of the reference.",
].join(" ");

export function masterPortraitPrompt(styleBrief: string): string {
  return [
    "Generate a clean, symmetrical, front-facing 3/4-to-full-body standing character portrait for 2D Live2D-style rigging.",
    styleBrief,
    "Pose: relaxed front-facing standing pose, arms slightly away from the torso so sleeves and waist are clearly separated, neutral gentle expression, eyes wide open looking straight ahead.",
    "Lighting: crisp studio cel-shading with clean linework and no cast floor shadow.",
    "Background: 100% transparent RGBA background with crisp edges.",
  ].join(" ");
}

export interface DecompositionPassPrompt {
  id: string;
  partIds: string[];
  prompt: string;
}

export const DECOMPOSITION_PASSES: DecompositionPassPrompt[] = [
  {
    id: "head_base",
    partIds: ["head_base"],
    prompt: `From the reference character, output ONLY the bare head and face skin base (ears, cheeks, chin, and cleanly inpainted forehead where bangs used to cover). Remove all hair, eyes, eyebrows, mouth, neck, and clothing. ${ZERO_RECENTER_RULES}`,
  },
  {
    id: "neck_inner",
    partIds: ["neck_inner"],
    prompt: `From the reference character, output ONLY the neck and upper collarbone skin, extending 25 pixels upward behind the jawline so head tilts never detach. Remove the head, hair, and clothing. ${ZERO_RECENTER_RULES}`,
  },
  {
    id: "hair_bangs_center",
    partIds: ["hair_bangs_center"],
    prompt: `From the reference character, output ONLY the front bangs hair strands covering the forehead. Remove the face, side hair, back hair, and body. ${ZERO_RECENTER_RULES}`,
  },
  {
    id: "hair_side_L",
    partIds: ["hair_side_L"],
    prompt: `From the reference character, output ONLY the character's left side-lock hair strands framing the left side of the face/shoulders. Remove everything else. ${ZERO_RECENTER_RULES}`,
  },
  {
    id: "hair_side_R",
    partIds: ["hair_side_R"],
    prompt: `From the reference character, output ONLY the character's right side-lock hair strands framing the right side of the face/shoulders. Remove everything else. ${ZERO_RECENTER_RULES}`,
  },
  {
    id: "hair_back",
    partIds: ["hair_back"],
    prompt: `From the reference character, output ONLY the back hair mass behind the head and shoulders, cleanly inpainted behind the neck and torso. Remove the head, face, front hair, and body. ${ZERO_RECENTER_RULES}`,
  },
  {
    id: "body_torso",
    partIds: ["body_torso"],
    prompt: `From the reference character, output ONLY the inner torso and inner shirt/blouse (without outer jacket, without ribbon, without arms, without head, without skirt). Cleanly inpaint areas occluded by the jacket or ribbon. ${ZERO_RECENTER_RULES}`,
  },
  {
    id: "clothes_outer",
    partIds: ["clothes_outer"],
    prompt: `From the reference character, output ONLY the detachable outer jacket/cardigan layer on the torso. Remove the inner shirt, ribbon, head, hair, arms, and skirt. ${ZERO_RECENTER_RULES}`,
  },
  {
    id: "clothes_skirt",
    partIds: ["clothes_skirt"],
    prompt: `From the reference character, output ONLY the flowing skirt / lower garment, extending 15 pixels upward under the waist edge so swaying physics never shows a gap. Remove everything else. ${ZERO_RECENTER_RULES}`,
  },
  {
    id: "clothes_ribbon",
    partIds: ["clothes_ribbon"],
    prompt: `From the reference character, output ONLY the collar ribbon / bow / scarf accessory. Remove everything else. ${ZERO_RECENTER_RULES}`,
  },
  {
    id: "arm_upper_R",
    partIds: ["arm_upper_R"],
    prompt: `From the reference character, output ONLY the viewer's right arm (character's left arm & sleeve), cleanly rounded at the shoulder joint so it can rotate smoothly for waving. Remove everything else. ${ZERO_RECENTER_RULES}`,
  },
  {
    id: "arm_upper_L",
    partIds: ["arm_upper_L"],
    prompt: `From the reference character, output ONLY the viewer's left arm (character's right arm & sleeve), cleanly rounded at the shoulder joint. Remove everything else. ${ZERO_RECENTER_RULES}`,
  },
];
