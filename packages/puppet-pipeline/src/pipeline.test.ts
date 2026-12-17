import { describe, expect, it, vi } from "vitest";
import { PNG } from "pngjs";
import {
  cleanNativeAlpha,
  encodePng,
  processLayersToRig,
  runPuppetBuildJob,
  stripSolidBackground,
  tightCropWithOrigin,
  type NanoBananaClient,
} from "./index";
import { rigManifestSchema, rigPackageManifestSchema } from "@blueprint/puppet-2d";

function makeSolidLayer(
  width: number,
  height: number,
  bg: [number, number, number, number],
  box: { x: number; y: number; w: number; h: number },
  fg: [number, number, number, number],
): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const inside =
        x >= box.x && x < box.x + box.w && y >= box.y && y < box.y + box.h;
      const c = inside ? fg : bg;
      png.data[i] = c[0];
      png.data[i + 1] = c[1];
      png.data[i + 2] = c[2];
      png.data[i + 3] = c[3];
    }
  }
  return encodePng(png);
}

describe("puppet-pipeline image ops and auto-rig", () => {
  it("cleans sparse alpha noise (<16) and tight-crops while preserving exact 0px origin", () => {
    const png = new PNG({ width: 100, height: 100 });
    // Sparse noise pixel at (2, 2) with alpha=10
    const n = (2 * 100 + 2) * 4;
    png.data[n] = 255;
    png.data[n + 3] = 10;
    // Real content box at (30..50, 40..70)
    for (let y = 40; y < 70; y++) {
      for (let x = 30; x < 50; x++) {
        const i = (y * 100 + x) * 4;
        png.data[i] = 220;
        png.data[i + 1] = 120;
        png.data[i + 2] = 90;
        png.data[i + 3] = 255;
      }
    }
    cleanNativeAlpha(png, 16);
    const cropped = tightCropWithOrigin(png, 0);
    expect(cropped.rect).toEqual({ x: 30, y: 40, width: 20, height: 30 });
  });

  it("strips chroma-green solid background via border flood-fill", () => {
    const buf = makeSolidLayer(
      80,
      80,
      [0, 255, 0, 255],
      { x: 20, y: 20, w: 30, h: 40 },
      [210, 80, 95, 255],
    );
    const png = PNG.sync.read(buf);
    stripSolidBackground(png);
    expect(png.data[3]).toBe(0); // corner transparent
    const center = (35 * 80 + 35) * 4;
    expect(png.data[center + 3]).toBe(255); // foreground opaque
  });

  it("builds a schema-valid RigManifest with physics chains, clothing groups, and SHA-256 manifest", async () => {
    const layers = new Map<string, Buffer>([
      [
        "body_torso",
        makeSolidLayer(200, 300, [0, 0, 0, 0], { x: 60, y: 120, w: 80, h: 120 }, [180, 160, 200, 255]),
      ],
      [
        "clothes_outer",
        makeSolidLayer(200, 300, [0, 0, 0, 0], { x: 55, y: 125, w: 90, h: 100 }, [60, 80, 140, 255]),
      ],
      [
        "clothes_skirt",
        makeSolidLayer(200, 300, [0, 0, 0, 0], { x: 50, y: 210, w: 100, h: 80 }, [45, 65, 110, 255]),
      ],
      [
        "head_base",
        makeSolidLayer(200, 300, [0, 0, 0, 0], { x: 70, y: 40, w: 60, h: 70 }, [255, 224, 200, 255]),
      ],
      [
        "hair_bangs_center",
        makeSolidLayer(200, 300, [0, 255, 0, 255], { x: 68, y: 35, w: 64, h: 35 }, [50, 40, 80, 255]),
      ],
      [
        "eye_sclera_L",
        makeSolidLayer(200, 300, [0, 0, 0, 0], { x: 80, y: 65, w: 14, h: 12 }, [255, 255, 255, 255]),
      ],
      [
        "eye_iris_L",
        makeSolidLayer(200, 300, [0, 0, 0, 0], { x: 84, y: 67, w: 6, h: 8 }, [40, 120, 220, 255]),
      ],
    ]);

    const result = await processLayersToRig({
      characterId: "test-hero",
      name: "Test Hero",
      canvasWidth: 200,
      canvasHeight: 300,
      layers,
    });

    expect(rigManifestSchema.safeParse(result.rig).success).toBe(true);
    expect(rigPackageManifestSchema.safeParse(result.manifest).success).toBe(true);
    expect(result.rig.parts).toHaveLength(7);
    expect(result.rig.physicsChains.map((c) => c.targetPartId)).toEqual(
      expect.arrayContaining(["hair_bangs_center", "clothes_skirt", "clothes_outer"]),
    );
    expect(result.rig.clothingGroups.map((g) => g.id)).toContain("outer_jacket");
    expect(result.rig.parts.find((p) => p.id === "eye_iris_L")?.clipMaskId).toBe(
      "eye_sclera_L",
    );
    expect(result.manifest.files["rig.json"]).toMatch(/^[a-f0-9]{64}$/);
  });

  it("runs async build job cleanly with a mocked NanoBananaClient", async () => {
    const sample = makeSolidLayer(
      120,
      160,
      [0, 0, 0, 0],
      { x: 30, y: 30, w: 60, h: 90 },
      [120, 140, 220, 255],
    );
    const mockClient: NanoBananaClient = {
      generateTransparentImage: vi.fn(async () => [
        { data: sample, mimeType: "image/png" },
      ]),
    };
    const stages: string[] = [];
    const result = await runPuppetBuildJob({
      characterId: "mock-char",
      name: "Mock Char",
      outputDir: "",
      inputImage: { data: sample, mimeType: "image/png" },
      client: mockClient,
      canvasWidth: 120,
      canvasHeight: 160,
      onProgress: (stage) => stages.push(stage),
    });
    expect(mockClient.generateTransparentImage).toHaveBeenCalled();
    expect(stages).toContain("process_rig");
    expect(stages.at(-1)).toBe("done");
    expect(result.rig.parts.length).toBeGreaterThanOrEqual(8);
  });
});
