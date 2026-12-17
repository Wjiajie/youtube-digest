import { createHash } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import {
  rigPackageManifestSchema,
  type RigPackageManifest,
} from "@blueprint/puppet-2d";

const SAFE_ID = /^[a-zA-Z0-9._-]+$/;
const SAFE_REL = /^[a-zA-Z0-9._/-]+$/;

const verifiedCache = new Map<string, { mtime: number; data: Buffer }>();

export function puppetRootDir(): string {
  return path.resolve(
    /* turbopackIgnore: true */
    process.env.COMPANION_PUPPET_DIR ||
      path.join(process.cwd(), "../../.local/puppets"),
  );
}

export async function listPuppetCharacters(): Promise<
  Array<{ id: string; name: string }>
> {
  const root = puppetRootDir();
  let entries: string[];
  try {
    entries = await readdir(/* turbopackIgnore: true */ root);
  } catch {
    return [];
  }
  const items: Array<{ id: string; name: string }> = [];
  for (const dir of entries) {
    if (!SAFE_ID.test(dir)) continue;
    try {
      const raw = await readFile(
        /* turbopackIgnore: true */ path.join(root, dir, "manifest.json"),
        "utf8",
      );
      const manifest = rigPackageManifestSchema.parse(JSON.parse(raw));
      items.push({ id: manifest.characterId, name: manifest.name });
    } catch {
      /* Ignore invalid or incomplete folders. */
    }
  }
  return items;
}

/**
 * Serves only manifest-audited, SHA-256 verified 2D puppet package files.
 * Prevents path traversal via realpath containment checks.
 */
export async function privatePuppetAsset(
  characterId: string,
  relativeFile: string,
): Promise<{ data: Buffer; contentType: string }> {
  if (
    !SAFE_ID.test(characterId) ||
    !SAFE_REL.test(relativeFile) ||
    relativeFile.includes("..") ||
    relativeFile.startsWith("/")
  ) {
    throw new Error("forbidden");
  }

  const root = await realpath(/* turbopackIgnore: true */ puppetRootDir());
  const charDir = await realpath(
    /* turbopackIgnore: true */ path.resolve(root, characterId),
  );
  const relDir = path.relative(root, charDir);
  if (relDir.startsWith("..") || path.isAbsolute(relDir)) {
    throw new Error("forbidden");
  }

  const manifestPath = await realpath(
    /* turbopackIgnore: true */ path.resolve(charDir, "manifest.json"),
  );
  if (path.relative(charDir, manifestPath) !== "manifest.json") {
    throw new Error("forbidden");
  }
  const manifestRaw = await readFile(
    /* turbopackIgnore: true */ manifestPath,
    "utf8",
  );
  const manifest: RigPackageManifest = rigPackageManifestSchema.parse(
    JSON.parse(manifestRaw),
  );

  if (relativeFile === "manifest.json") {
    return {
      data: Buffer.from(manifestRaw, "utf8"),
      contentType: "application/json; charset=utf-8",
    };
  }

  const expectedHash = manifest.files[relativeFile];
  if (!expectedHash) {
    throw new Error("not_found");
  }

  const filePath = await realpath(
    /* turbopackIgnore: true */ path.resolve(charDir, relativeFile),
  );
  const relFile = path.relative(charDir, filePath);
  if (relFile.startsWith("..") || path.isAbsolute(relFile)) {
    throw new Error("forbidden");
  }

  const info = await stat(/* turbopackIgnore: true */ filePath);
  const cached = verifiedCache.get(filePath);
  let data: Buffer;
  if (cached?.mtime === info.mtimeMs) {
    data = cached.data;
  } else {
    data = await readFile(/* turbopackIgnore: true */ filePath);
    const actualHash = createHash("sha256").update(data).digest("hex");
    if (actualHash !== expectedHash) {
      throw new Error("asset_hash_mismatch");
    }
    verifiedCache.set(filePath, { mtime: info.mtimeMs, data });
  }

  const contentType = relativeFile.endsWith(".json")
    ? "application/json; charset=utf-8"
    : relativeFile.endsWith(".webp")
      ? "image/webp"
      : "image/png";

  return { data, contentType };
}
