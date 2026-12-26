import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const envFile = path.resolve(process.cwd(), ".env.local");
const env = { ...process.env };
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const key = m[1];
    if (key !== "HTTPS_PROXY" && key !== "HTTP_PROXY" && key !== "NO_PROXY") continue;
    if (env[key]) continue;
    const raw = m[2].trim();
    env[key] =
      (raw.startsWith('"') && raw.endsWith('"')) ||
      (raw.startsWith("'") && raw.endsWith("'"))
        ? raw.slice(1, -1)
        : raw;
  }
}

const nextBin = path.resolve(process.cwd(), "../../node_modules/next/dist/bin/next");
const child = spawn(
  process.execPath,
  ["--use-env-proxy", nextBin, "dev", ...process.argv.slice(2)],
  { stdio: "inherit", env },
);
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 0);
});
