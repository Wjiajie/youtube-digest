import { describe, expect, it } from "vitest";
import { buildAgentSnapshotFromRig } from "./puppet-2d-controller";
import { avatarControlSchema } from "@/lib/companion/avatar-capabilities";
import type { RigManifest } from "@blueprint/puppet-2d";

const sampleRig: RigManifest = {
  schemaVersion: 1,
  characterId: "companion-v1",
  name: "小蓝",
  canvas: { width: 864, height: 1152 },
  bounds: { x: 100, y: 50, width: 660, height: 1040 },
  parts: [
    {
      id: "body_torso",
      role: "body_torso",
      file: "parts/body_torso.png",
      parentId: null,
      zIndex: 20,
      rect: { x: 200, y: 340, width: 460, height: 700 },
      pivot: { x: 432, y: 980 },
      deformGrid: { cols: 8, rows: 8 },
      defaultVisible: true,
    },
  ],
  physicsChains: [],
  bindings: [],
  expressions: ["neutral", "happy", "relaxed", "sad", "surprised", "angry"],
  motions: ["idle", "wave", "stand", "nod", "think"],
  clothingGroups: [
    { id: "outer_jacket", label: "外套", defaultVisible: true },
    { id: "ribbon_accessory", label: "领结与丝带", defaultVisible: true },
  ],
};

describe("puppet-2d-controller capability bridge", () => {
  it("publishes a valid AvatarCapabilitiesSnapshot with expressions, motions, and clothing toggles", () => {
    const rev = "8cb93a31-bf3f-4444-bb24-7cb53831f101";
    const snapshot = buildAgentSnapshotFromRig(sampleRig, rev);
    expect(snapshot).not.toBeNull();
    expect(snapshot!.modelId).toBe("companion-v1");
    expect(snapshot!.revision).toBe(rev);

    const schema = avatarControlSchema(snapshot!);
    expect(
      schema.safeParse({
        revision: rev,
        kind: "expression",
        id: "happy",
        value: 0.45,
        duration: 4,
      }).success,
    ).toBe(true);
    expect(
      schema.safeParse({
        revision: rev,
        kind: "motion",
        id: "wave",
      }).success,
    ).toBe(true);
    expect(
      schema.safeParse({
        revision: rev,
        kind: "clothing",
        id: "outer_jacket",
        value: false,
      }).success,
    ).toBe(true);
    expect(
      schema.safeParse({
        revision: rev,
        kind: "clothing",
        id: "unknown_part",
        value: false,
      }).success,
    ).toBe(false);
  });
});
