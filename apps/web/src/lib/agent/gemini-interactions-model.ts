import { GoogleGenAI } from "@google/genai";
import type {
  JSONValue,
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4Content,
  LanguageModelV4FinishReason,
  LanguageModelV4GenerateResult,
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
  LanguageModelV4StreamResult,
  LanguageModelV4ToolResultOutput,
  LanguageModelV4Usage,
  SharedV4ProviderMetadata,
} from "@ai-sdk/provider";

export type GeminiThinkingLevel = "minimal" | "low" | "medium" | "high";

export interface GeminiInteractionsModelOptions {
  apiKey: string;
  modelId: string;
  client?: GoogleGenAI;
  thinkingLevel?: GeminiThinkingLevel;
}

type InteractionStep = Record<string, unknown>;

function stripUnsupportedSchemaKeys(schema: unknown): unknown {
  if (Array.isArray(schema)) {
    return schema.map(stripUnsupportedSchemaKeys);
  }
  if (!schema || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (key === "$schema") continue;
    out[key] = stripUnsupportedSchemaKeys(value);
  }
  return out;
}

function serializeToolOutput(output: LanguageModelV4ToolResultOutput): {
  result: unknown;
  isError: boolean;
} {
  switch (output.type) {
    case "text":
      return { result: output.value, isError: false };
    case "json":
      return { result: output.value, isError: false };
    case "error-text":
      return { result: { ok: false, error: output.value }, isError: true };
    case "error-json":
      return { result: output.value, isError: true };
    case "execution-denied":
      return {
        result: { ok: false, error: output.reason ?? "execution_denied" },
        isError: true,
      };
    case "content":
      return {
        result: output.value
          .map((part) => (part.type === "text" ? part.text : JSON.stringify(part)))
          .join("\n"),
        isError: false,
      };
    default:
      return { result: JSON.stringify(output), isError: false };
  }
}

function parseToolArgs(input: unknown): Record<string, unknown> {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>;
  }
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return { raw: input };
    }
  }
  return {};
}

function convertPrompt(prompt: LanguageModelV4Prompt): {
  systemInstruction: string | undefined;
  steps: InteractionStep[];
} {
  const systemParts: string[] = [];
  const steps: InteractionStep[] = [];

  for (const message of prompt) {
    if (message.role === "system") {
      if (message.content.trim()) systemParts.push(message.content);
      continue;
    }

    if (message.role === "user") {
      const content = message.content
        .map((part) => {
          if (part.type === "text") return { type: "text", text: part.text };
          return null;
        })
        .filter((item): item is { type: string; text: string } => item !== null);
      if (content.length) {
        steps.push({ type: "user_input", content });
      }
      continue;
    }

    if (message.role === "assistant") {
      const textParts: Array<{ type: string; text: string }> = [];
      const flushText = () => {
        if (textParts.length) {
          steps.push({ type: "model_output", content: [...textParts] });
          textParts.length = 0;
        }
      };

      for (const part of message.content) {
        if (part.type === "reasoning") {
          flushText();
          const sig =
            typeof (part.providerOptions?.gemini as Record<string, unknown> | undefined)
              ?.thoughtSignature === "string"
              ? ((part.providerOptions!.gemini as Record<string, unknown>)
                  .thoughtSignature as string)
              : undefined;
          if (sig) {
            steps.push({
              type: "thought",
              signature: sig,
              ...(part.text
                ? { summary: [{ type: "text", text: part.text }] }
                : {}),
            });
          }
        } else if (part.type === "tool-call") {
          flushText();
          steps.push({
            type: "function_call",
            id: part.toolCallId,
            name: part.toolName,
            arguments: parseToolArgs(part.input),
          });
        } else if (part.type === "text" && part.text) {
          textParts.push({ type: "text", text: part.text });
        }
      }
      flushText();
      continue;
    }

    if (message.role === "tool") {
      for (const part of message.content) {
        if (part.type !== "tool-result") continue;
        const { result, isError } = serializeToolOutput(part.output);
        steps.push({
          type: "function_result",
          call_id: part.toolCallId,
          name: part.toolName,
          result,
          ...(isError ? { is_error: true } : {}),
        });
      }
    }
  }

  return {
    systemInstruction: systemParts.length ? systemParts.join("\n\n") : undefined,
    steps,
  };
}

function mapToolChoice(
  toolChoice: LanguageModelV4CallOptions["toolChoice"],
): unknown {
  if (!toolChoice) return undefined;
  switch (toolChoice.type) {
    case "auto":
      return "auto";
    case "none":
      return "none";
    case "required":
      return "any";
    case "tool":
      return {
        allowed_tools: {
          mode: "any",
          tools: [toolChoice.toolName],
        },
      };
    default:
      return undefined;
  }
}

