# 2D 分层人物引擎与 Nano Banana 3 生成管线架构

本文档记录 Blueprint 从 VRM 3D 切换为 **MIT 零 SDK WebGL2 2D 分层人物引擎 + Nano Banana 3 自动拆分与绑定管线** 的架构设计、已验证边界与后续「用户传图自动生成」接缝。

## 1. 整体架构与许可边界

所有 2D 运行时与管线代码均为 **Clean-Room MIT** 原创实现，不引入任何 AGPL/GPL 或闭源 Live2D Cubism SDK 依赖：

```text
风格化人物原图 (Portrait PNG)
   │
   ▼  packages/puppet-pipeline (离线 CLI / 未来异步 Worker)
┌──────────────────────────────────────────────────────────┐
│ 1. Nano Banana 3 (gemini-nano-banana-3, v1beta)          │
│    Zero-Recenter 多轮像素锁定分层与表情生成                │
│ 2. pngjs 绿幕/内部绿区抠像 + 边缘去溢色 + 部件裁切         │
│ 3. 自动绑定 (Auto-Rig): rig.json (部件树/枢轴/物理链/表情)  │
│ 4. 完整性清单: manifest.json (SHA-256 哈希锁)             │
│ 5. Playwright WebGL2 8 姿态自动 QA 验收                   │
└──────────────────────────────────────────────────────────┘
   │
   ▼  COMPANION_PUPPET_DIR/<characterId>/ (audited package)
┌──────────────────────────────────────────────────────────┐
│ apps/web /api/companion/assets                           │
│ - realpath 防路径穿越 + manifest.json SHA-256 校验        │
│ - ?list=1 列出可用角色包 / ?character=<id>&file=<relPath>  │
└──────────────────────────────────────────────────────────┘
   │
   ▼  packages/puppet-2d (MIT 零 SDK WebGL2 运行时)
┌──────────────────────────────────────────────────────────┐
│ Puppet2DAvatarController (apps/web)                      │
│ - PuppetWebGL2Renderer: 4×4 Cubic Bézier FFD + Stencil   │
│ - PendulumPhysicsSolver: 耦合多摆物理（头发/裙摆/丝带）     │
│ - PuppetAnimator: 呼吸/眨眼/注视/表情过渡/动作/口型驱动    │
│ - AvatarAgentAdapter: 自动上报能力快照，响应 perform /     │
│   avatar_control 指令                                    │
└──────────────────────────────────────────────────────────┘
```

## 2. 核心包职责

### 2.1 `packages/puppet-2d`（`@blueprint/puppet-2d`）
- `src/schema.ts`：`PuppetRig`、`PuppetPart`、`PhysicsChainSpec`、`ExpressionPreset`、`MotionPreset`、`PuppetManifest` 强类型定义与校验。
- `src/ffd.ts`：4×4 Cubic Bézier Free-Form Deformation 网格生成器，支持沿中心轴弯曲（头发/裙摆摆动）、局部扭转与缩放形变。
- `src/physics.ts`：耦合多摆物理求解器（半隐式欧拉积分 + 速度阻尼 + 角限幅），将头部倾斜/呼吸/动作加速度耦合传递到头发（前发/鬓发/后发）与衣物（裙摆/丝带/领结）物理链。
- `src/lipsync.ts`：音量包络平滑映射至 `mouthOpen` / `mouthSmile` 参数，不与表情系统冲突。
- `src/animator.ts`：状态机驱动自然呼吸、随机自动眨眼、视线跟随、6 种基础表情（`neutral`/`happy`/`relaxed`/`sad`/`surprised`/`angry`）与基础动作（`idle`/`wave`/`stand`/`nod`/`think`）。
- `src/renderer.ts`：纯 WebGL2 渲染器（零 Three.js / Pixi / Cubism SDK 依赖），支持按 Z-order 分层绘制、父子层级矩阵传播、硬件 Stencil 遮罩裁切（眼球限制在眼白内）与服装图层显隐切换。

