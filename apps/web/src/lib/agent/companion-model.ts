import { createDeepSeek } from "@ai-sdk/deepseek";
import type { LanguageModel } from "ai";
import {
  createGeminiInteractionsModel,
  type GeminiThinkingLevel,
} from "./gemini-interactions-model";

export type CompanionLlmProvider = "deepseek" | "gemini";
export type CompanionVoiceProvider = "gemini-live" | "volcengine";

export const DEFAULT_GEMINI_MODEL = "gemini-4-hydrogen";
export const DEFAULT_DEEPSEEK_MODEL = "deepseek-flash";

export function resolveCompanionLlmProvider(
  env: NodeJS.ProcessEnv = process.env,
): CompanionLlmProvider {
  const explicit = env.COMPANION_LLM_PROVIDER?.trim().toLowerCase();
  if (explicit === "gemini") return "gemini";
  if (explicit === "deepseek") return "deepseek";
  if (env.GEMINI_API_KEY?.trim() && !env.DEEPSEEK_API_KEY?.trim()) {
    return "gemini";
  }
  return "deepseek";
}

export function resolveCompanionVoiceProvider(
  env: NodeJS.ProcessEnv = process.env,
): CompanionVoiceProvider {
  const explicit = env.COMPANION_VOICE_PROVIDER?.trim().toLowerCase();
  if (explicit === "gemini-live") return "gemini-live";
  if (explicit === "volcengine") return "volcengine";
  if (env.GEMINI_API_KEY?.trim() && !env.VOLC_SPEECH_API_KEY?.trim()) {
    return "gemini-live";
  }
  return "volcengine";
}

export function resolveCompanionModelName(
  purpose: "chat" | "memory" | "planning" = "chat",
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (resolveCompanionLlmProvider(env) === "gemini") {
    if (purpose === "memory" && env.GEMINI_MEMORY_MODEL?.trim()) {
      return env.GEMINI_MEMORY_MODEL.trim();
    }
    return env.COMPANION_MODEL?.trim() || env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL;
  }
  return DEFAULT_DEEPSEEK_MODEL;
}

export function isCompanionLlmConfigured(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const provider = resolveCompanionLlmProvider(env);
  return provider === "gemini"
    ? !!env.GEMINI_API_KEY?.trim()
    : !!env.DEEPSEEK_API_KEY?.trim();
}

export function isCompanionVoiceConfigured(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!env.COMPANION_GATEWAY_SECRET?.trim()) return false;
  const provider = resolveCompanionVoiceProvider(env);
  return provider === "gemini-live"
    ? !!env.GEMINI_API_KEY?.trim()
    : !!env.VOLC_SPEECH_API_KEY?.trim();
}

function resolveThinkingLevel(
  purpose: "chat" | "memory" | "planning",
  modelId: string,
  env: NodeJS.ProcessEnv,
): GeminiThinkingLevel | undefined {
  const override = env.GEMINI_THINKING_LEVEL?.trim().toLowerCase();
  if (
    override === "minimal" ||
    override === "low" ||
    override === "medium" ||
    override === "high"
  ) {
    return override;
  }
  if (/flash-lite/i.test(modelId)) return undefined;
  return "low";
}

/**
 * Unified LanguageModelV4 factory for Companion (chat / memory / planning).
 * YouTube background runtimes remain on DeepSeek while sharing the same
 * Vercel AI SDK LanguageModelV4 + generateStructuredSkill layer.
 */
export function createCompanionLanguageModel(
  purpose: "chat" | "memory" | "planning" = "chat",
  env: NodeJS.ProcessEnv = process.env,
): Exclude<LanguageModel, string> {
  const provider = resolveCompanionLlmProvider(env);
  if (provider === "gemini") {
    const apiKey = env.GEMINI_API_KEY?.trim();
    if (!apiKey) throw new Error("text_not_configured");
    const modelId = resolveCompanionModelName(purpose, env);
    return createGeminiInteractionsModel({
      apiKey,
      modelId,
      thinkingLevel: resolveThinkingLevel(purpose, modelId, env),
    });
  }
  const apiKey = env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) throw new Error("text_not_configured");
  return createDeepSeek({ apiKey })(DEFAULT_DEEPSEEK_MODEL);
}
