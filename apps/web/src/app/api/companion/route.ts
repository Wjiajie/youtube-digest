import { randomUUID } from "node:crypto";
import { after } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { createDeepSeek } from "@ai-sdk/deepseek";
import { streamText, stepCountIs, tool, jsonSchema } from "ai";
import { z } from "zod";
import { resolveRequestActor } from "@/lib/supabase/request";
import { publicSupabaseConfig } from "@/lib/env";
import { readBoundedJson } from "@/lib/http/read-bounded-json";
import {
  companionInstructions,
  isExplicitConfirmation,
  toolInputs,
  toolDescriptions,
  type ToolName,
} from "@/lib/companion/contracts";
import {
  appendMessage,
  checked,
  openConversation,
  preferences,
  readActions,
  readMessages,
  savePreferences,
  type CompanionContext,
} from "@/lib/companion/store";
import { executeTool } from "@/lib/companion/tools";
import { openTicket, sealTicket, verifyBridge } from "@/lib/companion/ticket";
import { buildConversationContext, compactConversation, readConversationContext } from "@/lib/companion/memory";
import { boundedToolResult, boundStepMessages } from "@/lib/companion/context-budget";
import { acknowledgement } from "@/lib/companion/confirmation";
import { localCompanionMode, loopbackHost } from "@/lib/companion/local-config";
import { normalizeAvatarCapabilities, avatarControlSchema, avatarProviderTools, performProviderTool, performanceAvailable, performanceChoiceSchema, resolvePerformance, type AvatarCapabilitiesSnapshot } from "@/lib/companion/avatar-capabilities";