function buildInteractionParams(
  modelId: string,
  options: LanguageModelV4CallOptions,
  defaultThinkingLevel?: GeminiThinkingLevel,
): Record<string, unknown> {
  const { systemInstruction, steps } = convertPrompt(options.prompt);
  const tools = (options.tools ?? [])
    .filter((tool): tool is Extract<typeof tool, { type: "function" }> => tool.type === "function")
    .map((tool) => ({
      type: "function",
      name: tool.name,
      description: tool.description ?? "",
      parameters: stripUnsupportedSchemaKeys(tool.inputSchema),
    }));

  const generationConfig: Record<string, unknown> = {};
  if (typeof options.maxOutputTokens === "number") {
    generationConfig.max_output_tokens = options.maxOutputTokens;
  }
  if (typeof options.temperature === "number") {
    generationConfig.temperature = options.temperature;
  }
  if (typeof options.topP === "number") {
    generationConfig.top_p = options.topP;
  }
  if (options.stopSequences?.length) {
    generationConfig.stop_sequences = options.stopSequences;
  }
  if (defaultThinkingLevel) {
    generationConfig.thinking_level = defaultThinkingLevel;
  }
  const toolChoice = mapToolChoice(options.toolChoice);
  if (toolChoice !== undefined && tools.length > 0) {
    generationConfig.tool_choice = toolChoice;
  }

  const params: Record<string, unknown> = {
    model: modelId,
    input: steps.length ? steps : [{ type: "user_input", content: [{ type: "text", text: "" }] }],
    store: false,
  };
  if (systemInstruction) params.system_instruction = systemInstruction;
  if (tools.length) params.tools = tools;
  if (Object.keys(generationConfig).length) {
    params.generation_config = generationConfig;
  }
  if (options.responseFormat?.type === "json") {
    params.response_format = {
      type: "text",
      mime_type: "application/json",
      ...(options.responseFormat.schema
        ? { schema: stripUnsupportedSchemaKeys(options.responseFormat.schema) }
        : {}),
    };
  }
  return params;
}

function mapUsage(raw: any): LanguageModelV4Usage {
  const inputTotal =
    typeof raw?.total_input_tokens === "number" ? raw.total_input_tokens : undefined;
  const cached =
    typeof raw?.total_cached_tokens === "number" ? raw.total_cached_tokens : undefined;
  const outputTotal =
    typeof raw?.total_output_tokens === "number" ? raw.total_output_tokens : undefined;
  const thoughtTokens =
    typeof raw?.total_thought_tokens === "number" ? raw.total_thought_tokens : undefined;
  return {
    inputTokens: {
      total: inputTotal,
      noCache:
        inputTotal !== undefined && cached !== undefined
          ? Math.max(0, inputTotal - cached)
          : inputTotal,
      cacheRead: cached,
      cacheWrite: undefined,
    },
    outputTokens: {
      total: outputTotal,
      text:
        outputTotal !== undefined && thoughtTokens !== undefined
          ? Math.max(0, outputTotal - thoughtTokens)
          : outputTotal,
      reasoning: thoughtTokens,
    },
    ...(raw && typeof raw === "object" ? { raw: raw as Record<string, JSONValue> } : {}),
  };
}

function mapFinishReason(status: unknown, hasToolCalls: boolean): LanguageModelV4FinishReason {
  if (hasToolCalls || status === "requires_action") {
    return { unified: "tool-calls", raw: typeof status === "string" ? status : "requires_action" };
  }
  if (status === "completed") {
    return { unified: "stop", raw: "completed" };
  }
  if (status === "incomplete") {
    return { unified: "length", raw: "incomplete" };
  }
  if (status === "failed" || status === "cancelled") {
    return { unified: "error", raw: status };
  }
  return { unified: "other", raw: typeof status === "string" ? status : undefined };
}

function thoughtMetadata(signature?: string): SharedV4ProviderMetadata | undefined {
  return signature ? { gemini: { thoughtSignature: signature } } : undefined;
}

/**
 * Unified Vercel AI SDK LanguageModelV4 adapter backed by the official
 * @google/genai v1 Interactions API (stateless `store: false`).
 */
