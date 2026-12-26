import { describe, expect, it } from "vitest";
import {
  PuppetAnimator,
  PendulumPhysicsSolver,
  applyPendulumBend,
  computeAutoFitCamera,
  createDefaultParameters,
  createRestCage,
  deformGridVertices,
  evaluateBezierPatch,
  rigManifestSchema,
} from "./index";

describe("RigManifest schema validation", () => {
  const baseManifest = {
    schemaVersion: 1 as const,
    characterId: "companion-v1",
    name: "Test Companion",
    canvas: { width: 864, height: 1152 },
    bounds: { x: 100, y: 50, width: 664, height: 1050 },
    parts: [
      {
        id: "body",
        role: "body_torso" as const,
        file: "parts/body.png",
        parentId: null,
        zIndex: 10,
        rect: { x: 200, y: 400, width: 464, height: 600 },
        pivot: { x: 432, y: 700 },
      },
      {
        id: "head",
        role: "head_base" as const,
        file: "parts/head.png",
        parentId: "body",
        zIndex: 20,
        rect: { x: 280, y: 120, width: 304, height: 320 },
        pivot: { x: 432, y: 410 },
      },
    ],
    physicsChains: [
      {
        id: "hair_chain",
        targetPartId: "head",
      },
    ],
    bindings: [
      {
        partId: "head",
        param: "headYaw" as const,
        property: "ffd_head_yaw" as const,
        scale: 1,
      },
    ],
  };

  it("accepts a valid acyclic rig manifest", () => {
    const parsed = rigManifestSchema.safeParse(baseManifest);
    expect(parsed.success).toBe(true);
  });

  it("rejects path traversal in part files", () => {
    const bad = structuredClone(baseManifest);
    bad.parts[0]!.file = "../secret.png";
    expect(rigManifestSchema.safeParse(bad).success).toBe(false);
  });

  it("rejects cyclic parent hierarchies", () => {
    const bad = structuredClone(baseManifest);
    bad.parts[0]!.parentId = "head";
    expect(rigManifestSchema.safeParse(bad).success).toBe(false);
  });

  it("rejects missing clipMaskId or physics target", () => {
    const badMask = structuredClone(baseManifest);
    (badMask.parts[1] as any).clipMaskId = "nonexistent";
    expect(rigManifestSchema.safeParse(badMask).success).toBe(false);

    const badPhys = structuredClone(baseManifest);
    badPhys.physicsChains[0]!.targetPartId = "missing";
    expect(rigManifestSchema.safeParse(badPhys).success).toBe(false);
  });
});

describe("4x4 Cubic Bezier FFD", () => {
  it("preserves exact rest coordinates under zero deformation", () => {
    const cage = createRestCage();
    for (const u of [0, 0.25, 0.5, 0.75, 1]) {
      for (const v of [0, 0.25, 0.5, 0.75, 1]) {
        const [x, y] = evaluateBezierPatch(cage, u, v);
        expect(x).toBeCloseTo(u, 6);
        expect(y).toBeCloseTo(v, 6);
      }
    }
    const rect = { x: 120, y: 80, width: 200, height: 300 };
    const verts = deformGridVertices(cage, rect, 4, 4);
    expect(verts[0]).toBeCloseTo(120, 5);
    expect(verts[1]).toBeCloseTo(80, 5);
    expect(verts[verts.length - 2]).toBeCloseTo(320, 5);
    expect(verts[verts.length - 1]).toBeCloseTo(380, 5);
  });

  it("pins root row 0 and bends bottom row 3 under pendulum bend", () => {
    const cage = createRestCage();
    applyPendulumBend(cage, 0.35, 0.4, 0.1, "bend_bottom");
    // Top row (v=0) remains unmoved
    const [topX, topY] = evaluateBezierPatch(cage, 0.5, 0);
    expect(topX).toBeCloseTo(0.5, 6);
    expect(topY).toBeCloseTo(0, 6);
    // Bottom row (v=1) shifts right
    const [botX] = evaluateBezierPatch(cage, 0.5, 1);
    expect(botX).toBeGreaterThan(0.55);
  });
});