export const runtime = "nodejs";
export const maxDuration = 90;
const reply = (body: unknown, status = 200) =>
  Response.json(body, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
const uuid = z.uuid();
const enabled = () => process.env.BLUEPRINT_COMPANION_ENABLED === "true";
const businessToolEntries = () => Object.entries(toolInputs);
function modelInstructions(memoryText: string | undefined, capabilities: AvatarCapabilitiesSnapshot | null) {
  const performance = performanceAvailable(capabilities);
  const appearance = avatarProviderTools(capabilities).length > 0;
  const avatarInstruction = performance
    ? `回复前必须调用perform，并且只能使用它列出的表情和动作。perform返回后用中文说出回复。${appearance ? "仅在用户明确要求时通过avatar_control调整服装、头发或形变。" : "当前不能调整服装、头发或形变。"}`
    : appearance
      ? "当前没有表情或动作表演。仅在用户明确要求时通过avatar_control调整服装、头发或形变。"
      : "当前没有可用的角色控制工具，不要声称已改变角色。";
  return `${companionInstructions}\n${avatarInstruction}${memoryText ? `\n\n${memoryText}` : ""}`;
}
function appearanceCapabilities(capabilities: AvatarCapabilitiesSnapshot | null) {
  if (!capabilities) return null;
  const appearance = { ...capabilities, controls: capabilities.controls.filter((control) => ["clothing", "hair", "raw"].includes(control.kind)) };
  return appearance.controls.length ? appearance : null;
}
function checkAvatarControl(capabilities: AvatarCapabilitiesSnapshot | null, args: unknown) {
  const appearance = appearanceCapabilities(capabilities);
  if (!appearance) return { result: { ok: false, code: "avatar_unavailable" } };
  const parsed = avatarControlSchema(appearance).safeParse(args);
  return parsed.success
    ? { result: { ok: true }, cue: parsed.data }
    : { result: { ok: false, code: "invalid_avatar_control" } };
}

/** Once the formal RPC commits, optional history/planning failures cannot undo its receipt. */
async function confirmedMessage(
  ctx: CompanionContext,
  receipt: unknown,
  id: string,
  modality: "text" | "voice",
  messageId?: string,
  accessToken?: string,
) {
  let message = "已保存。我们可以继续下一步。";
  try {
    const source =
      messageId ??
      (await readMessages(ctx)).filter((m) => m.role === "user").at(-1)?.id;
    if (source)
      message = await acknowledgement(
        {
          ...ctx,
          messageId: source,
          accessToken,
          schedule: (work) => after(work),
          cue: () => {},
        },
        receipt,
        id,
      );
  } catch {
    /* Formal receipt remains authoritative. */
  }
  let historySaved = true;
  try {
    await appendMessage(ctx, randomUUID(), "assistant", message, modality);
  } catch {
    historySaved = false;
  }
  if (historySaved) after(() => compactConversation(ctx));
  return { message, historySaved };
}

export async function POST(request: Request) {
  try {
    const raw = await readBoundedJson(request, 64 * 1024);
    if (!raw.ok) return reply({ ok: false, code: "invalid" }, raw.status);
    const input = z
      .object({
        operation: z.enum([
          "bootstrap",
          "history",
          "clear",
          "preferences",
          "confirm",
          "cancel",
          "text",
          "voice",
          "bridge",
          "poll",
        ]),
      })
      .passthrough()
      .parse(raw.value) as Record<string, any>;
    let identity: Awaited<ReturnType<typeof resolveRequestActor>>,
      delegatedToken: string | undefined;
    let ticketContext: ReturnType<typeof openTicket> | undefined;
    if (input.operation === "bridge") {
      const secret = process.env.COMPANION_GATEWAY_SECRET;
      const body = JSON.stringify(raw.value);
      if (
        !secret ||
        !verifyBridge(
          body,
          request.headers.get("x-companion-signature") ?? "",
          secret,
        )
      )
        return reply({ ok: false, code: "forbidden" }, 403);
      ticketContext = openTicket(
        z.string().max(16000).parse(input.ticket),
        secret,
      );
      delegatedToken = ticketContext.accessToken;
      if (localCompanionMode() && !loopbackHost(request.headers.get("host")))
        return reply({ ok: false, code: "forbidden" }, 403);
      const config = localCompanionMode() ? null : publicSupabaseConfig();
      const client = localCompanionMode()
        ? (
            await (
              await import("@/lib/companion/local-database")
            ).localDatabase()
          ).client
        : createClient(config!.url, config!.publishableKey, {
            auth: { persistSession: false, autoRefreshToken: false },
            global: { headers: { Authorization: `Bearer ${delegatedToken}` } },
          });
      const user = await client.auth.getUser(delegatedToken);
      if (user.error || user.data.user?.id !== ticketContext.ownerId)
        return reply({ ok: false, code: "unauthenticated" }, 401);
      identity = {
        ok: true,
        value: { actor: { userId: user.data.user.id, client: "web" }, client },
      };
    } else {
      if (
        request.headers.get("origin") !==
          `${new URL(request.url).protocol}//${request.headers.get("host")}` ||
        request.headers.has("authorization")
      )
        return reply({ ok: false, code: "forbidden" }, 403);
      identity = await resolveRequestActor();
    }
    if (!identity.ok)
      return reply(identity, identity.code === "unauthenticated" ? 401 : 503);
    const { client, actor } = identity.value;
    if (actor.client !== "web")
      return reply({ ok: false, code: "forbidden" }, 403);
    const conversationId = await openConversation(client, actor),
      ctx: CompanionContext = { client, actor, conversationId };
    if (ticketContext && ticketContext.conversationId !== conversationId)
      return reply({ ok: false, code: "stale_session" }, 409);
    if (input.operation === "bootstrap") {
      const context = await readConversationContext(ctx);
      return reply({
        ok: true,
        conversationId,
        messages: await readMessages(ctx),
        actions: await readActions(ctx),
        preferences: await preferences(client, actor),
        memory: { available: context.available, record: context.memory },
        textConfigured: enabled() && !!process.env.DEEPSEEK_API_KEY,
        voiceConfigured:
          enabled() &&
          !!process.env.VOLC_SPEECH_API_KEY &&
          !!process.env.COMPANION_GATEWAY_SECRET,
      });
    }
    if (input.operation === "history")
      return reply({
        ok: true,
        messages: await readMessages(
          ctx,
          z.iso.datetime({ offset: true }).optional().parse(input.before),
        ),
      });
    if (input.operation === "preferences")
      return reply({
        ok: true,
        ...(await savePreferences(
          client,
          actor,
          input.value,
          z.int().nonnegative().parse(input.revision),
        )),
      });
    if (input.operation === "clear") {
      checked(
        await client
          .from("companion_conversations")
          .delete()
          .eq("id", conversationId)
          .eq("owner_id", actor.userId),
      );
      return reply({ ok: true });
    }
    if (input.operation === "cancel") {
      checked(
        await client.rpc("cancel_companion_action", {
          p_id: uuid.parse(input.id),
        }),
      );
      return reply({ ok: true });
    }
    if (input.operation === "confirm") {
      const receipt = checked(
        await client.rpc("confirm_companion_action", {
          p_id: uuid.parse(input.id),
          p_mode: "click",
          p_message_id: null,
        }),
      );
      return reply({
        ok: true,
        receipt,
        ...(await confirmedMessage(ctx, receipt, input.id, "text")),
      });
    }
    if (input.operation === "voice") {
      if (
        !enabled() ||
        !process.env.VOLC_SPEECH_API_KEY ||
        !process.env.COMPANION_GATEWAY_SECRET
      )
        return reply({ ok: false, code: "voice_not_configured" }, 503);
      const session = await client.auth.getSession();
      if (!session.data.session)
        return reply({ ok: false, code: "unauthenticated" }, 401);
      const now = Date.now(),
        origin = request.headers.get("origin")!;
      const ticket = sealTicket(
        {
          ownerId: actor.userId,
          conversationId,
          accessToken: session.data.session.access_token,
          origin,
          nonce: randomUUID(),
          issuedAt: now,
          expiresAt: Math.min(
            now + 30 * 60_000,
            session.data.session.expires_at! * 1000,
          ),
        },
        process.env.COMPANION_GATEWAY_SECRET,
      );
      return reply({
        ok: true,
        ticket,
        url: process.env.COMPANION_GATEWAY_URL ?? "ws://127.0.0.1:3191",
        conversationId,
      });
    }
    const schedule = (work: () => Promise<void>) => after(work);
    if (input.operation === "poll") {
      const pending = await readActions(ctx);
      for (const action of pending
        .filter((a) => a.kind === "planning")
        .slice(0, 3))
        await executeTool(
          {
            ...ctx,
            messageId: action.source_message_id,
            schedule,
            cue: () => {},
          },
          "read_plan",
          { runId: action.payload.runId },
          `plan:${action.payload.runId}`,
        );
      return reply({ ok: true, actions: await readActions(ctx) });
    }
    if (input.operation === "bridge") {
      if (!enabled()) return reply({ ok: false, code: "disabled" }, 503);
      const event = z
        .object({
          kind: z.enum(["initialize", "checkpoint"]),
        })
        .passthrough()
        .parse(input.event) as Record<string, any>;
      if (event.kind === "initialize") {
        return reply({
          ok: true,
          preferences: await preferences(client, actor),
        });
      }
      await compactConversation(ctx);
      return reply({ ok: true });
    }
    // One durable user message ID fences retries before any model request is made.
    const text = z.string().trim().min(1).max(8000).parse(input.text),
      messageId = uuid.parse(input.id),
      modality = input.modality === "voice" ? "voice" : "text";
    if (!enabled() || !process.env.DEEPSEEK_API_KEY)
      return reply({ ok: false, code: "text_not_configured" }, 503);
    await appendMessage(ctx, messageId, "user", text, modality);
    if (isExplicitConfirmation(text)) {
      const action = (await readActions(ctx)).find(
        (a) => a.kind !== "planning" && a.id === input.actionId,
      );
      if (!action) throw new Error("42501");
      if (action) {
          const receipt = checked(
            await client.rpc("confirm_companion_action", {
              p_id: action.id,
              p_mode: modality,
              p_message_id: messageId,
            }),
          );
          return reply({
            ok: true,
            confirmed: true,
            receipt,
            ...(await confirmedMessage(
              ctx,
              receipt,
              action.id,
              modality,
              messageId,
            )),
          });
      }
    }
    const state = await readConversationContext(ctx);
    const context = buildConversationContext(state.recent, state.memory);
    const capabilities = normalizeAvatarCapabilities(input.capabilities);
    const encoder = new TextEncoder();
    return new Response(
      new ReadableStream({
        async start(controller) {
          let output = "",
            closed = false;
          const emit = (event: unknown) => {
            if (!closed)
              try {
                controller.enqueue(
                  encoder.encode(`data: ${JSON.stringify(event)}\n\n`),
                );
              } catch {
                closed = true;
              }
          };
          try {
            let performed = false;
            const showPerformance = performanceAvailable(capabilities);
            const appearance = avatarProviderTools(capabilities);
            const businessNames = businessToolEntries().map(([name]) => name);
            const publishPerformance = (input: unknown) => {
              const resolved = resolvePerformance(capabilities, input);
              performed = true;
              for (const cue of resolved.cues) emit({ type: "cue", cue });
              return resolved;
            };
            const result = streamText({
              model: createDeepSeek({ apiKey: process.env.DEEPSEEK_API_KEY! })(
                "deepseek-flash",
              ),
              system: modelInstructions(context.memoryText, capabilities),
              messages: context.messages,
              prepareStep: ({ stepNumber, messages }) => {
                const bounded = { messages: boundStepMessages(messages) };
                if (showPerformance && stepNumber === 0) return {
                  ...bounded,
                  activeTools: ["perform"],
                  toolChoice: { type: "tool" as const, toolName: "perform" },
                };
                return {
                  ...bounded,
                  activeTools: [...businessNames, ...(appearance.length ? ["avatar_control"] : [])],
                  toolChoice: "auto" as const,
                };
              },
              maxOutputTokens: 1200,
              abortSignal: AbortSignal.any([
                request.signal,
                AbortSignal.timeout(80_000),
              ]),
              stopWhen: stepCountIs(5),
              tools: Object.fromEntries(
                [...businessToolEntries().map(([name, schema]) => [
                  name,
                  tool({
                    description: toolDescriptions[name as ToolName],
                    inputSchema: jsonSchema(
                      z.toJSONSchema(schema, { target: "draft-7" }) as any,
                    ),
                    execute: async (args, options) => {
                      if (request.signal.aborted)
                        return { ok: false, code: "cancelled" };
                      const result = await executeTool(
                        {
                          ...ctx,
                          messageId,
                          schedule,
                          cue: (value) => emit({ type: "cue", cue: value }),
                        },
                        name,
                        args,
                        `${messageId}:${options.toolCallId}`,
                      );
                      emit({ type: "tools_changed" });
                      return boundedToolResult(result);
                    },
                  }),
                ]), ...(showPerformance ? [["perform", tool({
                  description: performProviderTool(capabilities)[0].description,
                  inputSchema: jsonSchema(z.toJSONSchema(performanceChoiceSchema, { target: "draft-7" }) as any),
                  execute: async (args) => {
                    if (request.signal.aborted) return { ok: false, code: "cancelled" };
                    const resolved = publishPerformance(args);
                    return {
                      ok: true,
                      expression: resolved.cues.find((cue) => cue.kind === "expression")?.id ?? "neutral",
                      motion: resolved.cues.find((cue) => cue.kind === "motion")?.id ?? "idle",
                      message: "已安排。请直接用中文回复，不要复述动作。",
                    };
                  },
                })]] : []), ...(appearance.length ? [["avatar_control", tool({
                  description: appearance[0].description,
                  inputSchema: jsonSchema(appearance[0].parameters as any),
                  execute: async (args) => {
                    if (request.signal.aborted) return { ok: false, code: "cancelled" };
                    const checked = checkAvatarControl(capabilities, args);
                    if (checked.cue) emit({ type: "cue", cue: checked.cue });
                    return checked.result;
                  },
                })]] : [])],
              ),
            });
            for await (const part of result.fullStream) {
              if (part.type === "text-delta") {
                if (showPerformance && !performed) publishPerformance(null);
                output += part.text;
                emit({ type: "delta", text: part.text });
              }
              if (part.type === "error")
                throw new Error("provider_unavailable");
            }
            if (showPerformance && !performed) publishPerformance(null);
            if (request.signal.aborted) throw new Error("cancelled");
            if (output)
              await appendMessage(
                ctx,
                randomUUID(),
                "assistant",
                output,
                modality,
              );
            schedule(() => compactConversation(ctx));
            emit({
              type: "done",
              messages: await readMessages(ctx),
              actions: await readActions(ctx),
            });
          } catch {
            if (output)
              await appendMessage(
                ctx,
                randomUUID(),
                "assistant",
                output,
                modality,
                true,
              ).catch(() => {});
            emit({
              type: "error",
              code: request.signal.aborted
                ? "cancelled"
                : "provider_unavailable",
            });
          } finally {
            closed = true;
            try {
              controller.close();
            } catch {}
          }
        },
      }),
      {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "private, no-store",
          "X-Accel-Buffering": "no",
        },
      },
    );
  } catch (error) {
    const code = error instanceof Error ? error.message : "unavailable";
    if (error instanceof z.ZodError)
      return reply({ ok: false, code: "invalid" }, 422);
    return reply(
      {
        ok: false,
        code: ["40001", "23505"].includes(code)
          ? "version_conflict"
          : code === "42501"
            ? "confirmation_required"
            : "unavailable",
      },
      code === "42501" ? 403 : code === "40001" || code === "23505" ? 409 : 503,
    );
  }
}
