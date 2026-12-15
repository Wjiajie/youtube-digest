import http from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import {
  openTicket,
  bridgeSignature,
} from "../../web/src/lib/companion/ticket.ts";
import { contextBytes } from "../../web/src/lib/companion/context-budget.ts";

const secret = process.env.COMPANION_GATEWAY_SECRET ?? "",
  apiKey = process.env.VOLC_SPEECH_API_KEY;
const webOrigin = process.env.COMPANION_WEB_ORIGIN ?? "http://127.0.0.1:3000";
const port = Number(process.env.COMPANION_GATEWAY_PORT ?? 3191);
const used = new Map<string, number>();
const server = http.createServer((_, res) => {
  res.writeHead(200, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(
    JSON.stringify({
      service: "blueprint-voice-gateway",
      configured: !!apiKey && secret.length === 64,
    }),
  );
});
const wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });
server.on("upgrade", (req, socket, head) => {
  if (req.url !== "/" || req.headers.origin !== webOrigin) {
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
});
wss.on("connection", (downstream, req) => {
  let upstream: WebSocket | undefined,
    authenticated = false,
    ticket = "",
    closing = false,
    epoch = 0,
    responseId = "",
    assistant = "",
    assistantId = "",
    lastAssistantId = "",
    textMode = false,
    speechId = "",
    inputItemId = "",
    inputTranscript = "",
    inputOpen = false,
    inputFinished = false;
  let contextUsed = 0, refreshDue = false, refreshing = false;
  let bridgeQueue = Promise.resolve(),
    ready = false;
  let confirmationPending = false;
  // The speech provider only transcribes and reads text. Its own replies,
  // tool calls and audio stay dropped until the companion script's playback
  // has started.
  let scripted = false;
  let awaitingScript = false;
  const blocked = new Set<string>(),
    completedInputs = new Set<string>(),
    timers = new Set<ReturnType<typeof setTimeout>>();
  const toolRequests = new Set<AbortController>();
  const pendingAudio: Array<Record<string, unknown>> = [];
  const send = (value: unknown) => {
    if (downstream.readyState === WebSocket.OPEN)
      downstream.send(JSON.stringify(value));
  };
  const accountContext = (text: string) => {
    contextUsed += contextBytes(text);
    if (contextUsed >= 40000) refreshDue = true;
  };
  const provider = (value: unknown) => {
    const event = value as Record<string, any>;
    if (event.type === "session.create") accountContext(JSON.stringify(event.session));
    if (event.type === "conversation.item.create") accountContext(JSON.stringify(event.items));
    if (upstream?.readyState === WebSocket.OPEN)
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
  };
  const later = (fn: () => void, ms: number) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      fn();
    }, ms);
    timers.add(timer);
    return timer;
  };
  const bridge = async (
    event: Record<string, unknown>,
    signal?: AbortSignal,
  ) => {
    const body = JSON.stringify({ operation: "bridge", ticket, event });
    const res = await fetch(`${webOrigin}/api/companion`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-companion-signature": bridgeSignature(body, secret),
      },
      body,
      signal: AbortSignal.any([
        AbortSignal.timeout(event.kind === "tool" ? 85_000 : event.kind === "checkpoint" ? 85_000 : 12_000),
        ...(signal ? [signal] : []),
      ]),
    });
    const result = (await res.json()) as any;
    if (!res.ok || !result.ok)
      throw new Error(result.code ?? "bridge_unavailable");
    return result;
  };
  function enqueue(work: () => Promise<void>) {
    bridgeQueue = bridgeQueue
      .then(work)
      .catch(() =>
        send({ type: "error", code: "storage_or_tool_unavailable" }),
      );
  }
  function refreshAtBoundary() {
    if (!refreshDue || refreshing || inputOpen || textMode || confirmationPending || toolRequests.size) return;
    const boundaryEpoch = epoch;
    refreshing = true;
    enqueue(async () => {
      try {
        // Finish the durable summary before rehydrating a fresh provider
        // context. A new user turn postpones renewal until its own boundary.
        await bridge({ kind: "checkpoint" });
      } catch {
        // The archive/recent window is still usable if summarization failed.
      } finally {
        refreshing = false;
      }
      if (!closing && boundaryEpoch === epoch && !inputOpen && !textMode)
        downstream.close(1012, "Renew bounded voice context");
    });
  }
  function finishAssistant(interrupted = false) {
    if (!assistant.trim()) return;
    const text = assistant,
      id = assistantId || crypto.randomUUID();
    assistant = "";
    assistantId = "";
    lastAssistantId = id;
    enqueue(async () => {
      await bridge({ kind: "assistant", id, text, interrupted });
      send({ type: "refresh" });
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
    // A partial transcript only stops local playback. Cancelling the provider
    // here can cut off a scripted reply; the final transcript cancels any
    // automatic answer before the companion model speaks.
    if (cancelProvider)
      provider({ type: "response.cancel", event_id: crypto.randomUUID() });
    finishAssistant(true);
    if (lastAssistantId) {
      const id = lastAssistantId;
      enqueue(async () => {
        await bridge({ kind: "interrupted", id });
      });
      lastAssistantId = "";
    }
    send({ type: "interrupted", epoch, requestId });
  }
  function close() {
    if (closing) return;
    closing = true;
    for (const request of toolRequests) request.abort();
    toolRequests.clear();
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    finishAssistant(true);
    if (lastAssistantId) {
      const id = lastAssistantId;
      lastAssistantId = "";
      enqueue(async () => {
        await bridge({ kind: "interrupted", id });
      });
    }
    if (upstream?.readyState === WebSocket.OPEN) {
      provider({ type: "session.close", event_id: crypto.randomUUID() });
      setTimeout(() => upstream?.terminate(), 1500).unref();
    } else upstream?.terminate();
  }
  later(() => {
    if (!authenticated) downstream.close(1008, "Authentication required");
  }, 5000);
  downstream.on("close", close);
  downstream.on("error", close);
  downstream.on("message", async (bytes) => {
    if (closing) return;
    try {
      const event = JSON.parse(bytes.toString());
      if (!authenticated) {
        if (
          event.type !== "authenticate" ||
          typeof event.ticket !== "string" ||
          !apiKey
        )
          throw new Error("not_configured");
        const now = Date.now(),
          claim = openTicket(event.ticket, secret, now);
        for (const [nonce, expires] of used)
          if (expires < now) used.delete(nonce);
        if (
          claim.origin !== req.headers.origin ||
          claim.origin !== webOrigin ||
          now - claim.issuedAt > 60_000 ||
          used.has(claim.nonce)
        )
          throw new Error("invalid_ticket");
        used.set(claim.nonce, claim.expiresAt);
        ticket = event.ticket;
        authenticated = true;
        later(() => {
          if (!ready) {
            send({ type: "error", code: "voice_connection_failed" });
            downstream.close(1011, "Session initialization timed out");
          }
        }, 15000);
        const init = await bridge({ kind: "initialize" });
        if (closing) return;
        upstream = new WebSocket(
          "wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue",
          { headers: { "X-Api-Key": apiKey }, maxPayload: 4 * 1024 * 1024 },
        );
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
                  voice: init.preferences.value.voice,
                  speed: 0,
                  loudness: 0,
                },
              },
            },
          });
        });
        upstream.on("message", (data) => {
          if (closing) return;
          try {
            const e = JSON.parse(data.toString());
            const itemId = typeof e.item_id === "string" ? e.item_id : "";
            const transcript = () =>
              [e.text, e.transcript, e.delta, e.results?.[0]?.text].find(
                (value) => typeof value === "string",
              ) ?? "";
            // A cancelled response may still deliver queued text, audio or
            // tool events. None of them belongs to a later user's message.
            if (e.type?.startsWith("response.") &&
              e.type !== "response.done" && blocked.has(e.response_id)) return;
            if (e.type === "session.created") {
              ready = true;
              for (const audio of pendingAudio) provider(audio);
              pendingAudio.length = 0;
              send({ type: "ready", epoch });
            }
            if (
              e.type === "conversation.item.input_audio_transcription.started"
            ) {
              if (textMode) return;
              if (itemId &&
                (itemId === inputItemId || completedInputs.has(itemId))) return;
              if (!itemId && inputOpen) return;
              inputItemId = itemId;
              inputTranscript = "";
              inputOpen = true;
              inputFinished = false;
              interrupt(undefined, false);
              send({ type: "listening", itemId: inputItemId || undefined, epoch });
            }
            if (e.type === "conversation.item.input_audio_transcription.delta") {
              if (textMode || inputFinished ||
                (itemId && completedInputs.has(itemId)) ||
                (itemId && inputItemId && itemId !== inputItemId)) return;
              if (!inputItemId) inputItemId = itemId;
              inputOpen = true;
              inputTranscript = transcript();
              // Seeduplex ASR hypotheses replace the current question (the
              // official Web demo uses setQuestion even for *.delta).
              send({
                type: "transcript",
                text: inputTranscript,
                itemId: inputItemId,
                epoch,
              });
            }
            if (
              e.type === "conversation.item.input_audio_transcription.completed"
            ) {
              if (textMode) return;
              const key = itemId || e.event_id ||
                (inputOpen ? inputItemId : "") || crypto.randomUUID();
              if (completedInputs.has(key) ||
                (itemId && inputOpen && inputItemId && itemId !== inputItemId)) return;
              const text = transcript() || inputTranscript;
              if (!text.trim()) return;
              completedInputs.add(key);
              if (completedInputs.size > 512)
                completedInputs.delete(completedInputs.values().next().value!);
              inputItemId = key;
              inputOpen = false;
              inputFinished = true;
              // The speech model must not answer this turn. The browser asks
              // the companion model, then reads that text back through TTS.
              scripted = false;
              awaitingScript = false;
              if (responseId) blocked.add(responseId);
              responseId = "";
              provider({ type: "response.cancel", event_id: crypto.randomUUID() });
              const id = crypto.randomUUID();
              send({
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
              send({ type: "responding", epoch });
            }
            if (
              e.type === "response.output_audio.delta" &&
              scripted &&
              e.response_id === responseId &&
              !blocked.has(e.response_id)
            )
              send({ type: "audio", audio: e.delta, epoch });
            if (
              e.type === "response.output_audio.done" &&
              scripted &&
              e.response_id === responseId &&
              !blocked.has(e.response_id)
            ) {
              scripted = false;
              send({ type: "audio_done", epoch });
            }
            if (e.type === "response.done")
              send({ type: "usage", usage: e.usage ?? null });
            if (e.type === "session.closed") {
              upstream?.close();
              if (!closing) downstream.close(1012, "Session ended");
            }
            if (e.type === "error") {
              send({ type: "error", code: "voice_provider_error" });
              const code = String(
                e.error?.code ?? e.status_code ?? e.code ?? "",
              );
              downstream.close(
                /^4|auth|invalid/i.test(code) ? 1008 : 1011,
                "Voice service error",
              );
            }
          } catch {
            send({ type: "error", code: "invalid_provider_event" });
          }
        });
        upstream.on("error", () => {
          send({ type: "error", code: "voice_connection_failed" });
          downstream.close(1011);
        });
        upstream.on("close", () => {
          if (!closing) downstream.close(1012, "Reconnect voice");
        });
        later(
          () => downstream.close(1012, "Refresh authenticated session"),
          Math.max(1000, claim.expiresAt - Date.now() - 5000),
        );
        return;
      }
      if (event.type === "audio" && !textMode) {
        if (typeof event.audio !== "string" || event.audio.length > 1800)
          throw new Error("invalid_audio");
        const chunk = { type: "input_audio_buffer.append", audio: event.audio };
        if (ready) provider(chunk);
        else if (pendingAudio.length < 100) pendingAudio.push(chunk);
      } else if (event.type === "interrupt")
        interrupt(
          typeof event.requestId === "string"
            ? event.requestId.slice(0, 100)
            : undefined,
        );
      else if (event.type === "playback_done" && event.epoch === epoch) {
        lastAssistantId = "";
        refreshAtBoundary();
      }
      else if (event.type === "text_begin") {
        interrupt();
        inputOpen = false;
        textMode = true;
        speechId = crypto.randomUUID();
      } else if (event.type === "text_cancel" && textMode) {
        textMode = false;
      } else if (
        event.type === "speak_append" &&
        textMode &&
        typeof event.text === "string" &&
        event.text.length <= 16000
      )
        provider({
          type: "speech_text_buffer.append",
          speech_id: speechId,
          text: event.text,
        });
      else if (event.type === "text_end" && textMode) {
        // Playback belongs only to the response that starts after this commit.
        // The companion model already stored the turn, so the speech session
        // does not receive another copy of the dialogue.
        awaitingScript = true;
        scripted = false;
        provider({
          type: "speech_text_buffer.commit",
          speech_id: speechId,
          text: "",
        });
        textMode = false;
      } else if (event.type === "stop") {
        close();
        later(() => downstream.close(), 1500);
      }
    } catch {
      send({
        type: "error",
        code: !authenticated
          ? "voice_authentication_failed"
          : !ready
            ? "voice_connection_failed"
            : "invalid_client_event",
      });
      if (!authenticated) downstream.close(1008);
      else if (!ready) downstream.close(1011);
    }
  });
});
server.listen(port, "127.0.0.1", () =>
  console.log(
    `Blueprint voice gateway: http://127.0.0.1:${port} (configured: ${!!apiKey && secret.length === 64})`,
  ),
);