describe("PendulumPhysicsSolver", () => {
  it("responds to head motion, clamps large dt, and converges back toward rest", () => {
    const solver = new PendulumPhysicsSolver([
      {
        id: "bangs",
        targetPartId: "hair_bangs",
        deformMode: "bend_bottom",
        segments: 3,
        length: 50,
        mass: 1,
        stiffness: 28,
        damping: 5,
        gravity: 16,
        windAmplitude: 0,
        inputCoupling: [{ param: "headYaw", weight: 1 }],
        maxAngleRad: 0.45,
      },
    ]);
    const params = createDefaultParameters();
    params.headYaw = 0.8;
    // Step continuously and observe peak angular deflection (inertia + follow-through)
    let peak = 0;
    for (let i = 0; i < 30; i++) {
      const out = solver.step(0.016, params).get("hair_bangs")!;
      peak = Math.max(peak, Math.abs(out.angleRad));
    }
    expect(peak).toBeGreaterThan(0.02);

    // Huge dt jump must stay bounded inside maxAngleRad
    const afterJump = solver.step(10, params).get("hair_bangs")!;
    expect(Number.isFinite(afterJump.angleRad)).toBe(true);
    expect(Math.abs(afterJump.angleRad)).toBeLessThanOrEqual(0.45);

    // Return to neutral and settle
    params.headYaw = 0;
    let settled = afterJump;
    for (let i = 0; i < 240; i++) {
      settled = solver.step(0.016, params).get("hair_bangs")!;
    }
    expect(Math.abs(settled.angleRad)).toBeLessThan(0.02);
  });

  it("outputs zero motion when reducedMotion is enabled", () => {
    const solver = new PendulumPhysicsSolver([
      {
        id: "skirt",
        targetPartId: "clothes_skirt",
        deformMode: "bend_sides",
        segments: 2,
        length: 60,
        mass: 1,
        stiffness: 20,
        damping: 4,
        gravity: 18,
        windAmplitude: 0.5,
        inputCoupling: [{ param: "bodySwayX", weight: 1 }],
        maxAngleRad: 0.4,
      },
    ]);
    const out = solver
      .step(0.016, createDefaultParameters(), { reducedMotion: true })
      .get("clothes_skirt")!;
    expect(out).toEqual({ angleRad: 0, tipX: 0, tipY: 0 });
  });
});

describe("PuppetAnimator and framing", () => {
  it("enforces turn fencing on expressions/motions and releases lip on reset", () => {
    const anim = new PuppetAnimator();
    anim.setTurn(2);
    expect(anim.setExpression("happy", 0.9, 4, 1)).toBe(false);
    expect(anim.playMotion("wave", 1)).toBe(false);

    expect(anim.setExpression("happy", 0.9, 4, 2)).toBe(true);
    expect(anim.playMotion("wave", 2)).toBe(true);
    anim.setLipLevel(0.8);

    let p = anim.step(0.016);
    for (let i = 0; i < 20; i++) p = anim.step(0.016);
    expect(p.mouthOpen).toBeGreaterThan(0.5);
    expect(p.armWaveR).toBeGreaterThan(0.1);
    expect(p.eyeSmileL).toBeGreaterThan(0.3);

    anim.resetLip();
    p = anim.step(0.016);
    expect(p.mouthOpen).toBe(0);
  });

  it("fits character bounds cleanly above the reserved bottom bar on desktop and mobile", () => {
    const bounds = { x: 120, y: 40, width: 620, height: 1060 };
    const desktop = computeAutoFitCamera(bounds, 1440, 900, 160);
    const mobile = computeAutoFitCamera(bounds, 390, 844, 160);
    expect(desktop.scale).toBeGreaterThan(0.5);
    expect(mobile.scale).toBeGreaterThan(0.4);
    expect(mobile.scale).toBeLessThan(desktop.scale);

    const portrait = computeAutoFitCamera(bounds, 1440, 900, 130, 1, "portrait");
    expect(portrait.scale).toBeGreaterThan(desktop.scale);
    expect(portrait.offsetY + bounds.y * portrait.scale).toBeGreaterThanOrEqual(0);
  });

  it("drives expressive head, brow, and sway choreography during speaking and thinking phases", () => {
    const anim = new PuppetAnimator();
    anim.setVoicePhase("speaking");
    anim.setLipLevel(0.75);
    let maxRoll = 0;
    let maxPitch = 0;
    let maxSway = 0;
    let maxBrow = 0;
    for (let i = 0; i < 60; i++) {
      const p = anim.step(0.02);
      maxRoll = Math.max(maxRoll, Math.abs(p.headRoll));
      maxPitch = Math.max(maxPitch, Math.abs(p.headPitch));
      maxSway = Math.max(maxSway, Math.abs(p.bodySwayX));
      maxBrow = Math.max(maxBrow, p.browY_L);
    }
    expect(maxRoll).toBeGreaterThan(0.15);
    expect(maxPitch).toBeGreaterThan(0.12);
    expect(maxSway).toBeGreaterThan(0.2);
    expect(maxBrow).toBeGreaterThan(0.1);

    anim.reset();
    anim.setVoicePhase("thinking");
    let p = anim.step(0.02);
    for (let i = 0; i < 40; i++) p = anim.step(0.02);
    expect(p.headRoll).toBeLessThan(-0.15);
    expect(p.headYaw).toBeGreaterThan(0.1);
  });
});
