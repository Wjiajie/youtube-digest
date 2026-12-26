import http from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import {
  openTicket,
  bridgeSignature,
} from "../../web/src/lib/companion/ticket.ts";
import {
  isVoiceProviderConfigured,
  resolveVoiceProvider,
  type VoiceProviderSession,
} from "./provider.ts";
import { createVolcengineSession } from "./volcengine-provider.ts";
import { createGeminiLiveSession } from "./gemini-live-provider.ts";

const secret = process.env.COMPANION_GATEWAY_SECRET ?? "";
const providerKind = resolveVoiceProvider();
const webOrigin = process.env.COMPANION_WEB_ORIGIN ?? "http://127.0.0.1:3000";
const port = Number(process.env.COMPANION_GATEWAY_PORT ?? 3191);
const used = new Map<string, number>();

const configured = isVoiceProviderConfigured(providerKind);

const server = http.createServer((_, res) => {
  res.writeHead(200, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(
    JSON.stringify({
      service: "blueprint-voice-gateway",
      provider: providerKind,
      configured,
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
  let session: VoiceProviderSession | null = null;
  let authenticated = false;
  let ticket = "";
  let closing = false;
  let bridgeQueue = Promise.resolve();
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const send = (value: unknown) => {
    if (downstream.readyState === WebSocket.OPEN) {
      downstream.send(JSON.stringify(value));
    }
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
    const timeoutMs =
      event.kind === "tool" ||
      event.kind === "checkpoint" ||
      event.kind === "delegate"
        ? 85_000
        : 12_000;
    const res = await fetch(`${webOrigin}/api/companion`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-companion-signature": bridgeSignature(body, secret),
      },
      body,
      signal: AbortSignal.any([
        AbortSignal.timeout(timeoutMs),
        ...(signal ? [signal] : []),
      ]),
    });
    const result = (await res.json()) as any;
    if (!res.ok || !result.ok) {
      throw new Error(result.code ?? "bridge_unavailable");
    }
    return result;
  };

  function enqueue(work: () => Promise<void>) {
    bridgeQueue = bridgeQueue
      .then(work)
      .catch(() =>
        send({ type: "error", code: "storage_or_tool_unavailable" }),
      );
  }

  function close() {
    if (closing) return;
    closing = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    session?.close();
    session = null;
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
          !configured
        ) {
          throw new Error("not_configured");
        }
        const now = Date.now();
        const claim = openTicket(event.ticket, secret, now);
        for (const [nonce, expires] of used) {
          if (expires < now) used.delete(nonce);
        }
        if (
          claim.origin !== req.headers.origin ||
          claim.origin !== webOrigin ||
          now - claim.issuedAt > 60_000 ||
          used.has(claim.nonce)
        ) {
          throw new Error("invalid_ticket");
        }
        used.set(claim.nonce, claim.expiresAt);
        ticket = event.ticket;
        authenticated = true;

        later(() => {
          if (!session?.isReady()) {
            send({ type: "error", code: "voice_connection_failed" });
            downstream.close(1011, "Session initialization timed out");
          }
        }, 15000);

        const init = await bridge({ kind: "initialize" });
        if (closing) return;

        const providerCtx = {
          send,
          bridge,
          enqueue,
          later,
          closeDownstream: (code?: number, reason?: string) =>
            downstream.close(code, reason),
          isClosing: () => closing,
          init,
          capabilities: event.capabilities ?? null,
          pendingActionId: null,
        };

        if (providerKind === "gemini-live") {
          session = createGeminiLiveSession(
            providerCtx,
            process.env.GEMINI_API_KEY!.trim(),
          );
        } else if (providerKind === "volcengine") {
          session = createVolcengineSession(
            providerCtx,
            process.env.VOLC_SPEECH_API_KEY!.trim(),
          );
        } else {
          throw new Error("not_configured");
        }

        later(
          () => downstream.close(1012, "Refresh authenticated session"),
          Math.max(1000, claim.expiresAt - Date.now() - 5000),
        );
        return;
      }

      if (!session) return;

      if (event.type === "audio") {
        if (typeof event.audio !== "string" || event.audio.length > 1800) {
          throw new Error("invalid_audio");
        }
        session.sendAudio(event.audio);
      } else if (
        event.type === "user_text" &&
        typeof event.text === "string" &&
        event.text.length <= 8000
      ) {
        session.sendTextTurn?.(event.text);
      } else if (event.type === "avatar_capabilities") {
        session.updateCapabilities(event.capabilities ?? null);
      } else if (event.type === "pending_action") {
        session.updatePendingAction(
          typeof event.id === "string" ? event.id : null,
        );
      } else if (event.type === "interrupt") {
        session.interrupt(
          typeof event.requestId === "string"
            ? event.requestId.slice(0, 100)
            : undefined,
        );
      } else if (
        event.type === "playback_done" &&
        Number.isInteger(event.epoch)
      ) {
        session.playbackDone(event.epoch);
      } else if (event.type === "text_begin") {
        session.speakBegin?.();
      } else if (event.type === "text_cancel") {
        session.speakCancel?.();
      } else if (
        event.type === "speak_append" &&
        typeof event.text === "string" &&
        event.text.length <= 16000
      ) {
        session.speakAppend?.(event.text);
      } else if (event.type === "text_end") {
        session.speakEnd?.();
      } else if (event.type === "stop") {
        close();
        later(() => downstream.close(), 1500);
      }
    } catch {
      send({
        type: "error",
        code: !authenticated
          ? "voice_authentication_failed"
          : !session?.isReady()
            ? "voice_connection_failed"
            : "invalid_client_event",
      });
      if (!authenticated) downstream.close(1008);
      else if (!session?.isReady()) downstream.close(1011);
    }
  });
});

server.listen(port, "127.0.0.1", () =>
  console.log(
    `Blueprint voice gateway: http://127.0.0.1:${port} (provider: ${providerKind}, configured: ${configured})`,
  ),
);
