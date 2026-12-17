import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourceArg = process.argv.slice(2).find((arg) => !arg.startsWith("--"));
const puppetDir = path.resolve(
  sourceArg ?? path.join(root, ".local/puppets"),
);
await fs.mkdir(puppetDir, { recursive: true });
const resolvedDir = await fs.realpath(puppetDir);

const target = path.join(root, "apps/web/.env.local");
let content = await fs.readFile(target, "utf8").catch(() => "");
const entries = {
  ...(process.argv.includes("--local")
    ? { BLUEPRINT_COMPANION_STORAGE: "local" }
    : {}),
  COMPANION_PUPPET_DIR: resolvedDir.replaceAll("\\", "/"),
  COMPANION_WEB_ORIGIN: "http://127.0.0.1:3000",
  COMPANION_GATEWAY_URL: "ws://127.0.0.1:3191",
  COMPANION_GATEWAY_SECRET: randomBytes(32).toString("hex"),
  BLUEPRINT_COMPANION_ENABLED: "true",
  COMPANION_LOCAL_PREVIEW: "true",
};
for (const [name, value] of Object.entries(entries)) {
  if (
    (name === "BLUEPRINT_COMPANION_STORAGE" ||
      name === "COMPANION_PUPPET_DIR") &&
    new RegExp(`^${name}=`, "m").test(content)
  )
    content = content.replace(
      new RegExp(`^${name}=.*$`, "m"),
      `${name}=${JSON.stringify(value)}`,
    );
  else if (!new RegExp(`^${name}=`, "m").test(content))
    content += `\n${name}=${JSON.stringify(value)}`;
}
await fs.writeFile(target, content + "\n", { mode: 0o600 });
console.log(
  `Prepared 2D companion configuration in apps/web/.env.local (COMPANION_PUPPET_DIR=${resolvedDir}). Existing credentials preserved.`,
);
