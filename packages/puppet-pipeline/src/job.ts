import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  createNanoBananaClient,
  type NanoBananaClient,
} from "./gemini-client.ts";
import { processLayersToRig, type ProcessRigOutput } from "./process-rig.ts";
import { DECOMPOSITION_PASSES, masterPortraitPrompt } from "./prompts.ts";
import { TAXONOMY_BY_ID } from "./taxonomy.ts";

export type PuppetBuildStage =
  | "normalize_master"
  | "decompose_layers"
  | "process_rig"
  | "done";

export interface PuppetBuildJobInput {
  characterId: string;
  name: string;
  outputDir: string;
  /** Option A: supply a directory of pre-generated `<partId>.png` layers (e.g. from Antigravity Nano Banana or offline studio). */
  pregeneratedLayersDir?: string;
  /** Option B: supply a single stylized input image buffer (or style brief) to decompose via Gemini Nano Banana 3 API. */
  inputImage?: { data: Buffer; mimeType: string };
  styleBrief?: string;
  apiKey?: string;
  client?: NanoBananaClient;
  model?: string;
  canvasWidth?: number;
  canvasHeight?: number;
  onProgress?: (stage: PuppetBuildStage, detail: string) => void;
  signal?: AbortSignal;
}

/**
 * Pure async build job contract designed for BOTH offline CLI authoring and
 * future server-side async workers ("用户传图自动生成").
 */
export async function runPuppetBuildJob(
  input: PuppetBuildJobInput,
): Promise<ProcessRigOutput> {
  const throwIfAborted = () => {
    if (input.signal?.aborted) throw new Error("aborted");
  };

  const layers = new Map<string, Buffer>();

  if (input.pregeneratedLayersDir) {
    input.onProgress?.("decompose_layers", "Loading pre-generated layers");
    const entries = await readdir(input.pregeneratedLayersDir);
    for (const file of entries) {
      if (!file.toLowerCase().endsWith(".png")) continue;
      const partId = file.slice(0, -4);
      if (!TAXONOMY_BY_ID.has(partId)) continue;
      throwIfAborted();
      layers.set(
        partId,
        await readFile(path.join(input.pregeneratedLayersDir, file)),
      );
    }
  } else {
    const client =
      input.client ??
      (input.apiKey ? createNanoBananaClient(input.apiKey) : null);
    if (!client) {
      throw new Error("gemini_api_key_required");
    }

    // Stage 1: Normalize master portrait
    throwIfAborted();
    input.onProgress?.("normalize_master", "Normalizing front-facing master portrait");
    let master = input.inputImage;
    if (!master) {
      if (!input.styleBrief) throw new Error("input_image_or_brief_required");
      const [generated] = await client.generateTransparentImage(
        masterPortraitPrompt(input.styleBrief),
        [],
        { model: input.model, background: "transparent", imageSize: "2K", aspectRatio: "3:4" },
      );
      master = generated;
    }

    // Stage 2: Multi-pass Zero-Recenter RGBA layer decomposition
    input.onProgress?.("decompose_layers", `Decomposing ${DECOMPOSITION_PASSES.length} passes`);
    for (const pass of DECOMPOSITION_PASSES) {
      throwIfAborted();
      input.onProgress?.("decompose_layers", `Generating layer ${pass.id}`);
      const [artifact] = await client.generateTransparentImage(
        pass.prompt,
        [{ data: master!.data, mimeType: master!.mimeType, role: "base_image" }],
        { model: input.model, background: "transparent", imageSize: "2K", aspectRatio: "3:4" },
      );
      if (artifact && pass.partIds[0]) {
        layers.set(pass.partIds[0], artifact.data);
      }
    }
  }

  // Stage 3: Deterministic alpha/matte cleanup, tight crop, auto-rig & SHA-256 manifest
  throwIfAborted();
  input.onProgress?.("process_rig", `Auto-rigging ${layers.size} layers`);
  const result = await processLayersToRig({
    characterId: input.characterId,
    name: input.name,
    canvasWidth: input.canvasWidth ?? 864,
    canvasHeight: input.canvasHeight ?? 1152,
    layers,
    outputDir: input.outputDir,
  });

  input.onProgress?.("done", `Built ${result.rig.parts.length} parts`);
  return result;
}
