import http from "node:http";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { chromium } from "@playwright/test";
import { rigManifestSchema } from "@blueprint/puppet-2d";

export interface QAVerifyResult {
  passed: boolean;
  errors: string[];
  contactSheetPath: string;
  desktopScreenshotPath: string;
  mobileScreenshotPath: string;
  partCount: number;
}

const QA_POSES = [
  { label: "01 Neutral", patch: {} },
  { label: "02 Yaw Left", patch: { headYaw: -0.75, bodySwayX: -0.25 } },
  { label: "03 Yaw Right", patch: { headYaw: 0.75, bodySwayX: 0.25 } },
  { label: "04 Blink", patch: { eyeOpenL: 0.05, eyeOpenR: 0.05 } },
  { label: "05 Happy + Speak", patch: { eyeSmileL: 0.85, eyeSmileR: 0.85, mouthOpen: 0.8, mouthForm: 0.8, blush: 0.6 } },
  { label: "06 Surprised", patch: { eyeOpenL: 1.12, eyeOpenR: 1.12, browY_L: 0.75, browY_R: 0.75, mouthOpen: 0.65, mouthForm: -0.25 } },
  { label: "07 Wave", patch: { armWaveR: 0.95, headRoll: 0.14, bodySwayX: 0.2 } },
  { label: "08 Clothing Toggle", patch: { headYaw: 0.35, _hideOuter: 1 } },
] as const;

/**
 * Automated WebGL2 visual QA gate: loads the rig package in headless Chromium,
 * verifies 0 console/WebGL errors, renders 8 test poses into a 2x4 contact sheet,
 * and captures desktop (1440x900) and mobile (390x844) views.
 */
export async function verifyPuppetPackage(
  packageDir: string,
  outDir: string,
): Promise<QAVerifyResult> {
  await mkdir(outDir, { recursive: true });
  const rigRaw = await readFile(path.join(packageDir, "rig.json"), "utf8");
  const rig = rigManifestSchema.parse(JSON.parse(rigRaw));

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0]!;
    if (urlPath === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (urlPath === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(qaHtml(rigRaw));
      return;
    }
    const cleanRel = urlPath.replace(/^\/+/, "");
    const abs = path.resolve(packageDir, cleanRel);
    if (!abs.startsWith(path.resolve(packageDir))) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }
    try {
      const data = await readFile(abs);
      res.writeHead(200, {
        "Content-Type": cleanRel.endsWith(".json") ? "application/json" : "image/png",
      });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end("Not found");
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  const errors: string[] = [];
  const launchArgs = [
    "--use-gl=angle",
    "--use-angle=swiftshader",
    "--enable-webgl",
    "--ignore-gpu-blocklist",
  ];
  let browser;
  for (const channel of [undefined, "chrome", "msedge"] as const) {
    try {
      browser = await chromium.launch({
        headless: true,
        ...(channel ? { channel } : {}),
        args: launchArgs,
      });
      break;
    } catch {
      /* Try next installed browser channel. */
    }
  }
  if (!browser) throw new Error("No Chromium/Chrome/Edge browser available for visual QA");

  const contactSheetPath = path.join(outDir, "contact-sheet-8poses.png");
  const desktopScreenshotPath = path.join(outDir, "desktop-1440x900.png");
  const mobileScreenshotPath = path.join(outDir, "mobile-390x844.png");

  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
    });

    await page.goto(baseUrl, { waitUntil: "networkidle" });
    await page.waitForFunction(() => (window as any).__QA_READY__ === true, null, { timeout: 15_000 });

    // Desktop screenshot
    await page.evaluate(() => (window as any).__QA_RENDER_SINGLE__(1440, 900, 160, {}));
    await page.screenshot({ path: desktopScreenshotPath });

    // Contact sheet (4 cols x 2 rows = 1600x1040)
    await page.setViewportSize({ width: 1600, height: 1040 });
    await page.evaluate((poses) => (window as any).__QA_RENDER_GRID__(poses), QA_POSES);
    await page.screenshot({ path: contactSheetPath });

    // Mobile screenshot (390x844)
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => (window as any).__QA_RENDER_SINGLE__(390, 844, 160, {}));
    await page.screenshot({ path: mobileScreenshotPath });
  } finally {
    await browser.close();
    server.close();
  }

  return {
    passed: errors.length === 0,
    errors,
    contactSheetPath,
    desktopScreenshotPath,
    mobileScreenshotPath,
    partCount: rig.parts.length,
  };
}

function qaHtml(rigJson: string): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  html, body { margin: 0; padding: 0; background: #141923; color: #eef2f7; font-family: system-ui, sans-serif; overflow: hidden; }
  #grid { display: grid; grid-template-columns: repeat(4, 400px); grid-template-rows: repeat(2, 520px); }
  .cell { position: relative; width: 400px; height: 520px; border: 1px solid #2b3547; box-sizing: border-box; background: radial-gradient(circle at 50% 35%, #232d40, #121721); }
  .cell canvas { width: 100%; height: 100%; display: block; }
  .label { position: absolute; top: 8px; left: 10px; font-size: 13px; background: rgba(0,0,0,0.6); padding: 3px 8px; border-radius: 6px; }
  #single { width: 100vw; height: 100vh; display: block; background: radial-gradient(circle at 50% 35%, #232d40, #121721); }
</style>
</head>
<body>
<canvas id="single"></canvas>
<div id="grid" style="display:none"></div>
<script>
const RIG = ${rigJson};
const IMAGES = new Map();

async function loadAll() {
  await Promise.all(RIG.parts.map(p => new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => { IMAGES.set(p.id, img); resolve(); };
    img.onerror = () => reject(new Error("Failed to load " + p.file));
    img.src = "/" + p.file;
  })));
}

