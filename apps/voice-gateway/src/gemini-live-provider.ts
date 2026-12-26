import type {
  VoiceProviderContext,
  VoiceProviderSession,
} from "./provider.ts";

type CapabilityControl = {
  kind: "expression" | "motion" | "clothing" | "hair" | "raw";
  id: string;
  label: string;
};

type CapabilitySnapshot = {
  revision: string;
  modelId: string;
  controls: CapabilityControl[];
};

const DEFAULT_GEMINI_LIVE_MODEL = "gemini-4-live";
const DEFAULT_GEMINI_VOICE = "Sulafat";

function parseCapabilities(input: unknown): CapabilitySnapshot | null {
  if (!input || typeof input !== "object") return null;
  const candidate = input as Record<string, unknown>;
  if (
    typeof candidate.revision !== "string" ||
    typeof candidate.modelId !== "string" ||
    !Array.isArray(candidate.controls)
  ) {
    return null;
  }
  const controls: CapabilityControl[] = [];
  for (const item of candidate.controls) {
    if (!item || typeof item !== "object") continue;
    const c = item as Record<string, unknown>;
    if (
      typeof c.id === "string" &&
      typeof c.label === "string" &&
      (c.kind === "expression" ||
        c.kind === "motion" ||
        c.kind === "clothing" ||
        c.kind === "hair" ||
        c.kind === "raw")
    ) {
      controls.push({ kind: c.kind, id: c.id, label: c.label });
    }
  }
  return {
    revision: candidate.revision,
    modelId: candidate.modelId,
    controls,
  };
}

function resolveGeminiVoice(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_GEMINI_VOICE;
  const trimmed = raw.trim();
  if (!trimmed || /_bigtts$/i.test(trimmed)) return DEFAULT_GEMINI_VOICE;
  return trimmed;
}

function buildSystemInstruction(caps: CapabilitySnapshot | null): string {
  const appearance = (caps?.controls ?? []).filter((c) =>
    ["clothing", "hair", "raw"].includes(c.kind),
  );
  const appearanceHint = appearance.length
    ? `仅当用户明确要求换装或外观调整时调用 avatar_control，可用控制项：${JSON.stringify(appearance)}。`
    : "当前没有可调整的外观控制项，不要声称改变了服装或外观。";

  return [
    "你是蓝图中用户的 2D 虚拟管家，用温和、自然、简洁的中文口语交谈（每次通常 1 到 3 句，不要朗读 Markdown、星号、链接或 UUID）。",
    "每轮语音回复（包括闲聊与整理代理结果后播报）都应同步调用一次 perform 选择契合情绪的表情与动作，绝不朗读动作名：问候或告别用 happy+wave，赞同/确认/讲解用 relaxed 或 happy+nod，查询或思考中用 neutral+think，意外惊喜用 surprised+stand，安慰倾听用 relaxed+nod，受挫用 sad+idle。",
    "凡涉及查看或创建目标、制定或查询学习计划、记录或完成学习进度、以及确认/取消待确认卡片（如用户说“确认保存”），必须调用 delegate_agent 把用户完整请求交给后台主大脑处理；调用前先用一句简短自然的过渡语安抚用户（例如“好呀，我帮你查一下”），绝不自行编造目标、进度或声称已保存。",
    "收到 delegate_agent 返回结果后，将其整理为 1 到 3 句自然口语说出来：只有 confirmed 为 true 时才能说已保存；如果返回包含待确认卡片（hasPendingAction 为 true），提醒用户在屏幕上查看并点击确认或说“确认保存”。",
    appearanceHint,
  ].join("\n");
}

