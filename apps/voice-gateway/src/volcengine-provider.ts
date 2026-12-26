import { WebSocket } from "ws";
import { contextBytes } from "../../web/src/lib/companion/context-budget.ts";
import type {
  VoiceProviderContext,
  VoiceProviderSession,
} from "./provider.ts";

export function createVolcengineSession(
  ctx: VoiceProviderContext,
  apiKey: string,
): VoiceProviderSession {
  let epoch = 0;
  let responseId = "";
  let assistant = "";
  let assistantId = "";
  let lastAssistantId = "";
  let textMode = false;
  let speechId = "";
  let inputItemId = "";
  let inputTranscript = "";
  let inputOpen = false;
  let inputFinished = false;
  let contextUsed = 0;
  let refreshDue = false;
  let refreshing = false;
  let ready = false;
  let confirmationPending = false;
  let scripted = false;
  let awaitingScript = false;

  const blocked = new Set<string>();
  const completedInputs = new Set<string>();
  const toolRequests = new Set<AbortController>();
  const pendingAudio: Array<Record<string, unknown>> = [];

  const upstream = new WebSocket(
    "wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue",
    { headers: { "X-Api-Key": apiKey }, maxPayload: 4 * 1024 * 1024 },
  );

  const accountContext = (text: string) => {
    contextUsed += contextBytes(text);
    if (contextUsed >= 40000) refreshDue = true;
  };

  const provider = (value: unknown) => {
    const event = value as Record<string, any>;
    if (event.type === "session.create")
      accountContext(JSON.stringify(event.session));
    if (event.type === "conversation.item.create")
      accountContext(JSON.stringify(event.items));
    if (upstream.readyState === WebSocket.OPEN) {
      upstream.send(
        JSON.stringify(
          (value as Record<string, unknown>).type ===
            "input_audio_buffer.append"
            ? value
            : {
                event_id: crypto.randomUUID(),
                ...(value as Record<string, unknown>),
              },
        ),
      );
    }
  };

  function refreshAtBoundary() {
    if (
      !refreshDue ||
      refreshing ||
      inputOpen ||
      textMode ||
      confirmationPending ||
      toolRequests.size
    ) {
      return;
    }
    const boundaryEpoch = epoch;
    refreshing = true;
    ctx.enqueue(async () => {
      try {
        await ctx.bridge({ kind: "checkpoint" });
      } catch {
        // Archive/recent window remains usable if summarization fails.
      } finally {
        refreshing = false;
      }
      if (!ctx.isClosing() && boundaryEpoch === epoch && !inputOpen && !textMode) {
        ctx.closeDownstream(1012, "Renew bounded voice context");
      }
    });
  }

  function finishAssistant(interrupted = false) {
    if (!assistant.trim()) return;
    const text = assistant;
    const id = assistantId || crypto.randomUUID();
    assistant = "";
    assistantId = "";
    lastAssistantId = id;
    ctx.enqueue(async () => {
      await ctx.bridge({ kind: "assistant", id, text, interrupted });
      ctx.send({ type: "refresh" });
    });
  }

  function interrupt(requestId?: string, cancelProvider = true) {
    confirmationPending = false;
    scripted = false;
    awaitingScript = false;
    for (const request of toolRequests) request.abort();
    toolRequests.clear();
    if (responseId) blocked.add(responseId);
    responseId = "";
    epoch++;
    if (cancelProvider) {
      provider({ type: "response.cancel", event_id: crypto.randomUUID() });
    }
    finishAssistant(true);
    if (lastAssistantId) {
      const id = lastAssistantId;
      ctx.enqueue(async () => {
        await ctx.bridge({ kind: "interrupted", id });
      });
      lastAssistantId = "";
    }
    ctx.send({ type: "interrupted", epoch, requestId });
  }

  upstream.on("open", () => {
    provider({
      type: "session.create",
      event_id: crypto.randomUUID(),
      session: {
        id: crypto.randomUUID(),
        model: "1.2.6.1",
        instructions: "只转写用户语音。不要回答，不要调用工具。",
        tools: [],
        audio: {
          input: { format: { type: "pcm", rate: 16000 } },
          output: {
            format: { type: "pcm_s16le", rate: 24000 },
            voice: ctx.init.preferences.value.voice,
            speed: 0,
            loudness: 0,
          },
        },
      },
    });
  });

  upstream.on("message", (data) => {
    if (ctx.isClosing()) return;
    try {
      const e = JSON.parse(data.toString());
      const itemId = typeof e.item_id === "string" ? e.item_id : "";
      const transcript = () =>
        [e.text, e.transcript, e.delta, e.results?.[0]?.text].find(
          (value) => typeof value === "string",
        ) ?? "";

      if (
        e.type?.startsWith("response.") &&
        e.type !== "response.done" &&
        blocked.has(e.response_id)
      ) {
        return;
      }
      if (e.type === "session.created") {
        ready = true;
        for (const audio of pendingAudio) provider(audio);
        pendingAudio.length = 0;
        ctx.send({ type: "ready", epoch, mode: "volcengine" });
      }
      if (e.type === "conversation.item.input_audio_transcription.started") {
        if (textMode) return;
        if (itemId && (itemId === inputItemId || completedInputs.has(itemId)))
          return;
        if (!itemId && inputOpen) return;
        inputItemId = itemId;
        inputTranscript = "";
        inputOpen = true;
        inputFinished = false;
        interrupt(undefined, false);
        ctx.send({
          type: "listening",
          itemId: inputItemId || undefined,
          epoch,
        });
      }
      if (e.type === "conversation.item.input_audio_transcription.delta") {
        if (
          textMode ||
          inputFinished ||
          (itemId && completedInputs.has(itemId)) ||
          (itemId && inputItemId && itemId !== inputItemId)
        ) {
          return;
        }
        if (!inputItemId) inputItemId = itemId;
        inputOpen = true;
        inputTranscript = transcript();
        ctx.send({
          type: "transcript",
          text: inputTranscript,
          itemId: inputItemId,
          epoch,
        });
      }
      if (e.type === "conversation.item.input_audio_transcription.completed") {
        if (textMode) return;
        const key =
          itemId ||
          e.event_id ||
          (inputOpen ? inputItemId : "") ||
          crypto.randomUUID();
        if (
          completedInputs.has(key) ||
          (itemId && inputOpen && inputItemId && itemId !== inputItemId)
        ) {
          return;
        }
        const text = transcript() || inputTranscript;
        if (!text.trim()) return;
        completedInputs.add(key);
        if (completedInputs.size > 512) {
          completedInputs.delete(completedInputs.values().next().value!);
        }
        inputItemId = key;
        inputOpen = false;
        inputFinished = true;
        scripted = false;
        awaitingScript = false;
        if (responseId) blocked.add(responseId);
        responseId = "";
        provider({ type: "response.cancel", event_id: crypto.randomUUID() });
        const id = crypto.randomUUID();
        ctx.send({
          type: "user",
          id,
          itemId: inputItemId,
          text,
          epoch,
          brain: "companion",
        });
      }
      if (
        e.type === "response.output_audio.started" &&
        awaitingScript &&
        e.response_id &&
        !blocked.has(e.response_id)
      ) {
        awaitingScript = false;
        scripted = true;
        responseId = e.response_id;
        ctx.send({ type: "responding", epoch });
      }
      if (
        e.type === "response.output_audio.delta" &&
        scripted &&
        e.response_id === responseId &&
        !blocked.has(e.response_id)
      ) {
        ctx.send({ type: "audio", audio: e.delta, epoch });
      }
      if (
        e.type === "response.output_audio.done" &&
        scripted &&
        e.response_id === responseId &&
        !blocked.has(e.response_id)
      ) {
        scripted = false;
        ctx.send({ type: "audio_done", epoch });
      }
      if (e.type === "response.done") {
        ctx.send({ type: "usage", usage: e.usage ?? null });
      }
      if (e.type === "session.closed") {
        upstream.close();
        if (!ctx.isClosing()) ctx.closeDownstream(1012, "Session ended");
      }
      if (e.type === "error") {
        ctx.send({ type: "error", code: "voice_provider_error" });
        const code = String(e.error?.code ?? e.status_code ?? e.code ?? "");
        ctx.closeDownstream(
          /^4|auth|invalid/i.test(code) ? 1008 : 1011,
          "Voice service error",
        );
      }
    } catch {
      ctx.send({ type: "error", code: "invalid_provider_event" });
    }
  });

  upstream.on("error", () => {
    ctx.send({ type: "error", code: "voice_connection_failed" });
    ctx.closeDownstream(1011);
  });
  upstream.on("close", () => {
    if (!ctx.isClosing()) ctx.closeDownstream(1012, "Reconnect voice");
  });

  return {
    mode: "volcengine",
    isReady: () => ready,
    sendAudio(audio: string) {
      if (textMode) return;
      const chunk = { type: "input_audio_buffer.append", audio };
      if (ready) provider(chunk);
      else if (pendingAudio.length < 100) pendingAudio.push(chunk);
    },
    speakBegin() {
      interrupt();
      inputOpen = false;
      textMode = true;
      speechId = crypto.randomUUID();
    },
    speakAppend(text: string) {
      if (!textMode) return;
      provider({
        type: "speech_text_buffer.append",
        speech_id: speechId,
        text,
      });
    },
    speakEnd() {
      if (!textMode) return;
      awaitingScript = true;
      scripted = false;
      provider({
        type: "speech_text_buffer.commit",
        speech_id: speechId,
        text: "",
      });
      textMode = false;
    },
    speakCancel() {
      textMode = false;
    },
    interrupt(requestId?: string) {
      interrupt(requestId, true);
    },
    updateCapabilities() {},
    updatePendingAction() {},
    playbackDone(doneEpoch: number) {
      if (doneEpoch !== epoch) return;
      lastAssistantId = "";
      refreshAtBoundary();
    },
    close() {
      for (const request of toolRequests) request.abort();
      toolRequests.clear();
      finishAssistant(true);
      if (lastAssistantId) {
        const id = lastAssistantId;
        lastAssistantId = "";
        ctx.enqueue(async () => {
          await ctx.bridge({ kind: "interrupted", id });
        });
      }
      if (upstream.readyState === WebSocket.OPEN) {
        provider({ type: "session.close", event_id: crypto.randomUUID() });
        setTimeout(() => upstream.terminate(), 1500).unref();
      } else {
        upstream.terminate();
      }
    },
  };
}