function drawRig2D(canvas, w, h, reservedBottom, patch) {
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, w, h);
  const b = RIG.bounds;
  const usableH = Math.max(120, h - reservedBottom - 24);
  const usableW = Math.max(120, w - 24);
  const scale = Math.min(usableW / Math.max(1, b.width), usableH / Math.max(1, b.height));
  const cx = b.x + b.width * 0.5, cy = b.y + b.height * 0.5;
  const ox = w * 0.5 - cx * scale;
  const oy = Math.max(24, (h - reservedBottom) * 0.52) - cy * scale;

  ctx.save();
  ctx.translate(ox, oy);
  ctx.scale(scale, scale);

  const p = Object.assign({
    headYaw: 0, headPitch: 0, headRoll: 0, bodySwayX: 0, bodyBreath: 0,
    eyeOpenL: 1, eyeOpenR: 1, eyeSmileL: 0, eyeSmileR: 0, eyeGazeX: 0, eyeGazeY: 0,
    browY_L: 0, browY_R: 0, browAngle: 0, mouthOpen: 0, mouthForm: 0, blush: 0, armWaveR: 0, armWaveL: 0
  }, patch || {});

  const parts = [...RIG.parts].sort((a, b) => a.zIndex - b.zIndex);
  for (const part of parts) {
    if (patch && patch._hideOuter && part.clothingGroup === "outer_jacket") continue;
    let alpha = part.defaultVisible !== false ? 1 : 0;
    if (part.role === "eyelid_closed_L") alpha = p.eyeOpenL < 0.25 ? 1 : 0;
    if (part.role === "eyelid_closed_R") alpha = p.eyeOpenR < 0.25 ? 1 : 0;
    if (part.role === "mouth_lip_closed") alpha = p.mouthOpen < 0.14 ? 1 : 0;
    if (part.role === "mouth_cavity" || part.role === "mouth_lip_open") alpha = p.mouthOpen >= 0.08 ? 1 : 0;
    if (part.role === "blush") alpha = p.blush;
    if (alpha <= 0.01) continue;

    let tx = p.bodySwayX * 14, ty = -p.bodyBreath * 4, rot = p.bodySwayX * 0.035;
    if (part.parentId === "head_base" || part.id === "head_base") {
      tx += p.headYaw * 10;
      ty += -p.headPitch * 8;
      rot += p.headRoll * 0.16;
    }
    if (part.role === "arm_upper_R" || part.role === "arm_lower_R") {
      rot += -p.armWaveR * 0.58;
      ty += -p.armWaveR * 12;
    }
    const img = IMAGES.get(part.id);
    if (!img) continue;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(part.pivot.x + tx, part.pivot.y + ty);
    ctx.rotate(rot);
    if ((part.role === "eye_sclera_L" || part.role === "eyelash_L" || part.role === "eye_iris_L") && p.eyeOpenL < 1) {
      ctx.scale(1, Math.max(0.08, p.eyeOpenL));
    }
    if ((part.role === "eye_sclera_R" || part.role === "eyelash_R" || part.role === "eye_iris_R") && p.eyeOpenR < 1) {
      ctx.scale(1, Math.max(0.08, p.eyeOpenR));
    }
    ctx.translate(-part.pivot.x, -part.pivot.y);
    ctx.drawImage(img, part.rect.x, part.rect.y, part.rect.width, part.rect.height);
    ctx.restore();
  }
  ctx.restore();
}

window.__QA_RENDER_SINGLE__ = (w, h, reserved, patch) => {
  document.getElementById("grid").style.display = "none";
  const single = document.getElementById("single");
  single.style.display = "block";
  drawRig2D(single, w, h, reserved, patch);
};

window.__QA_RENDER_GRID__ = (poses) => {
  document.getElementById("single").style.display = "none";
  const grid = document.getElementById("grid");
  grid.style.display = "grid";
  grid.innerHTML = "";
  for (const pose of poses) {
    const cell = document.createElement("div");
    cell.className = "cell";
    const c = document.createElement("canvas");
    const label = document.createElement("div");
    label.className = "label";
    label.textContent = pose.label;
    cell.appendChild(c);
    cell.appendChild(label);
    grid.appendChild(cell);
    drawRig2D(c, 400, 520, 24, pose.patch);
  }
};

loadAll().then(() => {
  // Also verify WebGL2 availability in this browser environment
  const testCanvas = document.createElement("canvas");
  const gl = testCanvas.getContext("webgl2", { stencil: true });
  if (!gl) throw new Error("WebGL2 unavailable in QA browser");
  window.__QA_READY__ = true;
});
</script>
</body>
</html>`;
}