function buildTools(caps: CapabilitySnapshot | null) {
  const declarations: Array<Record<string, unknown>> = [
    {
      name: "delegate_agent",
      description:
        "把用户关于目标查询、创建目标草案、制定/查询计划、记录学习进度或确认待保存提案的请求委托给后台主大脑执行，并返回结构化结果供口语整理播报。",
      behavior: "NON_BLOCKING",
      parameters: {
        type: "OBJECT",
        properties: {
          request: {
            type: "STRING",
            description: "用户的完整中文意图或指令原文",
          },
        },
        required: ["request"],
      },
    },
  ];

  const hasPerform = (caps?.controls ?? []).some(
    (c) => c.kind === "expression" || c.kind === "motion",
  );
  if (hasPerform) {
    declarations.push({
      name: "perform",
      description:
        "控制 2D 虚拟管家的表情与动作。每轮回复前配合情绪调用一次，不要复述舞台动作。expression 可选 neutral/happy/relaxed/sad/surprised/angry；motion 可选 idle/wave/stand/nod/think。",
      behavior: "NON_BLOCKING",
      parameters: {
        type: "OBJECT",
        properties: {
          expression: {
            type: "STRING",
            enum: ["neutral", "happy", "relaxed", "sad", "surprised", "angry"],
          },
          motion: {
            type: "STRING",
            enum: ["idle", "wave", "stand", "nod", "think"],
          },
        },
        required: ["expression", "motion"],
      },
    });
  }

  const appearance = (caps?.controls ?? []).filter((c) =>
    ["clothing", "hair", "raw"].includes(c.kind),
  );
  if (appearance.length) {
    declarations.push({
      name: "avatar_control",
      description:
        "仅在用户明确要求换装或外观调整时调用。服装传 value_bool（布尔值），其他传 value_num（0 到 1）。",
      behavior: "NON_BLOCKING",
      parameters: {
        type: "OBJECT",
        properties: {
          kind: { type: "STRING", enum: ["clothing", "hair", "raw"] },
          id: { type: "STRING" },
          value_bool: { type: "BOOLEAN" },
          value_num: { type: "NUMBER" },
        },
        required: ["kind", "id"],
      },
    });
  }

  return [{ functionDeclarations: declarations }];
}

async function decodeMessageData(data: unknown): Promise<string> {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf8");
  }
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString(
      "utf8",
    );
  }
  if (data && typeof (data as Blob).arrayBuffer === "function") {
    return Buffer.from(await (data as Blob).arrayBuffer()).toString("utf8");
  }
  return String(data ?? "");
}

/**
 * Gemini 4 Live Mode B provider:
 * - Uses Node 26 native globalThis.WebSocket (honors --use-env-proxy / HTTPS_PROXY).
 * - Runs `gemini-4-live` with `thinkingLevel: "LOW"` and `NON_BLOCKING` tools.
 * - Delegates goal/plan/progress/confirmation tasks to the Companion main brain
 *   via signed `bridge({ kind: "delegate" })` and speaks natural reformulations.
 */
