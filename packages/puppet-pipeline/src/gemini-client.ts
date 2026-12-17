import { GoogleGenAI } from "@google/genai";

export const DEFAULT_NANO_BANANA_MODEL = "gemini-nano-banana-3";

export interface NanoBananaImageOptions {
  aspectRatio?: "1:1" | "3:4" | "4:3" | "9:16" | "16:9";
  imageSize?: "1K" | "2K" | "4K";
  background?: "transparent" | "auto" | "opaque";
  thinkingLevel?: "minimal" | "medium" | "high";
  model?: string;
}

export interface GeneratedImageArtifact {
  data: Buffer;
  mimeType: string;
}

export interface NanoBananaClient {
  generateTransparentImage(
    prompt: string,
    referenceImages?: Array<{ data: Buffer; mimeType: string; role?: "base_image" | "mask" }>,
    options?: NanoBananaImageOptions,
  ): Promise<GeneratedImageArtifact[]>;
}

/**
 * Official @google/genai >= 3.8.0 client using v1beta Interactions API
 * for Nano Banana 3 native RGBA transparency, layer decomposition, and hard masks.
 */
export function createNanoBananaClient(apiKey: string): NanoBananaClient {
  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: { apiVersion: "v1beta", timeout: 300_000 },
  });

  return {
    async generateTransparentImage(
      prompt,
      referenceImages = [],
      options = {},
    ): Promise<GeneratedImageArtifact[]> {
      const model = options.model ?? DEFAULT_NANO_BANANA_MODEL;
      const input: Array<Record<string, unknown>> = [];

      for (const ref of referenceImages) {
        const block: Record<string, unknown> = {
          type: "image",
          mime_type: ref.mimeType,
          data: ref.data.toString("base64"),
        };
        if (ref.role) {
          block.annotations = [
            { type: "image_metadata", reference_type: ref.role },
          ];
        }
        input.push(block);
      }
      input.push({ type: "text", text: prompt });

      // Never pass max_output_tokens on Nano Banana models.
      const interaction = await (ai as any).interactions.create({
        model,
        input,
        response_modalities: ["text", "image"],
        generation_config: {
          thinking_level: options.thinkingLevel ?? "high",
        },
        response_format: {
          type: "image",
          background: options.background ?? "transparent",
          mime_type: "image/png",
          aspect_ratio: options.aspectRatio ?? "3:4",
          image_size: options.imageSize ?? "2K",
        },
      });

      const images: GeneratedImageArtifact[] = [];
      for (const step of interaction.steps ?? []) {
        if (step.type !== "model_output") continue;
        for (const item of step.content ?? []) {
          if (item.type === "image" && typeof item.data === "string") {
            images.push({
              data: Buffer.from(item.data, "base64"),
              mimeType: item.mime_type ?? "image/png",
            });
          }
        }
      }

      if (!images.length && interaction.output_image?.data) {
        images.push({
          data: Buffer.from(interaction.output_image.data, "base64"),
          mimeType: interaction.output_image.mime_type ?? "image/png",
        });
      }

      if (!images.length) {
        throw new Error("nano_banana_no_image_returned");
      }
      return images;
    },
  };
}
