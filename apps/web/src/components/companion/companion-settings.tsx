"use client";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  defaultPreferences,
  GEMINI_VOICES,
  type CompanionPreferences,
  type VoiceOption,
} from "@/lib/companion/contracts";
import {
  companionRequest,
  errorText,
  MIC_DEVICE_STORAGE_KEY,
} from "@/lib/companion/runtime";
import { AvatarStage } from "./avatar-stage";
import type {
  AvatarCapabilities,
  AvatarController,
} from "./puppet-2d-controller";
import type { MotionId } from "@blueprint/puppet-2d";
import "./companion.css";

const MOTION_ITEMS: Array<{ id: MotionId; name: string }> = [
  { id: "idle", name: "自然待机" },
  { id: "wave", name: "挥手" },
  { id: "stand", name: "站立" },
  { id: "nod", name: "点头" },
  { id: "think", name: "思考" },
];

type MicTestState = "idle" | "monitoring" | "recording" | "playing";

function toPerceptualLevel(rms: number): number {
  return rms <= 0.008 ? 0 : Math.min(1, Math.pow((rms - 0.008) / 0.14, 0.7));
}

function voiceTitle(voice: VoiceOption): string {
  const parts = voice.label.split("·");
  return parts[0]?.trim() || voice.id;
}

export function CompanionSettings({
  initial = defaultPreferences,
  initialRevision = 0,
  preview = false,
  local = false,
}: {
  initial?: CompanionPreferences;
  initialRevision?: number;
  preview?: boolean;
  local?: boolean;
}) {
  const [value, setValue] = useState(initial),
    [saved, setSaved] = useState(initial),
    [revision, setRevision] = useState(initialRevision),
    [tab, setTab] = useState("形象"),
    [caps, setCaps] = useState<AvatarCapabilities>(),
    [characters, setCharacters] = useState<Array<{ id: string; name: string }>>([
      { id: initial.characterId, name: "小蓝" },
    ]),
    [voices, setVoices] = useState<VoiceOption[]>(GEMINI_VOICES),
    [runtimeInfo, setRuntimeInfo] = useState<{
      llmProvider?: string;
      llmModel?: string;
      voiceProvider?: string;
    }>({}),
    [status, setStatus] = useState(""),
    [busy, setBusy] = useState(false),
    [previewState, setPreviewState] = useState<"idle" | "loading" | "playing">("idle"),
    [previewVoiceId, setPreviewVoiceId] = useState(""),
    [previewMessage, setPreviewMessage] = useState(""),
    [mics, setMics] = useState<Array<{ deviceId: string; label: string }>>([]),
    [micDeviceId, setMicDeviceId] = useState(""),
    [micMessage, setMicMessage] = useState(""),
    [micTestState, setMicTestState] = useState<MicTestState>("idle"),
    [micTestLevel, setMicTestLevel] = useState(0),
    [micTestPeak, setMicTestPeak] = useState(0),
    [micTestElapsedMs, setMicTestElapsedMs] = useState(0),
    [micTestTrackLabel, setMicTestTrackLabel] = useState(""),
    [micCountdown, setMicCountdown] = useState(3),
    [micTestError, setMicTestError] = useState("");

  const avatar = useRef<AvatarController | undefined>(undefined);
  const previewAbortRef = useRef<AbortController | null>(null);
  const previewCtxRef = useRef<AudioContext | null>(null);
  const previewSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const previewGainRef = useRef<GainNode | null>(null);
  const previewRafRef = useRef<number>(0);
  const previewSeqRef = useRef<number>(0);
  const volumeRef = useRef<number>(initial.volume);

  const micStreamRef = useRef<MediaStream | null>(null);
  const micCtxRef = useRef<AudioContext | null>(null);
  const micRafRef = useRef<number>(0);
  const micPeakRef = useRef<number>(0);
  const micStartRef = useRef<number>(0);
  const micEmitRef = useRef<number>(0);
  const micRecorderRef = useRef<MediaRecorder | null>(null);
  const micRecordTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const micCountdownTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const micAudioElRef = useRef<HTMLAudioElement | null>(null);
  const micBlobUrlRef = useRef<string | null>(null);
  const micSeqRef = useRef<number>(0);

  const stopPreview = useCallback(() => {
    previewSeqRef.current++;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    if (previewRafRef.current) {
      cancelAnimationFrame(previewRafRef.current);
      previewRafRef.current = 0;
    }
    const source = previewSourceRef.current;
    previewSourceRef.current = null;
    if (source) {
      source.onended = null;
      try {
        source.stop();
      } catch {}
      source.disconnect();
    }
    previewGainRef.current = null;
    avatar.current?.setLipLevel(0);
    avatar.current?.setVoicePhase?.("idle");
    setPreviewState("idle");
    setPreviewVoiceId("");
  }, []);

  const stopMicTest = useCallback(() => {
    micSeqRef.current++;
    if (micRecordTimerRef.current) {
      clearTimeout(micRecordTimerRef.current);
      micRecordTimerRef.current = null;
    }
    if (micCountdownTimerRef.current) {
      clearInterval(micCountdownTimerRef.current);
      micCountdownTimerRef.current = null;
    }
    if (micRafRef.current) {
      cancelAnimationFrame(micRafRef.current);
      micRafRef.current = 0;
    }
    const recorder = micRecorderRef.current;
    micRecorderRef.current = null;
    if (recorder && recorder.state !== "inactive") {
      recorder.onstop = null;
      try {
        recorder.stop();
      } catch {}
    }
    const audioEl = micAudioElRef.current;
    micAudioElRef.current = null;
    if (audioEl) {
      audioEl.onended = null;
      audioEl.onerror = null;
      try {
        audioEl.pause();
      } catch {}
      audioEl.src = "";
    }
    if (micBlobUrlRef.current) {
      URL.revokeObjectURL(micBlobUrlRef.current);
      micBlobUrlRef.current = null;
    }
    if (micStreamRef.current) {
      micStreamRef.current.getTracks().forEach((t) => t.stop());
      micStreamRef.current = null;
    }
    if (micCtxRef.current) {
      const ctx = micCtxRef.current;
      micCtxRef.current = null;
      void ctx.close().catch(() => {});
    }
    micPeakRef.current = 0;
    setMicTestState("idle");
    setMicTestLevel(0);
    setMicTestPeak(0);
    setMicTestElapsedMs(0);
    setMicCountdown(3);
  }, []);

  const openSelectedMicStream = useCallback(async (deviceId: string) => {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("getUserMedia_unavailable");
    }
    const base: MediaTrackConstraints = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    };
    if (deviceId) {
      try {
        return await navigator.mediaDevices.getUserMedia({
          audio: { ...base, deviceId: { exact: deviceId } },
          video: false,
        });
      } catch (err) {
        if ((err as Error).name !== "OverconstrainedError") throw err;
        try {
          return await navigator.mediaDevices.getUserMedia({
            audio: { ...base, deviceId: { ideal: deviceId } },
            video: false,
          });
        } catch (fallbackErr) {
          if ((fallbackErr as Error).name !== "OverconstrainedError") {
            throw fallbackErr;
          }
        }
      }
    }
    return navigator.mediaDevices.getUserMedia({ audio: base, video: false });
  }, []);

  const startMicMeter = useCallback((stream: MediaStream, seq: number) => {
    const AudioCtx = window.AudioContext;
    if (!AudioCtx) return;
    // Monitor analyser is intentionally disconnected from destination to avoid echo feedback.
    const ctx = new AudioCtx();
    micCtxRef.current = ctx;
    void ctx.resume().catch(() => {});
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);

    const samples = new Float32Array(analyser.fftSize);
    micPeakRef.current = 0;
    micStartRef.current = performance.now();
    micEmitRef.current = 0;
    setMicTestTrackLabel(stream.getAudioTracks?.()[0]?.label ?? "");

    const tick = () => {
      if (seq !== micSeqRef.current) return;
      analyser.getFloatTimeDomainData(samples);
      let power = 0;
      for (const s of samples) power += s * s;
      const level = toPerceptualLevel(Math.sqrt(power / samples.length));
      if (level > micPeakRef.current) micPeakRef.current = level;
      const now = performance.now();
      if (now - micEmitRef.current >= 65) {
        micEmitRef.current = now;
        setMicTestLevel(level);
        setMicTestPeak(micPeakRef.current);
        setMicTestElapsedMs(now - micStartRef.current);
      }
      micRafRef.current = requestAnimationFrame(tick);
    };
    micRafRef.current = requestAnimationFrame(tick);
  }, []);

  const startMicMonitor = useCallback(async () => {
    stopPreview();
    stopMicTest();
    setMicTestError("");
    const seq = ++micSeqRef.current;
    try {
      const stream = await openSelectedMicStream(micDeviceId);
      if (seq !== micSeqRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      micStreamRef.current = stream;
      setMicTestState("monitoring");
      startMicMeter(stream, seq);
    } catch (err) {
      if (seq !== micSeqRef.current) return;
      const name = (err as Error).name;
      setMicTestError(
        name === "NotAllowedError"
          ? "需要麦克风权限才能测试设备"
          : name === "NotFoundError"
            ? "未找到可用麦克风设备"
            : "无法打开所选麦克风，请尝试切换其他设备",
      );
      setMicTestState("idle");
    }
  }, [micDeviceId, openSelectedMicStream, startMicMeter, stopMicTest, stopPreview]);

  const startMicRecordPlayback = useCallback(async () => {
    stopPreview();
    stopMicTest();
    setMicTestError("");
    if (typeof MediaRecorder === "undefined") {
      setMicTestError("当前浏览器不支持录音回放，请使用实时电平测试");
      return;
    }
    const seq = ++micSeqRef.current;
    try {
      const stream = await openSelectedMicStream(micDeviceId);
      if (seq !== micSeqRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      micStreamRef.current = stream;
      const chunks: BlobPart[] = [];
      const recorder = new MediaRecorder(stream);
      micRecorderRef.current = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunks.push(ev.data);
      };
      recorder.onstop = () => {
        if (seq !== micSeqRef.current) return;
        if (micCountdownTimerRef.current) {
          clearInterval(micCountdownTimerRef.current);
          micCountdownTimerRef.current = null;
        }
        if (micRafRef.current) {
          cancelAnimationFrame(micRafRef.current);
          micRafRef.current = 0;
        }
        if (micStreamRef.current) {
          micStreamRef.current.getTracks().forEach((t) => t.stop());
          micStreamRef.current = null;
        }
        if (micCtxRef.current) {
          const ctx = micCtxRef.current;
          micCtxRef.current = null;
          void ctx.close().catch(() => {});
        }
        micRecorderRef.current = null;
        setMicTestLevel(0);

        if (!chunks.length) {
          setMicTestError("未录到有效音频，请检查麦克风是否静音");
          setMicTestState("idle");
          return;
        }
        const blob = new Blob(chunks, {
          type: recorder.mimeType || "audio/webm",
        });
        const url = URL.createObjectURL(blob);
        micBlobUrlRef.current = url;
        const audioEl = new Audio(url);
        audioEl.volume = volumeRef.current;
        micAudioElRef.current = audioEl;
        setMicTestState("playing");
        audioEl.onended = () => {
          if (seq !== micSeqRef.current) return;
          stopMicTest();
        };
        audioEl.onerror = () => {
          if (seq !== micSeqRef.current) return;
          setMicTestError("回放失败，请重试");
          stopMicTest();
        };
        void audioEl.play().catch(() => {
          if (seq !== micSeqRef.current) return;
          setMicTestError("浏览器拦截了回放，请再点一次");
          stopMicTest();
        });
      };

      setMicCountdown(3);
      setMicTestState("recording");
      startMicMeter(stream, seq);
      recorder.start();

      let left = 3;
      micCountdownTimerRef.current = setInterval(() => {
        left -= 1;
        if (left >= 1) setMicCountdown(left);
      }, 1000);
      micRecordTimerRef.current = setTimeout(() => {
        micRecordTimerRef.current = null;
        if (recorder.state !== "inactive") recorder.stop();
      }, 3000);
    } catch (err) {
      if (seq !== micSeqRef.current) return;
      const name = (err as Error).name;
      setMicTestError(
        name === "NotAllowedError"
          ? "需要麦克风权限才能录音测试"
          : name === "NotFoundError"
            ? "未找到可用麦克风设备"
            : "无法启动录音，请尝试切换其他设备",
      );
      setMicTestState("idle");
    }
  }, [micDeviceId, openSelectedMicStream, startMicMeter, stopMicTest, stopPreview]);

  const previewVoice = useCallback(
    async (voiceId: string) => {
      if (preview) return;
      if (runtimeInfo.voiceProvider === "volcengine") {
        setPreviewMessage("当前语音引擎暂不支持试听");
        return;
      }
      stopMicTest();
      stopPreview();
      const seq = ++previewSeqRef.current;
      let ctx = previewCtxRef.current;
      if (!ctx) {
        const AudioCtx = window.AudioContext;
        if (!AudioCtx) {
          setPreviewMessage("当前浏览器不支持音频播放");
          return;
        }
        ctx = new AudioCtx();
        previewCtxRef.current = ctx;
      }
      void ctx.resume().catch(() => {});

      const controller = new AbortController();
      previewAbortRef.current = controller;
      setPreviewState("loading");
      setPreviewVoiceId(voiceId);
      setPreviewMessage(`正在生成 ${voiceId} 试听…`);

      try {
        const res = await fetch("/api/companion/voice-preview", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ voice: voiceId }),
          signal: controller.signal,
        });
        if (seq !== previewSeqRef.current) return;
        if (!res.ok) {
          const err = (await res.json().catch(() => null)) as { code?: string } | null;
          setPreviewState("idle");
          setPreviewVoiceId("");
          setPreviewMessage(
            err?.code === "preview_unavailable"
              ? "当前语音引擎暂不支持试听"
              : "试听生成失败，请稍后重试",
          );
          return;
        }
        const arrayBuffer = await res.arrayBuffer();
        if (seq !== previewSeqRef.current) return;
        await ctx.resume();
        const audioBuffer = await ctx.decodeAudioData(arrayBuffer);
        if (seq !== previewSeqRef.current) return;

        // Pre-fader analysis keeps 2D lip-sync responsive at any playback volume.
        const source = ctx.createBufferSource();
        source.buffer = audioBuffer;
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 512;
        const gain = ctx.createGain();
        gain.gain.value = volumeRef.current;
        source.connect(analyser);
        analyser.connect(gain);
        gain.connect(ctx.destination);
        previewSourceRef.current = source;
        previewGainRef.current = gain;

        const samples = new Float32Array(analyser.fftSize);
        const tick = () => {
          if (previewSourceRef.current !== source) return;
          analyser.getFloatTimeDomainData(samples);
          let power = 0;
          for (const sample of samples) power += sample * sample;
          avatar.current?.setLipLevel(
            toPerceptualLevel(Math.sqrt(power / samples.length)),
          );
          previewRafRef.current = requestAnimationFrame(tick);
        };
        source.onended = () => {
          if (previewSourceRef.current !== source) return;
          if (previewRafRef.current) {
            cancelAnimationFrame(previewRafRef.current);
            previewRafRef.current = 0;
          }
          previewSourceRef.current = null;
          previewGainRef.current = null;
          source.disconnect();
          avatar.current?.setLipLevel(0);
          avatar.current?.setVoicePhase?.("idle");
          setPreviewState("idle");
          setPreviewVoiceId("");
          setPreviewMessage("");
        };
        source.start();
        avatar.current?.setVoicePhase?.("speaking");
        previewRafRef.current = requestAnimationFrame(tick);
        setPreviewState("playing");
        setPreviewMessage(`正在试听 ${voiceId}`);
      } catch (err) {
        if ((err as Error).name === "AbortError" || seq !== previewSeqRef.current) {
          return;
        }
        avatar.current?.setLipLevel(0);
        avatar.current?.setVoicePhase?.("idle");
        setPreviewState("idle");
        setPreviewVoiceId("");
        setPreviewMessage("试听生成失败，请稍后重试");
      } finally {
        if (previewAbortRef.current === controller) {
          previewAbortRef.current = null;
        }
      }
    },
    [preview, runtimeInfo.voiceProvider, stopMicTest, stopPreview],
  );

  const loadMics = useCallback(async (requestPermission = false) => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      let devices = await navigator.mediaDevices.enumerateDevices();
      let audioInputs = devices.filter((d) => d.kind === "audioinput");
      if (
        requestPermission &&
        audioInputs.every((d) => !d.label) &&
        navigator.mediaDevices.getUserMedia
      ) {
        try {
          const stream = await navigator.mediaDevices.getUserMedia({
            audio: true,
            video: false,
          });
          stream.getTracks().forEach((t) => t.stop());
          devices = await navigator.mediaDevices.enumerateDevices();
          audioInputs = devices.filter((d) => d.kind === "audioinput");
          setMicMessage("");
        } catch {
          setMicMessage("需要麦克风权限才能读取设备名称");
        }
      }
      setMics(
        audioInputs.map((d) => ({
          deviceId: d.deviceId,
          label: d.label,
        })),
      );
    } catch {
      /* ignore enumeration failures */
    }
  }, []);

  useEffect(() => {
    volumeRef.current = value.volume;
    if (previewGainRef.current) {
      previewGainRef.current.gain.value = value.volume;
    }
    if (micAudioElRef.current) {
      micAudioElRef.current.volume = value.volume;
    }
  }, [value.volume]);

  useEffect(() => {
    try {
      setMicDeviceId(globalThis.localStorage?.getItem(MIC_DEVICE_STORAGE_KEY) ?? "");
    } catch {
      /* ignore storage failures */
    }
  }, []);

  useEffect(() => {
    if (tab !== "语音") {
      stopPreview();
      stopMicTest();
      return;
    }
    void loadMics(false);
  }, [tab, stopPreview, stopMicTest, loadMics]);

  useEffect(() => {
    return () => {
      stopPreview();
      stopMicTest();
      const ctx = previewCtxRef.current;
      previewCtxRef.current = null;
      void ctx?.close().catch(() => {});
    };
  }, [stopPreview, stopMicTest]);

  useEffect(() => {
    void fetch("/api/companion/assets?list=1")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data?.ok && Array.isArray(data.characters) && data.characters.length) {
          setCharacters(data.characters);
        }
      })
      .catch(() => {});
    if (preview) return;
    void companionRequest({ operation: "bootstrap" })
      .then((res) => res.json())
      .then((data) => {
        if (Array.isArray(data.voices) && data.voices.length) {
          setVoices(data.voices);
        }
        setRuntimeInfo({
          llmProvider: data.llmProvider,
          llmModel: data.llmModel,
          voiceProvider: data.voiceProvider,
        });
      })
      .catch(() => {});
  }, [preview]);

  const patch = (changes: Partial<CompanionPreferences>) =>
    setValue((v) => ({ ...v, ...changes }));

  const save = async () => {
    setBusy(true);
    try {
      const data = await (
        await companionRequest({ operation: "preferences", value, revision })
      ).json();
      setRevision(data.revision);
      setSaved(data.value);
      setStatus("已保存");
    } catch (e) {
      setStatus(errorText((e as Error).message));
    } finally {
      setBusy(false);
    }
  };

  const clothingEntries = Object.entries(caps?.clothing ?? {});
  const isDirty = JSON.stringify(value) !== JSON.stringify(saved);
  const voiceList: VoiceOption[] = voices.some((v) => v.id === value.voice)
    ? voices
    : [
        ...voices,
        {
          id: value.voice,
          label: value.voice,
          tag: "当前已存",
          note: "旧配置或自定义音色 ID",
        },
      ];
  const volumePercent = Math.round(value.volume * 100);
  const micStatus =
    micTestState === "recording"
      ? { tone: "warn", icon: "●", text: `录音中 ${micCountdown}s…` }
      : micTestState === "playing"
        ? { tone: "ok", icon: "▶", text: "正在回放录音" }
        : micTestState === "monitoring"
          ? micTestPeak >= 0.18
            ? { tone: "ok", icon: "✓", text: "收音正常" }
            : micTestElapsedMs >= 3500 && micTestPeak < 0.04
              ? { tone: "warn", icon: "!", text: "未检测到声音，请切换设备" }
              : micTestElapsedMs >= 2500 && micTestPeak < 0.18
                ? { tone: "warn", icon: "!", text: "信号偏弱，建议靠近或调高增益" }
                : { tone: "neutral", icon: "●", text: "请对着麦克风说一句话…" }
          : null;

  return (
    <main className="companion-settings">
      <section className="companion-settings-preview">
        <AvatarStage
          ref={avatar}
          compact
          framing="portrait"
          value={value}
          onCapabilities={setCaps}
        />
        <Link className="companion-back" href="/">
          ← 返回
        </Link>
      </section>
      <section className="companion-settings-panel">
        <header>
          <h1>管家设置</h1>
        </header>
        <nav className="companion-tabs" aria-label="管家设置分类">
          {["形象", "表情", "动作", "语音"].map((t) => (
            <button key={t} aria-pressed={tab === t} onClick={() => setTab(t)}>
              {t}
            </button>
          ))}
        </nav>
        <div className="companion-settings-content">
          {tab === "形象" && (
            <div className="companion-card-stack">
              <section className="companion-card">
                <label className="companion-card-title" htmlFor="companion-character-select">
                  角色
                </label>
                <span className="companion-select-wrap">
                  <select
                    id="companion-character-select"
                    name="characterId"
                    className="companion-select"
                    value={value.characterId}
                    onChange={(e) => patch({ characterId: e.target.value })}
                  >
                    {characters.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} ({c.id})
                      </option>
                    ))}
                  </select>
                </span>
              </section>
              <section className="companion-card">
                <h2>服装图层</h2>
                <div className="companion-options">
                  {clothingEntries.length ? (
                    clothingEntries.map(([id, item]) => (
                      <label key={id} className="companion-check">
                        <input
                          type="checkbox"
                          checked={value.clothing[id] ?? item.visible}
                          onChange={(e) =>
                            patch({
                              clothing: {
                                ...value.clothing,
                                [id]: e.target.checked,
                              },
                            })
                          }
                        />
                        <span>{item.label}</span>
                      </label>
                    ))
                  ) : (
                    <p className="companion-muted">当前角色无独立服装图层。</p>
                  )}
                </div>
              </section>
              <section className="companion-card">
                <h2>物理动效</h2>
                <label className="companion-check">
                  <input
                    type="checkbox"
                    checked={value.physicsEnabled}
                    onChange={(e) => patch({ physicsEnabled: e.target.checked })}
                  />
                  <span>头发与衣物摆动（{caps?.physicsChains ?? 0} 条物理链）</span>
                </label>
              </section>
            </div>
          )}
          {tab === "表情" && (
            <section className="companion-card">
              <div className="companion-expression-grid">
                {(caps?.expressions ?? []).map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => avatar.current?.setExpression(c.id, 0.8, 6)}
                  >
                    {c.label}
                  </button>
                ))}
              </div>
              <button type="button" onClick={() => avatar.current?.reset()}>
                恢复中性
              </button>
            </section>
          )}
          {tab === "动作" && (
            <section className="companion-card">
              <div className="companion-expression-grid">
                {MOTION_ITEMS.filter(
                  (m) => !caps?.motions.length || caps.motions.includes(m.id),
                ).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => avatar.current?.playMotion(m.id)}
                  >
                    {m.name}
                  </button>
                ))}
              </div>
              <button type="button" onClick={() => avatar.current?.stopMotion()}>
                停止动作
              </button>
            </section>
          )}
          {tab === "语音" && (
            <div className="companion-card-stack">
              <section className="companion-card">
                <div className="companion-card-head">
                  <h2>管家音色</h2>
                  {runtimeInfo.llmProvider && (
                    <span className="companion-meta">
                      {runtimeInfo.llmProvider === "gemini"
                        ? runtimeInfo.llmModel ?? "gemini-4-hydrogen"
                        : "DeepSeek"}
                      {" · "}
                      {runtimeInfo.voiceProvider === "gemini-live"
                        ? "Gemini 4 Live"
                        : "火山语音"}
                    </span>
                  )}
                </div>
                <div
                  className="companion-voice-grid"
                  role="radiogroup"
                  aria-label="管家音色"
                >
                  {voiceList.map((v) => {
                    const selected = value.voice === v.id;
                    const isThisPreview = previewVoiceId === v.id;
                    const badge = isThisPreview && previewState === "loading"
                      ? "生成中…"
                      : isThisPreview && previewState === "playing"
                        ? "■ 停止"
                        : "▶ 试听";
                    return (
                      <button
                        key={v.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        className={`companion-voice-card ${selected ? "is-selected" : ""} ${isThisPreview && previewState !== "idle" ? "is-playing" : ""}`}
                        onClick={() => {
                          if (isThisPreview && previewState !== "idle") {
                            stopPreview();
                            return;
                          }
                          patch({ voice: v.id });
                          if (!preview && runtimeInfo.voiceProvider !== "volcengine") {
                            void previewVoice(v.id);
                          }
                        }}
                      >
                        <div className="companion-voice-card-top">
                          <span className="companion-voice-name">
                            {voiceTitle(v)}
                          </span>
                          {v.tag && (
                            <span className="companion-voice-tag">{v.tag}</span>
                          )}
                        </div>
                        <div className="companion-voice-card-bottom">
                          <span className="companion-voice-note">
                            {v.note || v.id}
                          </span>
                          <span className="companion-voice-action">{badge}</span>
                        </div>
                      </button>
                    );
                  })}
                </div>
                {previewMessage && (
                  <p className="companion-muted companion-field-hint" role="status">
                    {previewMessage}
                  </p>
                )}
              </section>

              <section className="companion-card">
                <div className="companion-card-head">
                  <label className="companion-card-title" htmlFor="companion-mic-select">
                    麦克风输入
                  </label>
                  <button
                    type="button"
                    className="companion-inline-btn"
                    onClick={() => void loadMics(true)}
                  >
                    刷新
                  </button>
                </div>
                <span className="companion-select-wrap">
                  <select
                    id="companion-mic-select"
                    name="micDeviceId"
                    className="companion-select"
                    title={
                      mics.find((m) => m.deviceId === micDeviceId)?.label ||
                      "系统默认麦克风"
                    }
                    value={micDeviceId}
                    onChange={(e) => {
                      stopMicTest();
                      const nextId = e.target.value;
                      setMicDeviceId(nextId);
                      try {
                        if (nextId) {
                          globalThis.localStorage?.setItem(
                            MIC_DEVICE_STORAGE_KEY,
                            nextId,
                          );
                        } else {
                          globalThis.localStorage?.removeItem(
                            MIC_DEVICE_STORAGE_KEY,
                          );
                        }
                      } catch {
                        /* ignore storage failures */
                      }
                      setMicMessage("已切换，重新开启首页语音后生效");
                    }}
                  >
                    <option value="">系统默认麦克风</option>
                    {mics.map((m, idx) => (
                      <option key={m.deviceId || `mic-${idx}`} value={m.deviceId}>
                        {m.label || `麦克风 ${idx + 1}`}
                      </option>
                    ))}
                  </select>
                </span>
                {micMessage && (
                  <p className="companion-muted companion-field-hint">
                    {micMessage}
                  </p>
                )}
                <div className="companion-mic-tester">
                  <div className="companion-mic-actions">
                    <button
                      type="button"
                      className={micTestState === "monitoring" ? "companion-btn-active" : ""}
                      onClick={() =>
                        micTestState === "monitoring"
                          ? stopMicTest()
                          : void startMicMonitor()
                      }
                    >
                      {micTestState === "monitoring" ? "停止测试" : "测试麦克风"}
                    </button>
                    <button
                      type="button"
                      className={
                        micTestState === "recording" || micTestState === "playing"
                          ? "companion-btn-active"
                          : ""
                      }
                      onClick={() =>
                        micTestState === "recording" || micTestState === "playing"
                          ? stopMicTest()
                          : void startMicRecordPlayback()
                      }
                    >
                      {micTestState === "recording"
                        ? `停止 (${micCountdown}s)`
                        : micTestState === "playing"
                          ? "停止回放"
                          : "录 3 秒回放"}
                    </button>
                    <span className="companion-level-num" aria-hidden="true">
                      {Math.round(micTestLevel * 100)}%
                    </span>
                  </div>
                  <div className="companion-level-track" aria-hidden="true">
                    <div
                      className="companion-level-fill"
                      style={{ width: `${Math.round(micTestLevel * 100)}%` }}
                    />
                    {micTestPeak > 0.01 && (
                      <div
                        className="companion-level-peak"
                        style={{ left: `${Math.min(100, Math.round(micTestPeak * 100))}%` }}
                      />
                    )}
                  </div>
                  {micStatus && (
                    <p
                      className={`companion-mic-status is-${micStatus.tone}`}
                      role="status"
                    >
                      <span aria-hidden="true">{micStatus.icon}</span>
                      <span>{micStatus.text}</span>
                    </p>
                  )}
                  {micTestTrackLabel && micTestState !== "idle" && (
                    <p className="companion-muted companion-field-hint">
                      当前捕获：{micTestTrackLabel}
                    </p>
                  )}
                  {micTestError && (
                    <p className="companion-mic-status is-warn" role="alert">
                      <span aria-hidden="true">!</span>
                      <span>{micTestError}</span>
                    </p>
                  )}
                </div>
              </section>

              <section className="companion-card">
                <div className="companion-card-head">
                  <label className="companion-card-title" htmlFor="companion-volume">
                    播放音量
                  </label>
                  <span className="companion-level-num">{volumePercent}%</span>
                </div>
                <input
                  id="companion-volume"
                  name="volume"
                  className="companion-range"
                  type="range"
                  min="0"
                  max="1"
                  step="0.01"
                  value={value.volume}
                  aria-valuetext={`${volumePercent}%`}
                  style={{ "--slider-progress": `${volumePercent}%` } as React.CSSProperties}
                  onChange={(e) => {
                    const nextVolume = Number(e.target.value);
                    volumeRef.current = nextVolume;
                    if (previewGainRef.current) {
                      previewGainRef.current.gain.value = nextVolume;
                    }
                    if (micAudioElRef.current) {
                      micAudioElRef.current.volume = nextVolume;
                    }
                    patch({ volume: nextVolume });
                  }}
                />
              </section>
            </div>
          )}
        </div>
        <footer>
          <span role="status">
            {preview
              ? "本地预览"
              : isDirty
                ? "有未保存的更改"
                : status || (local ? "保存在本机" : "")}
          </span>
          <div>
            <button
              type="button"
              disabled={busy || !isDirty}
              onClick={() => {
                setValue(saved);
                avatar.current?.reset();
              }}
            >
              撤销
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => setValue(defaultPreferences)}
            >
              恢复默认
            </button>
            <button
              type="button"
              className="companion-primary"
              disabled={busy || preview || !isDirty}
              onClick={() => void save()}
            >
              {busy ? "保存中…" : "保存设置"}
            </button>
          </div>
        </footer>
      </section>
    </main>
  );
}