export function createGeminiLiveSession(
  ctx: VoiceProviderContext,
  apiKey: string,
): VoiceProviderSession {
  const model =
    process.env.GEMINI_LIVE_MODEL?.trim() || DEFAULT_GEMINI_LIVE_MODEL;
  const voice = resolveGeminiVoice(ctx.init?.preferences?.value?.voice);

  let capabilities = parseCapabilities(ctx.capabilities);
  let pendingActionId = ctx.pendingActionId;
  let ws: WebSocket | null = null;
  let epoch = 0;
  let ready = false;
  let closed = false;
  let resuming = false;
  let resumeHandle: string | null = null;
  let userTranscript = "";
  let assistantTranscript = "";
  let listeningSent = false;
  let delegatedThisTurn = false;
  let interactionInProgress = false;

  const pendingAudio: string[] = [];
  const pendingTexts: string[] = [];
  const inFlightDelegates = new Map<string, AbortController>();

  const sendUpstream = (payload: Record<string, unknown>) => {
    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify(payload));
    }
  };

  const abortDelegates = () => {
    for (const ac of inFlightDelegates.values()) ac.abort();
    inFlightDelegates.clear();
  };

  const resetTurnState = () => {
    userTranscript = "";
    assistantTranscript = "";
    listeningSent = false;
    delegatedThisTurn = false;
    interactionInProgress = false;
  };

  const emitPerformCues = (args: Record<string, unknown>) => {
    if (!capabilities) return false;
    const expr = typeof args.expression === "string" ? args.expression : "relaxed";
    const motion = typeof args.motion === "string" ? args.motion : "idle";
    let matched = false;
    if (
      capabilities.controls.some(
        (c) => c.kind === "expression" && c.id === expr,
      )
    ) {
      ctx.send({
        type: "cue",
        epoch,
        cue: {
          revision: capabilities.revision,
          kind: "expression",
          id: expr,
          value: expr === "neutral" ? 0 : 0.78,
          duration: 6,
        },
      });
      matched = true;
    }
    if (
      capabilities.controls.some((c) => c.kind === "motion" && c.id === motion)
    ) {
      ctx.send({
        type: "cue",
        epoch,
        cue: {
          revision: capabilities.revision,
          kind: "motion",
          id: motion,
        },
      });
      matched = true;
    }
    return matched;
  };

  const emitAppearanceCue = (args: Record<string, unknown>) => {
    if (!capabilities) return false;
    const kind = args.kind;
    const id = args.id;
    if (
      (kind !== "clothing" && kind !== "hair" && kind !== "raw") ||
      typeof id !== "string"
    ) {
      return false;
    }
    if (!capabilities.controls.some((c) => c.kind === kind && c.id === id)) {
      return false;
    }
    const value =
      kind === "clothing"
        ? typeof args.value_bool === "boolean"
          ? args.value_bool
          : undefined
        : typeof args.value_num === "number" &&
            Number.isFinite(args.value_num) &&
            args.value_num >= 0 &&
            args.value_num <= 1
          ? args.value_num
          : undefined;
    if (value === undefined) return false;
    ctx.send({
      type: "cue",
      epoch,
      cue: { revision: capabilities.revision, kind, id, value },
    });
    return true;
  };

  const handleToolCalls = (functionCalls: Array<Record<string, any>>) => {
    for (const fc of functionCalls) {
      const id = String(fc.id ?? crypto.randomUUID());
      const name = String(fc.name ?? "");
      console.info(`[gemini-live] toolCall name=${name}`);
      const args =
        fc.args && typeof fc.args === "object"
          ? (fc.args as Record<string, unknown>)
          : {};

      if (name === "perform") {
        const applied = emitPerformCues(args);
        sendUpstream({
          toolResponse: {
            functionResponses: [{ id, name, response: { ok: applied } }],
          },
        });
        continue;
      }

      if (name === "avatar_control") {
        const applied = emitAppearanceCue(args);
        sendUpstream({
          toolResponse: {
            functionResponses: [{ id, name, response: { ok: applied } }],
          },
        });
        continue;
      }

      if (name === "delegate_agent") {
        delegatedThisTurn = true;
        const turnEpoch = epoch;
        const requestText =
          (typeof args.request === "string" && args.request.trim()) ||
          userTranscript.trim();
        if (!requestText) {
          sendUpstream({
            toolResponse: {
              functionResponses: [
                { id, name, response: { ok: false, error: "empty_request" } },
              ],
            },
          });
          continue;
        }
        const ac = new AbortController();
        inFlightDelegates.set(id, ac);
        ctx.send({ type: "responding", epoch });
        const started = Date.now();

        void ctx
          .bridge(
            {
              kind: "delegate",
              id: crypto.randomUUID(),
              text: requestText,
              capabilities,
              actionId: pendingActionId,
            },
            ac.signal,
          )
          .then((result) => {
            inFlightDelegates.delete(id);
            if (closed || ctx.isClosing() || ac.signal.aborted || turnEpoch !== epoch) {
              return;
            }
            const ms = Date.now() - started;
            console.info(`[gemini-live] delegate_agent ok ms=${ms}`);
            ctx.send({ type: "tool_metric", ms });
            if (Array.isArray(result.cues)) {
              for (const cue of result.cues) {
                ctx.send({ type: "cue", cue, epoch });
              }
            }
            ctx.send({ type: "refresh" });
            const hasPendingAction = Array.isArray(result.actions)
              ? result.actions.some((a: any) => a?.status === "pending")
              : false;
            sendUpstream({
              toolResponse: {
                functionResponses: [
                  {
                    id,
                    name,
                    response: {
                      ok: true,
                      confirmed: !!result.confirmed,
                      reply: typeof result.text === "string" ? result.text : "",
                      hasPendingAction,
                    },
                  },
                ],
              },
            });
          })
          .catch((err) => {
            inFlightDelegates.delete(id);
            if (closed || ctx.isClosing() || ac.signal.aborted || turnEpoch !== epoch) {
              return;
            }
            console.warn(
              `[gemini-live] delegate_agent failed: ${err instanceof Error ? err.message : "unknown"}`,
            );
            sendUpstream({
              toolResponse: {
                functionResponses: [
                  {
                    id,
                    name,
                    response: { ok: false, error: "delegate_unavailable" },
                  },
                ],
              },
            });
          });
        continue;
      }

      sendUpstream({
        toolResponse: {
          functionResponses: [
            { id, name, response: { ok: false, error: "unknown_tool" } },
          ],
        },
      });
    }
  };

  const finalizeIdleTurn = () => {
    ctx.send({ type: "audio_done", epoch });
    const uText = userTranscript.trim();
    const aText = assistantTranscript.trim();
    const shouldPersist = !delegatedThisTurn && (uText.length > 0 || aText.length > 0);
    resetTurnState();
    if (shouldPersist) {
      ctx.enqueue(async () => {
        await ctx.bridge({
          kind: "turn",
          userId: crypto.randomUUID(),
          userText: uText || undefined,
          assistantId: crypto.randomUUID(),
          assistantText: aText || undefined,
          interrupted: false,
        });
        ctx.send({ type: "refresh" });
      });
    }
    if (resuming && resumeHandle && !closed && !ctx.isClosing()) {
      resuming = false;
      reconnectUpstream();
    }
  };

  const connectUpstream = () => {
    const WsCtor = globalThis.WebSocket;
    if (typeof WsCtor !== "function") {
      ctx.send({ type: "error", code: "voice_connection_failed" });
      ctx.closeDownstream(1011, "WebSocket runtime unavailable");
      return;
    }
    const url = `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(apiKey)}`;
    const socket = new WsCtor(url);
    ws = socket;

    socket.onopen = () => {
      if (closed || socket !== ws) return;
      sendUpstream({
        setup: {
          model: `models/${model}`,
          generationConfig: {
            responseModalities: ["AUDIO"],
            thinkingConfig: { thinkingLevel: "LOW" },
            speechConfig: {
              voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } },
            },
          },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          contextWindowCompression: { slidingWindow: {} },
          sessionResumption: resumeHandle ? { handle: resumeHandle } : {},
          systemInstruction: {
            parts: [{ text: buildSystemInstruction(capabilities) }],
          },
          tools: buildTools(capabilities),
        },
      });
    };

    socket.onmessage = (ev: MessageEvent) => {
      if (closed || ctx.isClosing() || socket !== ws) return;
      void decodeMessageData(ev.data)
        .then((raw) => {
          if (closed || ctx.isClosing() || socket !== ws) return;
          const msg = JSON.parse(raw) as Record<string, any>;

          if (msg.setupComplete) {
            const firstReady = !ready;
            ready = true;
            for (const chunk of pendingAudio) {
              sendUpstream({
                realtimeInput: {
                  audio: { data: chunk, mimeType: "audio/pcm;rate=16000" },
                },
              });
            }
            pendingAudio.length = 0;
            for (const text of pendingTexts) {
              sendUpstream({ realtimeInput: { text } });
            }
            pendingTexts.length = 0;
            if (firstReady) {
              console.info(`[gemini-live] ready model=${model} voice=${voice}`);
              ctx.send({ type: "ready", epoch, mode: "live" });
            }
          }

          if (typeof msg.sessionResumptionUpdate?.newHandle === "string") {
            resumeHandle = msg.sessionResumptionUpdate.newHandle;
          }

          if (msg.goAway) {
            resuming = true;
            if (!interactionInProgress && inFlightDelegates.size === 0 && resumeHandle) {
              resuming = false;
              reconnectUpstream();
              return;
            }
          }

          if (Array.isArray(msg.toolCall?.functionCalls)) {
            handleToolCalls(msg.toolCall.functionCalls);
          }

          if (Array.isArray(msg.toolCallCancellation?.ids)) {
            for (const cancelId of msg.toolCallCancellation.ids) {
              const ac = inFlightDelegates.get(String(cancelId));
              if (ac) {
                ac.abort();
                inFlightDelegates.delete(String(cancelId));
              }
            }
          }

          const sc = msg.serverContent;
          if (!sc) return;

          if (sc.interrupted === true) {
            abortDelegates();
            epoch++;
            assistantTranscript = "";
            interactionInProgress = false;
            ctx.send({ type: "interrupted", epoch });
          }

          if (typeof sc.inputTranscription?.text === "string" && sc.inputTranscription.text) {
            if (!listeningSent) {
              listeningSent = true;
              ctx.send({ type: "listening", epoch });
            }
            userTranscript += sc.inputTranscription.text;
            ctx.send({ type: "transcript", text: userTranscript, epoch });
          }

          if (Array.isArray(sc.modelTurn?.parts)) {
            for (const part of sc.modelTurn.parts) {
              if (part?.inlineData?.data) {
                ctx.send({ type: "audio", audio: part.inlineData.data, epoch });
              }
            }
          }

          if (typeof sc.outputTranscription?.text === "string" && sc.outputTranscription.text) {
            assistantTranscript += sc.outputTranscription.text;
            ctx.send({ type: "delta", text: sc.outputTranscription.text, epoch });
          }

          if (sc.interactionStatus === "IN_PROGRESS") {
            interactionInProgress = true;
            ctx.send({ type: "thinking", epoch });
          }

          if (sc.interactionStatus === "IDLE") {
            finalizeIdleTurn();
          } else if (sc.turnComplete && !interactionInProgress && inFlightDelegates.size === 0) {
            // Fallback if a model/fixture emits turnComplete without interactionStatus.
            finalizeIdleTurn();
          }
        })
        .catch(() => {
          ctx.send({ type: "error", code: "invalid_provider_event" });
        });
    };

    socket.onerror = () => {
      if (closed || socket !== ws) return;
      console.warn("[gemini-live] upstream websocket error");
      ctx.send({ type: "error", code: "voice_connection_failed" });
      ctx.closeDownstream(1011, "Gemini Live connection error");
    };

    socket.onclose = (ev: CloseEvent) => {
      if (closed || socket !== ws) return;
      const code = ev?.code ?? 1006;
      const reason = ev?.reason || "Gemini Live closed";
      console.warn(`[gemini-live] upstream closed code=${code} reason=${reason}`);
      if (code === 1008 && /inactiv/i.test(reason)) {
        ctx.closeDownstream(1000, "Voice idle timeout");
        return;
      }
      if (code === 1007) {
        ctx.send({ type: "error", code: "voice_provider_error" });
        ctx.closeDownstream(4007, "Voice provider protocol error");
        return;
      }
      ctx.closeDownstream(code === 1008 ? 1008 : 1012, reason);
    };
  };

  const reconnectUpstream = () => {
    const old = ws;
    ws = null;
    if (old) {
      try {
        old.close(1000, "Session resumption");
      } catch {}
    }
    connectUpstream();
  };

  connectUpstream();

  return {
    mode: "live",
    isReady: () => ready,
    sendAudio(base64Pcm16k: string) {
      if (closed) return;
      if (ready && ws && ws.readyState === 1) {
        sendUpstream({
          realtimeInput: {
            audio: { data: base64Pcm16k, mimeType: "audio/pcm;rate=16000" },
          },
        });
      } else if (pendingAudio.length < 100) {
        pendingAudio.push(base64Pcm16k);
      }
    },
    sendTextTurn(text: string) {
      if (closed || !text.trim()) return;
      userTranscript = text.trim();
      assistantTranscript = "";
      listeningSent = true;
      delegatedThisTurn = false;
      if (ready && ws && ws.readyState === 1) {
        sendUpstream({ realtimeInput: { text: text.trim() } });
      } else if (pendingTexts.length < 10) {
        pendingTexts.push(text.trim());
      }
    },
    interrupt(requestId?: string) {
      abortDelegates();
      epoch++;
      assistantTranscript = "";
      interactionInProgress = false;
      ctx.send({ type: "interrupted", epoch, requestId });
    },
    updateCapabilities(nextCaps: unknown) {
      const parsed = parseCapabilities(nextCaps);
      if (
        parsed?.revision === capabilities?.revision &&
        parsed?.modelId === capabilities?.modelId
      ) {
        return;
      }
      capabilities = parsed;
      if (ready && ws && ws.readyState === 1) {
        sendUpstream({
          contextUpdate: {
            systemInstruction: {
              parts: [{ text: buildSystemInstruction(capabilities) }],
            },
            tools: { tools: buildTools(capabilities) },
          },
        });
      }
    },
    updatePendingAction(id: string | null) {
      pendingActionId = id;
    },
    playbackDone() {},
    close() {
      if (closed) return;
      closed = true;
      abortDelegates();
      const current = ws;
      ws = null;
      if (current) {
        try {
          current.close(1000, "Client disconnected");
        } catch {}
      }
    },
  };
}
