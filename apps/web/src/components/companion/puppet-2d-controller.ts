import {
  PendulumPhysicsSolver,
  PuppetAnimator,
  PuppetWebGL2Renderer,
  rigManifestSchema,
  type ExpressionId,
  type MotionId,
  type RigManifest,
  type VoicePhase,
} from "@blueprint/puppet-2d";
import {
  avatarControlSchema,
  normalizeAvatarCapabilities,
  type AvatarAgentAdapter,
  type AvatarCapabilitiesSnapshot,
  type AvatarControl,
} from "@/lib/companion/avatar-capabilities";
import type { AvatarCue, CompanionPreferences } from "@/lib/companion/contracts";

export type AvatarCapabilities = {
  characterId: string;
  name: string;
  expressions: Array<{
    id: ExpressionId;
    label: string;
    available: boolean;
    reason: string;
    group?: string;
  }>;
  clothing: Record<string, { label: string; available: boolean; visible: boolean }>;
  motions: MotionId[];
  physicsChains: number;
};

export interface AvatarController extends AvatarAgentAdapter {
  getCapabilities(): AvatarCapabilities;
  setAppearance(value: CompanionPreferences): Promise<void>;
  setExpression(id: string, intensity?: number, duration?: number): boolean;
  playMotion(id: MotionId): void;
  stopMotion(): void;
  reset(): void;
  cue(cue: AvatarCue, turn: number): void;
  setTurn(turn: number): void;
  setLipLevel(value: number): void;
  setVoicePhase?(phase: VoicePhase): void;
  setListeningLevel?(level: number): void;
  zoomView(factor: number): void;
  resetView(): void;
  dispose(): void;
}

const EXPRESSION_LABELS: Record<ExpressionId, string> = {
  neutral: "中性",
  happy: "开心",
  relaxed: "放松",
  sad: "难过",
  surprised: "惊讶",
  angry: "生气",
};

const MOTION_LABELS: Record<MotionId, string> = {
  idle: "自然待机",
  wave: "挥手",
  stand: "站立",
  nod: "点头",
  think: "思考",
};

export function buildAgentSnapshotFromRig(
  rig: RigManifest,
  revision = crypto.randomUUID(),
): AvatarCapabilitiesSnapshot | null {
  const controls: AvatarCapabilitiesSnapshot["controls"] = [
    ...rig.expressions.map((id) => ({
      kind: "expression" as const,
      id,
      label: EXPRESSION_LABELS[id] ?? id,
    })),
    ...rig.motions
      .filter((id) =>
        id === "idle" ||
        id === "wave" ||
        id === "stand" ||
        id === "nod" ||
        id === "think",
      )
      .map((id) => ({
        kind: "motion" as const,
        id,
        label: MOTION_LABELS[id] ?? id,
      })),
    ...rig.clothingGroups.map((g) => ({
      kind: "clothing" as const,
      id: g.id,
      label: g.label,
    })),
  ];
  return normalizeAvatarCapabilities({
    revision,
    modelId: rig.characterId,
    controls,
  });
}

function loadImage(url: string, signal: AbortSignal): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const img = new Image();
    img.crossOrigin = "anonymous";
    const onAbort = () => {
      img.src = "";
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    img.onload = () => {
      signal.removeEventListener("abort", onAbort);
      resolve(img);
    };
    img.onerror = () => {
      signal.removeEventListener("abort", onAbort);
      reject(new Error(`Failed to load part image: ${url}`));
    };
    img.src = url;
  });
}

/**
 * Clean-room MIT WebGL2 2D puppet controller implementing AvatarController and
 * AvatarAgentAdapter. Replaces the legacy VRM/Three.js runtime without changing
 * CompanionRuntime, /api/companion, or voice-gateway contracts.
 */
