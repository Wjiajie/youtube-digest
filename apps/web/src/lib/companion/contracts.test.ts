import { describe, expect, it } from "vitest";
import {
  appearanceSchema,
  avatarCueSchema,
  isExplicitConfirmation,
  toolInputs,
} from "./contracts";
import { z } from "zod";
describe("companion command boundaries", () => {
  it("strips legacy VRM preference fields safely while preserving voice and clothing", () => {
    const parsed = appearanceSchema.parse({
      variant: "shayna-vrm1",
      hair: { bangs: 0.5 },
      raw: { blink: 1 },
      clothing: { outer_jacket: false },
      volume: 0.65,
    });
    expect(parsed).toEqual({
      characterId: "companion-v1",
      clothing: { outer_jacket: false },
      physicsEnabled: true,
      voice: "Sulafat",
      volume: 0.65,
    });
    expect(
      appearanceSchema.parse({ voice: "zh_female_vv_jupiter_bigtts" }).voice,
    ).toBe("zh_female_vv_jupiter_bigtts");
    expect(appearanceSchema.safeParse({ voice: "bad voice!" }).success).toBe(
      false,
    );
  });
  it("publishes object-root provider tool schemas", () => {
    for (const schema of Object.values(toolInputs))
      expect(z.toJSONSchema(schema, { target: "draft-7" }).type).toBe("object");
  });
  it("does not interpret quotes or ambiguous acknowledgements as confirmation", () => {
    for (const input of [
      "好",
      "不要确认保存",
      "他说确认保存",
      "确认保存吗？",
      "请不要采纳",
    ])
      expect(isExplicitConfirmation(input)).toBe(false);
    expect(isExplicitConfirmation("确认保存！")).toBe(true);
  });
  it("rejects arbitrary motions and unbounded expression weights", () => {
    expect(
      avatarCueSchema.safeParse({ kind: "motion", id: "javascript:alert(1)" })
        .success,
    ).toBe(false);
    expect(
      avatarCueSchema.safeParse({
        kind: "expression",
        id: "happy",
        intensity: 8,
      }).success,
    ).toBe(false);
  });
});
