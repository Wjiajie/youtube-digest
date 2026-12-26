export type VoiceProviderKind = "gemini-live" | "volcengine" | "local";

export interface VoiceProviderContext {
  send: (event: unknown) => void;
  bridge: (
    event: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<any>;
  enqueue: (work: () => Promise<void>) => void;
  later: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  closeDownstream: (code?: number, reason?: string) => void;
  isClosing: () => boolean;
  init: any;
  capabilities: unknown;
  pendingActionId: string | null;
}

export interface VoiceProviderSession {
  readonly mode: "live" | "volcengine";
  isReady(): boolean;
  sendAudio(base64Pcm16k: string): void;
  sendTextTurn?(text: string): void;
  speakBegin?(): void;
  speakAppend?(text: string): void;
  speakEnd?(): void;
  speakCancel?(): void;
  interrupt(requestId?: string): void;
  updateCapabilities(capabilities: unknown): void;
  updatePendingAction(id: string | null): void;
  playbackDone(epoch: number): void;
  close(): void;
}

export function resolveVoiceProvider(
  env: NodeJS.ProcessEnv = process.env,
): VoiceProviderKind {
  const explicit = env.COMPANION_VOICE_PROVIDER?.trim().toLowerCase();
  if (explicit === "gemini-live") return "gemini-live";
  if (explicit === "volcengine") return "volcengine";
  if (explicit === "local") return "local";
  if (env.GEMINI_API_KEY?.trim() && !env.VOLC_SPEECH_API_KEY?.trim()) {
    return "gemini-live";
  }
  return "volcengine";
}

export function isVoiceProviderConfigured(
  provider: VoiceProviderKind,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const secret = env.COMPANION_GATEWAY_SECRET ?? "";
  if (secret.length !== 64) return false;
  if (provider === "gemini-live") return !!env.GEMINI_API_KEY?.trim();
  if (provider === "volcengine") return !!env.VOLC_SPEECH_API_KEY?.trim();
  return false;
}