export function createPuppet2DController(
  host: HTMLElement,
  onStatus: (status: string, caps?: AvatarCapabilities) => void,
  reservedBottom = 160,
  framing: "full" | "portrait" = "full",
): AvatarController {
  const canvas = document.createElement("canvas");
  canvas.style.width = "100%";
  canvas.style.height = "100%";
  canvas.style.display = "block";
  canvas.setAttribute("aria-label", "蓝图 2D 虚拟管家");
  host.appendChild(canvas);

  const animator = new PuppetAnimator();
  let renderer: PuppetWebGL2Renderer | undefined;
  let physics: PendulumPhysicsSolver | undefined;
  let activeRig: RigManifest | undefined;
  let loadedCharacterId = "";
  let agentSnapshot: AvatarCapabilitiesSnapshot | null = null;
  let physicsEnabled = true;
  let turn = 0;
  let loadToken = 0;
  let loadAbort: AbortController | undefined;
  let disposed = false;
  let raf = 0;
  let last = performance.now();

  const reduced =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const resize = () => {
    if (disposed || !renderer) return;
    const w = host.clientWidth || canvas.clientWidth || 1;
    const h = host.clientHeight || canvas.clientHeight || 1;
    renderer.resize(w, h);
    host.dataset.fullBody = "true";
  };

  const resizeObserver =
    typeof ResizeObserver !== "undefined" ? new ResizeObserver(resize) : null;
  resizeObserver?.observe(host);

  const onPointerMove = (e: PointerEvent) => {
    if (disposed) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const nx = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    const ny = -(((e.clientY - rect.top) / rect.height) * 2 - 1);
    animator.setPointerTarget(nx, ny, true);
  };

  const onPointerLeave = () => {
    animator.setPointerTarget(0, 0, false);
  };

  const onWheel = (e: WheelEvent) => {
    if (!renderer) return;
    e.preventDefault();
    renderer.zoomView(e.deltaY < 0 ? 1.06 : 0.94);
  };

  const onContextLost = (e: Event) => {
    e.preventDefault();
    agentSnapshot = null;
    onStatus("2D 渲染上下文暂时中断，对话仍可使用。");
  };

  window.addEventListener("pointermove", onPointerMove, { passive: true });
  window.addEventListener("pointerleave", onPointerLeave, { passive: true });
  canvas.addEventListener("wheel", onWheel, { passive: false });
  canvas.addEventListener("webglcontextlost", onContextLost);

  const tick = (now: number) => {
    if (disposed) return;
    const dt = Math.min(0.05, Math.max(0, (now - last) / 1000));
    last = now;
    if (renderer && physics) {
      const params = animator.step(dt, { reducedMotion: reduced });
      const physOut = physics.step(dt, params, {
        enabled: physicsEnabled,
        reducedMotion: reduced,
      });
      renderer.render(params, physOut);
    }
    raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);

  function buildCapabilities(): AvatarCapabilities {
    const rig = activeRig;
    const vis = renderer?.getClothingVisibility() ?? {};
    return {
      characterId: rig?.characterId ?? loadedCharacterId,
      name: rig?.name ?? "蓝图管家",
      expressions: (rig?.expressions ?? []).map((id) => ({
        id,
        label: EXPRESSION_LABELS[id] ?? id,
        available: true,
        reason: "",
        group: "preset",
      })),
      clothing: Object.fromEntries(
        (rig?.clothingGroups ?? []).map((g) => [
          g.id,
          {
            label: g.label,
            available: true,
            visible: vis[g.id] ?? g.defaultVisible,
          },
        ]),
      ),
      motions: rig?.motions ?? ["idle", "wave", "stand"],
      physicsChains: rig?.physicsChains.length ?? 0,
    };
  }

  const controller: AvatarController = {
    getCapabilities: buildCapabilities,
    getAgentCapabilities() {
      return agentSnapshot;
    },
    async setAppearance(value) {
      if (disposed) return;
      physicsEnabled = value.physicsEnabled ?? true;
      const targetId = value.characterId || "companion-v1";

      if (targetId !== loadedCharacterId || !renderer) {
        const token = ++loadToken;
        loadAbort?.abort();
        loadAbort = new AbortController();
        const signal = loadAbort.signal;

        agentSnapshot = null;
        onStatus("正在加载 2D 管家形象…");

        const rigUrl = `/api/companion/assets?character=${encodeURIComponent(targetId)}&file=rig.json`;
        const response = await fetch(rigUrl, { signal });
        if (!response.ok) throw new Error(`rig_load_failed_${response.status}`);
        const rig = rigManifestSchema.parse(await response.json());

        const textures = new Map<string, HTMLImageElement>();
        await Promise.all(
          rig.parts.map(async (part) => {
            const url = `/api/companion/assets?character=${encodeURIComponent(targetId)}&file=${encodeURIComponent(part.file)}`;
            const img = await loadImage(url, signal);
            textures.set(part.id, img);
          }),
        );

        if (disposed || token !== loadToken) return;

        renderer?.dispose();
        renderer = new PuppetWebGL2Renderer(
          canvas,
          rig,
          textures,
          reservedBottom,
          framing,
        );
        physics = new PendulumPhysicsSolver(rig.physicsChains);
        activeRig = rig;
        loadedCharacterId = targetId;
        resize();
        agentSnapshot = buildAgentSnapshotFromRig(rig);
      }

      if (renderer && activeRig) {
        for (const group of activeRig.clothingGroups) {
          const next = value.clothing[group.id] ?? group.defaultVisible;
          renderer.setClothingVisible(group.id, next);
        }
      }

      onStatus("", buildCapabilities());
    },
    setExpression(id, intensity = 0.6, duration = 4) {
      if (!activeRig?.expressions.includes(id as ExpressionId)) return false;
      return animator.setExpression(id as ExpressionId, intensity, duration);
    },
    playMotion(id) {
      animator.playMotion(id);
    },
    stopMotion() {
      animator.stopMotion();
    },
    reset() {
      animator.reset();
      physics?.reset();
    },
    cue(cue, ownerTurn) {
      if (ownerTurn !== turn) return;
      if (cue.kind === "expression") {
        animator.setExpression(cue.id, cue.intensity, cue.duration, ownerTurn);
      } else if (cue.kind === "motion") {
        animator.playMotion(cue.id, ownerTurn);
      }
    },
    applyAgentControl(control: AvatarControl, ownerTurn: number) {
      if (ownerTurn !== turn || !agentSnapshot || !renderer) return false;
      const parsed = avatarControlSchema(agentSnapshot).safeParse(control);
      if (!parsed.success) return false;
      const data = parsed.data;
      if (data.kind === "expression") {
        return animator.setExpression(
          data.id as ExpressionId,
          typeof data.value === "number" ? data.value : 0.45,
          data.duration ?? 4,
          ownerTurn,
        );
      }
      if (data.kind === "motion") {
        return animator.playMotion(data.id as MotionId, ownerTurn);
      }
      if (data.kind === "clothing" && typeof data.value === "boolean") {
        renderer.setClothingVisible(data.id, data.value);
        return true;
      }
      return false;
    },
    setTurn(next) {
      turn = next;
      animator.setTurn(next);
    },
    setLipLevel(level) {
      if (level <= 0.001) animator.resetLip();
      else animator.setLipLevel(level);
    },
    setVoicePhase(phase) {
      animator.setVoicePhase(phase);
    },
    setListeningLevel(level) {
      animator.setListeningLevel(level);
    },
    zoomView(factor) {
      renderer?.zoomView(factor);
    },
    resetView() {
      renderer?.resetView();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      loadAbort?.abort();
      cancelAnimationFrame(raf);
      resizeObserver?.disconnect();
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerleave", onPointerLeave);
      canvas.removeEventListener("wheel", onWheel);
      canvas.removeEventListener("webglcontextlost", onContextLost);
      renderer?.dispose();
      renderer = undefined;
      physics = undefined;
      agentSnapshot = null;
      canvas.remove();
    },
  };

  return controller;
}