export function createGeminiInteractionsModel(
  config: GeminiInteractionsModelOptions,
): LanguageModelV4 {
  const client = config.client ?? new GoogleGenAI({ apiKey: config.apiKey });

  return {
    specificationVersion: "v4",
    provider: "gemini-interactions",
    modelId: config.modelId,
    supportedUrls: {},

    async doGenerate(
      options: LanguageModelV4CallOptions,
    ): Promise<LanguageModelV4GenerateResult> {
      const params = buildInteractionParams(
        config.modelId,
        options,
        config.thinkingLevel,
      );
      const interaction: any = await (client.interactions as any).create(
        { ...params, stream: false },
        options.abortSignal ? { signal: options.abortSignal } : undefined,
      );

      const content: LanguageModelV4Content[] = [];
      let hasToolCalls = false;

      for (const step of interaction?.steps ?? []) {
        if (step.type === "thought") {
          const text = Array.isArray(step.summary)
            ? step.summary
                .filter((item: any) => item?.type === "text" && typeof item.text === "string")
                .map((item: any) => item.text)
                .join("")
            : "";
          if (text || step.signature) {
            content.push({
              type: "reasoning",
              text,
              providerMetadata: thoughtMetadata(step.signature),
            });
          }
        } else if (step.type === "function_call") {
          hasToolCalls = true;
          content.push({
            type: "tool-call",
            toolCallId: String(step.id ?? crypto.randomUUID()),
            toolName: String(step.name ?? ""),
            input: JSON.stringify(step.arguments ?? {}),
          });
        } else if (step.type === "model_output") {
          const text = Array.isArray(step.content)
            ? step.content
                .filter((item: any) => item?.type === "text" && typeof item.text === "string")
                .map((item: any) => item.text)
                .join("")
            : "";
          if (text) content.push({ type: "text", text });
        }
      }

      if (!content.length && typeof interaction?.output_text === "string" && interaction.output_text) {
        content.push({ type: "text", text: interaction.output_text });
      }

      return {
        content,
        finishReason: mapFinishReason(interaction?.status, hasToolCalls),
        usage: mapUsage(interaction?.usage),
        response: {
          id: typeof interaction?.id === "string" ? interaction.id : undefined,
          modelId: config.modelId,
        },
        warnings: [],
      };
    },

    async doStream(
      options: LanguageModelV4CallOptions,
    ): Promise<LanguageModelV4StreamResult> {
      const params = buildInteractionParams(
        config.modelId,
        options,
        config.thinkingLevel,
      );
      const iterable: AsyncIterable<any> = await (client.interactions as any).create(
        { ...params, stream: true },
        options.abortSignal ? { signal: options.abortSignal } : undefined,
      );

      const stream = new ReadableStream<LanguageModelV4StreamPart>({
        async start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });

          type StepTracker = {
            kind: "text" | "reasoning" | "tool-call" | "other";
            id: string;
            name?: string;
            started: boolean;
            argsText: string;
            initialArgs?: Record<string, unknown>;
            signature: string;
          };

          const trackers = new Map<number, StepTracker>();
          const emittedToolIds = new Set<string>();
          let hasToolCalls = false;
          let finalStatus: unknown = "completed";
          let finalUsage: unknown = undefined;

          try {
            for await (const event of iterable) {
              if (options.abortSignal?.aborted) break;

              if (event.event_type === "interaction.created") {
                controller.enqueue({
                  type: "response-metadata",
                  id: typeof event.interaction?.id === "string" ? event.interaction.id : undefined,
                  modelId: config.modelId,
                });
                continue;
              }

              if (event.event_type === "step.start") {
                const idx = typeof event.index === "number" ? event.index : trackers.size;
                const step = event.step ?? {};
                if (step.type === "model_output") {
                  trackers.set(idx, {
                    kind: "text",
                    id: `text-${idx}`,
                    started: false,
                    argsText: "",
                    signature: "",
                  });
                } else if (step.type === "thought") {
                  trackers.set(idx, {
                    kind: "reasoning",
                    id: `reasoning-${idx}`,
                    started: false,
                    argsText: "",
                    signature: typeof step.signature === "string" ? step.signature : "",
                  });
                } else if (step.type === "function_call") {
                  const callId = String(step.id ?? `call-${idx}`);
                  const name = String(step.name ?? "");
                  hasToolCalls = true;
                  const initialArgs =
                    step.arguments && typeof step.arguments === "object"
                      ? (step.arguments as Record<string, unknown>)
                      : undefined;
                  trackers.set(idx, {
                    kind: "tool-call",
                    id: callId,
                    name,
                    started: true,
                    argsText: "",
                    initialArgs,
                    signature: "",
                  });
                  controller.enqueue({
                    type: "tool-input-start",
                    id: callId,
                    toolName: name,
                  });
                } else {
                  trackers.set(idx, {
                    kind: "other",
                    id: `step-${idx}`,
                    started: false,
                    argsText: "",
                    signature: "",
                  });
                }
                continue;
              }

              if (event.event_type === "step.delta") {
                const idx = typeof event.index === "number" ? event.index : 0;
                const tracker = trackers.get(idx);
                const delta = event.delta ?? {};

                if (delta.type === "text" && typeof delta.text === "string") {
                  const id = tracker?.id ?? `text-${idx}`;
                  if (tracker && !tracker.started) {
                    tracker.started = true;
                    controller.enqueue({ type: "text-start", id });
                  } else if (!tracker) {
                    trackers.set(idx, {
                      kind: "text",
                      id,
                      started: true,
                      argsText: "",
                      signature: "",
                    });
                    controller.enqueue({ type: "text-start", id });
                  }
                  controller.enqueue({ type: "text-delta", id, delta: delta.text });
                } else if (delta.type === "thought_summary") {
                  const text =
                    typeof delta.content?.text === "string"
                      ? delta.content.text
                      : typeof delta.text === "string"
                        ? delta.text
                        : "";
                  if (text) {
                    const id = tracker?.id ?? `reasoning-${idx}`;
                    if (tracker && !tracker.started) {
                      tracker.started = true;
                      controller.enqueue({ type: "reasoning-start", id });
                    }
                    controller.enqueue({ type: "reasoning-delta", id, delta: text });
                  }
                } else if (delta.type === "thought_signature" && typeof delta.signature === "string") {
                  if (tracker) tracker.signature += delta.signature;
                } else if (delta.type === "arguments_delta" && typeof delta.arguments === "string") {
                  if (tracker && tracker.kind === "tool-call") {
                    tracker.argsText += delta.arguments;
                    controller.enqueue({
                      type: "tool-input-delta",
                      id: tracker.id,
                      delta: delta.arguments,
                    });
                  }
                }
                continue;
              }

              if (event.event_type === "step.stop") {
                const idx = typeof event.index === "number" ? event.index : 0;
                const tracker = trackers.get(idx);
                if (!tracker) continue;

                if (tracker.kind === "text" && tracker.started) {
                  controller.enqueue({ type: "text-end", id: tracker.id });
                } else if (tracker.kind === "reasoning") {
                  if (tracker.started || tracker.signature) {
                    if (!tracker.started) {
                      controller.enqueue({ type: "reasoning-start", id: tracker.id });
                    }
                    controller.enqueue({
                      type: "reasoning-end",
                      id: tracker.id,
                      providerMetadata: thoughtMetadata(tracker.signature || undefined),
                    });
                  }
                } else if (tracker.kind === "tool-call") {
                  const inputJson =
                    tracker.argsText.trim() ||
                    JSON.stringify(tracker.initialArgs ?? {});
                  controller.enqueue({ type: "tool-input-end", id: tracker.id });
                  controller.enqueue({
                    type: "tool-call",
                    toolCallId: tracker.id,
                    toolName: tracker.name ?? "",
                    input: inputJson,
                  });
                  emittedToolIds.add(tracker.id);
                }
                continue;
              }

              if (event.event_type === "interaction.completed") {
                finalStatus = event.interaction?.status ?? "completed";
                finalUsage = event.interaction?.usage;
                for (const step of event.interaction?.steps ?? []) {
                  if (
                    step?.type === "function_call" &&
                    step.id &&
                    !emittedToolIds.has(String(step.id))
                  ) {
                    hasToolCalls = true;
                    const callId = String(step.id);
                    emittedToolIds.add(callId);
                    controller.enqueue({
                      type: "tool-call",
                      toolCallId: callId,
                      toolName: String(step.name ?? ""),
                      input: JSON.stringify(step.arguments ?? {}),
                    });
                  }
                }
                continue;
              }

              if (event.event_type === "error") {
                finalStatus = "failed";
                controller.enqueue({
                  type: "error",
                  error: new Error(
                    typeof event.error?.message === "string"
                      ? event.error.message
                      : "gemini_stream_error",
                  ),
                });
              }
            }

            controller.enqueue({
              type: "finish",
              finishReason: mapFinishReason(finalStatus, hasToolCalls),
              usage: mapUsage(finalUsage),
            });
            controller.close();
          } catch (error) {
            controller.enqueue({ type: "error", error });
            controller.close();
          }
        },
      });

      return { stream };
    },
  };
}
