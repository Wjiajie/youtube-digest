import { describe, expect, it, vi } from "vitest";
import { createGeminiInteractionsModel } from "./gemini-interactions-model";

function mockClient(handler: (params: any, opts?: any) => any) {
  return {
    interactions: {
      create: vi.fn(handler),
    },
  } as any;
}

describe("createGeminiInteractionsModel", () => {
  it("runs stateless doGenerate with store:false and maps text + usage", async () => {
    const client = mockClient(async (params) => {
      expect(params.store).toBe(false);
      expect(params.stream).toBe(false);
      expect(params.model).toBe("gemini-4-hydrogen");
      expect(params.system_instruction).toBe("你是管家");
      return {
        id: "int-1",
        status: "completed",
        steps: [
          { type: "model_output", content: [{ type: "text", text: "你好！" }] },
        ],
        usage: {
          total_input_tokens: 40,
          total_cached_tokens: 10,
          total_output_tokens: 15,
          total_thought_tokens: 5,
        },
      };
    });

    const model = createGeminiInteractionsModel({
      apiKey: "test-key",
      modelId: "gemini-4-hydrogen",
      client,
    });

    const result = await model.doGenerate({
      prompt: [
        { role: "system", content: "你是管家" },
        { role: "user", content: [{ type: "text", text: "嗨" }] },
      ],
    });

    expect(result.content).toEqual([{ type: "text", text: "你好！" }]);
    expect(result.finishReason).toEqual({ unified: "stop", raw: "completed" });
    expect(result.usage.inputTokens.total).toBe(40);
    expect(result.usage.inputTokens.cacheRead).toBe(10);
    expect(result.usage.outputTokens.total).toBe(15);
    expect(result.usage.outputTokens.reasoning).toBe(5);
  });

  it("maps JSON responseFormat and strips $schema for structured outputs", async () => {
    const client = mockClient(async (params) => {
      expect(params.response_format).toEqual({
        type: "text",
        mime_type: "application/json",
        schema: {
          type: "object",
          properties: { summary: { type: "string" } },
          required: ["summary"],
        },
      });
      return {
        id: "int-2",
        status: "completed",
        steps: [
          {
            type: "model_output",
            content: [{ type: "text", text: '{"summary":"完成"}' }],
          },
        ],
      };
    });

    const model = createGeminiInteractionsModel({
      apiKey: "test-key",
      modelId: "gemini-4-hydrogen",
      client,
    });

    const result = await model.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "整理" }] }],
      responseFormat: {
        type: "json",
        schema: {
          $schema: "http://json-schema.org/draft-07/schema#",
          type: "object",
          properties: { summary: { type: "string" } },
          required: ["summary"],
        },
      },
    });

    expect(result.content).toEqual([
      { type: "text", text: '{"summary":"完成"}' },
    ]);
  });

  it("streams forced tool calls, accumulates arguments_delta, and preserves thought signatures", async () => {
    const calls: any[] = [];
    const client = mockClient(async (params) => {
      calls.push(params);
      async function* events() {
        yield { event_type: "interaction.created", interaction: { id: "int-3" } };
        yield { event_type: "step.start", index: 0, step: { type: "thought" } };
        yield {
          event_type: "step.delta",
          index: 0,
          delta: { type: "thought_signature", signature: "sig-abc" },
        };
        yield { event_type: "step.stop", index: 0 };
        yield {
          event_type: "step.start",
          index: 1,
          step: { type: "function_call", id: "fc-1", name: "perform" },
        };
        yield {
          event_type: "step.delta",
          index: 1,
          delta: { type: "arguments_delta", arguments: '{"expression":"happy",' },
        };
        yield {
          event_type: "step.delta",
          index: 1,
          delta: { type: "arguments_delta", arguments: '"motion":"wave"}' },
        };
        yield { event_type: "step.stop", index: 1 };
        yield {
          event_type: "interaction.completed",
          interaction: {
            status: "requires_action",
            usage: { total_input_tokens: 20, total_output_tokens: 12 },
          },
        };
      }
      return events();
    });

    const model = createGeminiInteractionsModel({
      apiKey: "test-key",
      modelId: "gemini-4-hydrogen",
      thinkingLevel: "minimal",
      client,
    });

    const { stream } = await model.doStream({
      prompt: [
        { role: "user", content: [{ type: "text", text: "你好" }] },
        {
          role: "assistant",
          content: [
            {
              type: "reasoning",
              text: "",
              providerOptions: { gemini: { thoughtSignature: "prev-sig" } },
            },
            {
              type: "tool-call",
              toolCallId: "fc-0",
              toolName: "read_goals",
              input: "{}",
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "fc-0",
              toolName: "read_goals",
              output: { type: "json", value: { ok: true, goals: [] } },
            },
          ],
        },
      ],
      tools: [
        {
          type: "function",
          name: "perform",
          description: "选择表情动作",
          inputSchema: {
            $schema: "http://json-schema.org/draft-07/schema#",
            type: "object",
            properties: {
              expression: { type: "string" },
              motion: { type: "string" },
            },
          },
        },
      ],
      toolChoice: { type: "tool", toolName: "perform" },
    });

    const parts: any[] = [];
    const reader = stream.getReader();
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      parts.push(next.value);
    }

    expect(calls[0].generation_config).toEqual({
      thinking_level: "minimal",
      tool_choice: { allowed_tools: { mode: "any", tools: ["perform"] } },
    });
    expect(calls[0].input).toEqual([
      { type: "user_input", content: [{ type: "text", text: "你好" }] },
      { type: "thought", signature: "prev-sig" },
      { type: "function_call", id: "fc-0", name: "read_goals", arguments: {} },
      {
        type: "function_result",
        call_id: "fc-0",
        name: "read_goals",
        result: { ok: true, goals: [] },
      },
    ]);

    expect(
      parts.find((p) => p.type === "reasoning-end")?.providerMetadata,
    ).toEqual({ gemini: { thoughtSignature: "sig-abc" } });
    expect(parts.find((p) => p.type === "tool-call")).toEqual({
      type: "tool-call",
      toolCallId: "fc-1",
      toolName: "perform",
      input: '{"expression":"happy","motion":"wave"}',
    });
    expect(parts.at(-1)?.finishReason).toEqual({
      unified: "tool-calls",
      raw: "requires_action",
    });
  });
});
