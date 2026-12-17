"use client";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import {
  defaultPreferences,
  type CompanionPreferences,
} from "@/lib/companion/contracts";
import { companionRequest, errorText } from "@/lib/companion/runtime";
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
      { id: initial.characterId, name: "小蓝 (2D 管家)" },
    ]),
    [status, setStatus] = useState(""),
    [busy, setBusy] = useState(false);
  const avatar = useRef<AvatarController | undefined>(undefined);

  useEffect(() => {
    void fetch("/api/companion/assets?list=1")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data?.ok && Array.isArray(data.characters) && data.characters.length) {
          setCharacters(data.characters);
        }
      })
      .catch(() => {});
  }, []);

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
      setStatus("设置已保存");
    } catch (e) {
      setStatus(errorText((e as Error).message));
    } finally {
      setBusy(false);
    }
  };

  const clothingEntries = Object.entries(caps?.clothing ?? {});

  return (
    <main className="companion-settings">
      <section className="companion-settings-preview">
        <AvatarStage
          ref={avatar}
          compact
          value={value}
          onCapabilities={setCaps}
        />
        <Link className="companion-back" href="/">
          ← 返回蓝图
        </Link>
      </section>
      <section className="companion-settings-panel">
        <header>
          <span className="companion-eyebrow">YOUR 2D COMPANION</span>
          <h1>管家设置</h1>
          <p>WebGL2 分层驱动，头发与衣物实时物理摆动。</p>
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
            <>
              <label>
                2D 角色包
                <select
                  value={value.characterId}
                  onChange={(e) => patch({ characterId: e.target.value })}
                >
                  {characters.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({c.id})
                    </option>
                  ))}
                </select>
              </label>
              <h2>服装图层</h2>
              <div className="companion-options">
                {clothingEntries.length ? (
                  clothingEntries.map(([id, item]) => (
                    <label key={id}>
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
                      {item.label}
                    </label>
                  ))
                ) : (
                  <p className="companion-muted">当前角色包没有可切换的独立服装图层。</p>
                )}
              </div>
              <h2>物理动效</h2>
              <div className="companion-options">
                <label>
                  <input
                    type="checkbox"
                    checked={value.physicsEnabled}
                    onChange={(e) => patch({ physicsEnabled: e.target.checked })}
                  />
                  启用头发与衣物多摆物理（{caps?.physicsChains ?? 0} 条物理链）
                </label>
              </div>
            </>
          )}
          {tab === "表情" && (
            <>
              <p className="companion-muted">
                表情仅在这里预览，首页由管家结合对话语义自动触发。
              </p>
              <div className="companion-expression-grid">
                {(caps?.expressions ?? []).map((c) => (
                  <button
                    key={c.id}
                    onClick={() => avatar.current?.setExpression(c.id, 0.8, 6)}
                  >
                    {c.label}
                  </button>
                ))}
              </div>
              <button onClick={() => avatar.current?.reset()}>恢复中性</button>
            </>
          )}
          {tab === "动作" && (
            <>
              <div className="companion-expression-grid">
                {MOTION_ITEMS.filter(
                  (m) => !caps?.motions.length || caps.motions.includes(m.id),
                ).map((m) => (
                  <button
                    key={m.id}
                    onClick={() => avatar.current?.playMotion(m.id)}
                  >
                    {m.name}
                  </button>
                ))}
              </div>
              <p className="companion-muted">
                动作会自动耦合触发头发与裙摆的二次物理摆动；结束后平滑回到自然待机。
              </p>
              <button onClick={() => avatar.current?.stopMotion()}>
                停止动作
              </button>
            </>
          )}
          {tab === "语音" && (
            <>
              <label>
                管家音色
                <select
                  value={value.voice}
                  onChange={(e) =>
                    patch({
                      voice: e.target.value as CompanionPreferences["voice"],
                    })
                  }
                >
                  <option value="zh_female_vv_jupiter_bigtts">
                    Vivi · 女声
                  </option>
                  <option value="zh_female_xiaohe_jupiter_bigtts">
                    小何 · 女声
                  </option>
                  <option value="zh_male_yunzhou_jupiter_bigtts">
                    云舟 · 男声
                  </option>
                  <option value="zh_male_xiaotian_jupiter_bigtts">
                    小天 · 男声
                  </option>
                </select>
              </label>
              <label className="companion-slider">
                播放音量
                <input
                  type="range"
                  min="0"
                  max="1"
                  step=".01"
                  value={value.volume}
                  onChange={(e) => patch({ volume: Number(e.target.value) })}
                />
              </label>
              <p>保存后，重新开启首页语音即可使用新音色。</p>
              <p className="companion-muted">
                点击麦克风开启连续对话，直接说话即可打断回复。浏览器需要麦克风权限。
              </p>
            </>
          )}
        </div>
        <footer>
          <span role="status">
            {preview
              ? "本地预览，不会保存账号设置"
              : status || (local ? "设置仅保存在这台电脑" : "")}
          </span>
          <div>
            <button
              disabled={busy}
              onClick={() => {
                setValue(saved);
                avatar.current?.reset();
              }}
            >
              撤销预览
            </button>
            <button
              disabled={busy}
              onClick={() => setValue(defaultPreferences)}
            >
              恢复默认
            </button>
            <button
              className="companion-primary"
              disabled={busy || preview}
              onClick={() => void save()}
            >
              {busy ? "保存中…" : "保存设置"}
            </button>
          </div>
          <small>Blueprint Puppet 2D · MIT 零 SDK WebGL2 引擎</small>
        </footer>
      </section>
    </main>
  );
}