### 2.2 `packages/puppet-pipeline`（`@blueprint/puppet-pipeline`）
- `src/taxonomy.ts`：标准 2D 角色部件分类（19 层骨架、父子关系、默认物理链参数与 Z-order）。
- `src/prompts.ts`：Zero-Recenter 像素锁定提示词模板（要求所有输出保持原图构图、比例与像素坐标零偏移）。
- `src/gemini-client.ts`：基于官方 `@google/genai`（>= 3.8.0）`v1beta` Interactions API 调用 `gemini-nano-banana-3`（`background: "transparent"`、`mime_type: "image/png"`、`thinking_level: "high"`）。
- `src/image-ops.ts`：纯 JS `pngjs` 图像处理——边界洪泛绿幕抠像 + 封闭内部绿区抠像 + 边缘去溢色（Spill Suppression）+ 透明像素归一化 + 边界框提取。
- `src/process-rig.ts`：由标准化分层 PNG 自动推算各部件锚点/枢轴、构建 7 条头发/衣物物理链，输出 `rig.json` 与 SHA-256 `manifest.json`。
- `src/qa-verify.ts`：启动本地静态服务并用 Playwright + WebGL2 渲染 8 姿态校验（待机/眨眼/张嘴/开心/惊讶/挥手/脱外套/物理摆动），校验零控制台报错与非空像素渲染。
- `src/job.ts` & `src/cli.ts`：可复用的异步任务执行器 `runPuppetBuildJob()` 与命令行入口 `npm run puppet:build`。

### 2.3 `apps/web` 集成
- `apps/web/src/lib/companion/assets.ts` & `apps/web/src/app/api/companion/assets/route.ts`：从 `COMPANION_PUPPET_DIR` 加载经 SHA-256 校验的 2D 角色包，拒绝路径穿越与未登记文件。
- `apps/web/src/components/companion/puppet-2d-controller.ts`：封装 `PuppetWebGL2Renderer`、`PendulumPhysicsSolver` 与 `PuppetAnimator`，同时实现 `AvatarController` 与 `AvatarAgentAdapter`，支持服装图层开关与物理动效开关。
- `apps/web/src/components/companion/avatar-stage.tsx` & `companion-settings.tsx`：首页全屏 2D 舞台 + 设置页角色包选择、服装图层切换、物理开关与表情/动作预览。
- `scripts/setup-companion.mjs`：`npm run setup:companion -- --local` 自动检测 `.local/puppets` 并写入 `COMPANION_PUPPET_DIR`。

## 3. 面向「用户传图自动生成」的异步接缝

当前已通过 `packages/puppet-pipeline/src/job.ts` 预留了与 `avatar_runs` 验收契约兼容的无状态作业接口：
1. 前端上传风格化人物原图至对象存储，创建 `avatar_runs` 记录（`queued`）。
2. 异步 Worker 消费任务，调用 `runPuppetBuildJob({ sourceImagePath, outputDir, characterId, apiKey })`，按阶段上报进度（`decomposing` → `extracting` → `rigging` → `verifying` → `ready` / `failed`）。
3. 校验通过后将 `rig.json`、`manifest.json` 与分层 PNG 上传至对象存储，并回写角色包元数据供用户选择。

## 4. 已验证事实与当前边界

- **已验证**：
  - `packages/puppet-2d`（10 项单测）与 `packages/puppet-pipeline`（4 项单测）全量通过。
  - 真图 P0 Spike（`.local/puppets/companion-v1`，19 层 + 7 条物理链）在真实 Chromium/Edge WebGL2 下通过 8 姿态 QA 及 Next.js `/design/companion` 桌面（`1440×900`）、移动（`390×844`）与设置页脱外套/表情/挥手实机渲染视觉验收。
  - 已彻底移除 Three.js、`@pixiv/three-vrm`、`@react-three/*`、VRM 资产与旧双主题 3D 静态面板。
- **未验证边界**：
  - `gemini-client.ts` 的线上真实 `GEMINI_API_KEY` 端到端调用（P0 Spike 使用的是宿主内置 Nano Banana 图像生成能力）。
  - 云端对象存储分发与用户传图异步 Worker 的生产部署（待下一阶段接通 `avatar_runs` 后端与存储桶）。
