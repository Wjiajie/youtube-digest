import { z } from "zod";

const kindSchema = z.enum(["expression", "motion", "clothing", "hair", "raw"]);
const controlSchema = z.object({
  kind: kindSchema,
  id: z.string().min(1).max(200).refine((s) => !/[\u0000-\u001f\u007f]/.test(s)),
  label: z.string().min(1).max(120),
}).strict();
const snapshotSchema = z.object({
  revision: z.uuid(),
  modelId: z.string().min(1).max(120).refine((s) => !/[\u0000-\u001f\u007f]/.test(s)),
  controls: z.array(controlSchema).max(256),
}).strict();
export type AvatarCapabilitiesSnapshot = z.infer<typeof snapshotSchema>;
export type AvatarControl = {
  revision: string;
  kind: z.infer<typeof kindSchema>;
  id: string;
  value?: number | boolean;
  duration?: number;
};
/** The model-specific adapter owns discovery, execution and lifecycle. */
export interface AvatarAgentAdapter {
  getAgentCapabilities(): AvatarCapabilitiesSnapshot | null;
  applyAgentControl(control: AvatarControl, ownerTurn: number): boolean;
}
/** Model metadata comes from the browser; it is bounded data, never code. */
export function normalizeAvatarCapabilities(input: unknown): AvatarCapabilitiesSnapshot | null {
  if (!input || typeof input !== "object" || !Array.isArray((input as any).controls)) return null;
  const cleaned = { ...(input as any), controls: (input as any).controls.map((c: any) =>
    c && typeof c === "object" && typeof c.label === "string"
      ? { ...c, label: c.label.replace(/[\u0000-\u001f\u007f]/g, " ").trim() }
      : c) };
  const parsed = snapshotSchema.safeParse(cleaned);
  if (!parsed.success) return null;
  const keys = new Set<string>();
  for (const c of parsed.data.controls) {
    const key = `${c.kind}\0${c.id}`;
    if (keys.has(key)) return null;
    keys.add(key);
  }
  return parsed.data;
}
export function avatarControlSchema(snapshot: AvatarCapabilitiesSnapshot) {
  const ids = [...new Set(snapshot.controls.map((c) => c.id))];
  const kinds = [...new Set(snapshot.controls.map((c) => c.kind))];
  return z.object({
    revision: z.literal(snapshot.revision),
    kind: z.enum(kinds.length ? kinds : ["expression"]),
    id: z.enum(ids.length ? ids : ["__unavailable__"]),
    value: z.union([z.number().finite().min(0).max(1), z.boolean()]).optional(),
    duration: z.number().finite().min(0.2).max(15).optional(),
  }).strict().superRefine((v, ctx) => {
    if (!snapshot.controls.some((c) => c.kind === v.kind && c.id === v.id))
      ctx.addIssue({ code: "custom", message: "Control is unavailable on the current model" });
    if (v.kind === "motion" ? v.value !== undefined :
      v.kind === "clothing" ? typeof v.value !== "boolean" : typeof v.value !== "number")
      ctx.addIssue({ code: "custom", message: "Invalid value for control kind" });
    if (v.duration !== undefined && v.kind !== "expression" && v.kind !== "raw")
      ctx.addIssue({ code: "custom", message: "Duration is only available for face controls" });
  });
}
export const performanceExpressions = ["neutral", "happy", "relaxed", "sad", "surprised", "angry"] as const;
export const performanceMotions = ["idle", "wave", "stand", "nod", "think"] as const;
export const performanceExpressionWeight = 0.45;
export const performanceExpressionDuration = 4;
export const performanceChoiceSchema = z.object({
  expression: z.enum(performanceExpressions),
  motion: z.enum(performanceMotions),
}).strict();
const appearanceKinds = new Set(["clothing", "hair", "raw"]);
export function performanceAvailable(snapshot: AvatarCapabilitiesSnapshot | null) {
  return !!snapshot?.controls.some((control) => control.kind === "expression" || control.kind === "motion");
}
function appearanceSnapshot(snapshot: AvatarCapabilitiesSnapshot): AvatarCapabilitiesSnapshot {
  return { ...snapshot, controls: snapshot.controls.filter((control) => appearanceKinds.has(control.kind)) };
}
function hasControl(snapshot: AvatarCapabilitiesSnapshot, kind: AvatarControl["kind"], id: string) {
  return snapshot.controls.some((control) => control.kind === kind && control.id === id);
}
/** Map a fixed performance choice onto controls this model actually loaded. */
export function resolvePerformance(snapshot: AvatarCapabilitiesSnapshot | null, input: unknown) {
  if (!performanceAvailable(snapshot) || !snapshot) return { matched: false, cues: [] as AvatarControl[] };
  const parsed = performanceChoiceSchema.safeParse(input);
  const choice = parsed.success ? parsed.data : { expression: "relaxed" as const, motion: "idle" as const };
  const cues: AvatarControl[] = [];
  const expression = hasControl(snapshot, "expression", choice.expression) ? choice.expression
    : choice.expression !== "neutral" && hasControl(snapshot, "expression", "neutral") ? "neutral" : null;
  if (expression) cues.push({
    revision: snapshot.revision, kind: "expression", id: expression,
    value: expression === "neutral" ? 0 : performanceExpressionWeight,
    duration: performanceExpressionDuration,
  });
  const motion = hasControl(snapshot, "motion", choice.motion) ? choice.motion
    : choice.motion !== "idle" && hasControl(snapshot, "motion", "idle") ? "idle" : null;
  if (motion) cues.push({ revision: snapshot.revision, kind: "motion", id: motion });
  const applied = !!expression && !!motion && expression === choice.expression && motion === choice.motion;
  return { matched: parsed.success && applied, cues };
}
export function performProviderTool(snapshot: AvatarCapabilitiesSnapshot | null) {
  if (!performanceAvailable(snapshot)) return [];
  return [{
    type: "function" as const, name: "perform",
    description: "每次回复前调用一次，为本轮选择表情和动作。表情只能是 neutral、happy、relaxed、sad、surprised、angry；动作只能是 idle、wave、stand、nod、think。平常交谈用 relaxed 与 idle 或 nod。用户分享进展或高兴时用 happy。安慰、倾听或确认时用 relaxed 与 nod。查询或思考中用 neutral 与 think。意外用 surprised。受挫用 sad，明显生气用 angry。只有问候、告别或用户明确要求挥手、鼓励时用 wave。不要在这里改服装、头发或形变。调用后继续用中文回复，不要描述舞台动作。",
    parameters: z.toJSONSchema(performanceChoiceSchema, { target: "draft-7" }),
  }];
}
export function avatarProviderTools(snapshot: AvatarCapabilitiesSnapshot | null) {
  if (!snapshot) return [];
  const appearance = appearanceSnapshot(snapshot);
  if (!appearance.controls.length) return [];
  return [{
    type: "function" as const, name: "avatar_control",
    description: "仅在用户明确要求时改变当前角色的服装、头发或原始形变。不要用它表达情绪或身体动作。服装使用布尔值，其他参数为0至1。目录：" + JSON.stringify(appearance.controls),
    parameters: z.toJSONSchema(avatarControlSchema(appearance), { target: "draft-7" }),
  }];
}
