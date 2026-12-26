import { GoogleGenAI } from "@google/genai";
import { z } from "zod";
import { resolveCompanionVoiceProvider } from "@/lib/agent/companion-model";
import { GEMINI_VOICES } from "@/lib/companion/contracts";
import { localCompanionMode, loopbackHost } from "@/lib/companion/local-config";
import { readBoundedJson } from "@/lib/http/read-bounded-json";
import { resolveRequestActor } from "@/lib/supabase/request";

export const runtime = "nodejs";
export const maxDuration = 30;

const MAX_CACHE_ENTRIES = 24;
const FEMALE_MIN_F0_HZ = 145;
const PREVIEW_TEXT = "你好呀，我是你的虚拟管家，随时准备陪你推进今天的计划。";
const FEMALE_STYLE =
  "warm, gentle, natural young female Mandarin Chinese voice, friendly companion tone";
const MALE_STYLE = "natural, calm, friendly male Mandarin Chinese voice";
const KNOWN_MALE_VOICE_IDS = new Set([
  "puck",
  "charon",
  "fenrir",
  "orus",
  "enceladus",
  "iapetus",
  "umbriel",
  "algieba",
  "algenib",
  "rasalgethi",
  "alnilam",
  "schedar",
  "achird",
  "zubenelgenubi",
  "sadaltager",
  "zh-cn-concierge-1",
]);

const previewCache = new Map<string, Uint8Array<ArrayBuffer>>();

const voiceRequestSchema = z.object({
  voice: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[a-zA-Z0-9._-]+$/),
});

const jsonReply = (body: unknown, status = 200) =>
  Response.json(body, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });

const wavReply = (bytes: Uint8Array<ArrayBuffer>) =>
  new Response(bytes, {
    status: 200,
    headers: {
      "Content-Type": "audio/wav",
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    },
  });

function resolveVoiceGender(voice: string): "female" | "male" {
  const lower = voice.toLowerCase();
  const known = GEMINI_VOICES.find((v) => v.id.toLowerCase() === lower);
  if (known?.gender) return known.gender;
  return KNOWN_MALE_VOICE_IDS.has(lower) ? "male" : "female";
}

function estimateMedianF0Hz(wavBytes: Buffer): number {
  if (wavBytes.length < 44 + 2048) return 0;
  const sampleRate = wavBytes.readUInt32LE(24);
  if (!Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 96000) {
    return 0;
  }
  const pcm = wavBytes.subarray(44);
  const sampleCount = Math.floor(pcm.length / 2);
  const samples = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    samples[i] = pcm.readInt16LE(i * 2) / 32768;
  }
  const win = 1024;
  const minLag = Math.floor(sampleRate / 450);
  const maxLag = Math.floor(sampleRate / 75);
  const f0s: number[] = [];
  for (let start = 0; start + win + maxLag < sampleCount; start += win) {
    let energy = 0;
    for (let i = 0; i < win; i++) {
      const s = samples[start + i]!;
      energy += s * s;
    }
    if (Math.sqrt(energy / win) < 0.03) continue;
    let bestLag = 0;
    let bestCorr = -1;
    for (let lag = minLag; lag <= maxLag; lag++) {
      let corr = 0;
      for (let i = 0; i < win; i++) {
        corr += samples[start + i]! * samples[start + i + lag]!;
      }
      if (corr > bestCorr) {
        bestCorr = corr;
        bestLag = lag;
      }
    }
    if (bestCorr > energy * 0.45 && bestLag > 0) {
      f0s.push(sampleRate / bestLag);
    }
  }
  if (!f0s.length) return 0;
  f0s.sort((a, b) => a - b);
  return Math.round(f0s[Math.floor(f0s.length / 2)]!);
}

async function synthesizePreview(
  ai: GoogleGenAI,
  voice: string,
  style: string,
): Promise<Buffer | null> {
  const interaction = await ai.interactions.create({
    model: "gemini-3.8-flash-lite-tts",
    input: [
      {
        type: "user_input",
        content: [
          {
            type: "text",
            text: PREVIEW_TEXT,
            annotations: [{ type: "speech_metadata", style }],
          },
        ],
      },
    ],
    response_format: { type: "audio", mime_type: "audio/wav" },
    generation_config: { speech_config: [{ voice }] },
    store: false,
  });
  const base64 = interaction.output_audio?.data;
  if (!base64) return null;
  return Buffer.from(base64, "base64");
}

function toArrayBufferBytes(buf: Buffer): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(buf.byteLength));
  bytes.set(buf);
  return bytes;
}

export async function POST(request: Request) {
  if (localCompanionMode() && !loopbackHost(request.headers.get("host"))) {
    return jsonReply({ ok: false, code: "local_only" }, 403);
  }
  const expectedOrigin = `${new URL(request.url).protocol}//${request.headers.get("host")}`;
  if (
    request.headers.get("origin") !== expectedOrigin ||
    request.headers.has("authorization")
  ) {
    return jsonReply({ ok: false, code: "forbidden" }, 403);
  }

  const identity = await resolveRequestActor();
  if (!identity.ok) {
    return jsonReply(
      identity,
      identity.code === "unauthenticated" ? 401 : 503,
    );
  }
  if (identity.value.actor.client !== "web") {
    return jsonReply({ ok: false, code: "forbidden" }, 403);
  }

  const raw = await readBoundedJson(request, 8 * 1024);
  if (!raw.ok) {
    return jsonReply({ ok: false, code: "invalid" }, raw.status);
  }
  const parsed = voiceRequestSchema.safeParse(raw.value);
  if (!parsed.success) {
    return jsonReply({ ok: false, code: "invalid" }, 400);
  }
  const { voice } = parsed.data;
  const cacheKey = voice.toLowerCase();

  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (resolveCompanionVoiceProvider() !== "gemini-live" || !apiKey) {
    return jsonReply({ ok: false, code: "preview_unavailable" }, 503);
  }

  const cached = previewCache.get(cacheKey);
  if (cached) {
    return wavReply(cached);
  }

  try {
    const ai = new GoogleGenAI({ apiKey, httpOptions: { apiVersion: "v1beta" } });
    const gender = resolveVoiceGender(voice);
    const style = gender === "female" ? FEMALE_STYLE : MALE_STYLE;

    let chosen = await synthesizePreview(ai, voice, style);
    if (!chosen) {
      return jsonReply({ ok: false, code: "preview_failed" }, 502);
    }
    let chosenF0 = estimateMedianF0Hz(chosen);
    let cacheable = true;

    if (gender === "female" && chosenF0 > 0 && chosenF0 < FEMALE_MIN_F0_HZ) {
      const retried = await synthesizePreview(ai, voice, style);
      if (retried) {
        const retriedF0 = estimateMedianF0Hz(retried);
        if (retriedF0 >= FEMALE_MIN_F0_HZ || retriedF0 > chosenF0) {
          chosen = retried;
          chosenF0 = retriedF0;
        }
      }
      if (chosenF0 > 0 && chosenF0 < FEMALE_MIN_F0_HZ) {
        cacheable = false;
      }
    }

    const bytes = toArrayBufferBytes(chosen);
    if (cacheable) {
      if (previewCache.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = previewCache.keys().next().value;
        if (oldestKey !== undefined) previewCache.delete(oldestKey);
      }
      previewCache.set(cacheKey, bytes);
    }
    return wavReply(bytes);
  } catch (err) {
    console.warn(
      "[voice-preview] synthesis failed:",
      err instanceof Error ? err.message : "unknown",
    );
    return jsonReply({ ok: false, code: "preview_failed" }, 502);
  }
}
