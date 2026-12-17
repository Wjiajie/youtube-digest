import { readFile } from "node:fs/promises";
import path from "node:path";
import { runPuppetBuildJob } from "./job.ts";

function parseArgs(argv: string[]) {
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]!;
    if (key.startsWith("--") && argv[i + 1]) {
      args[key.slice(2)] = argv[++i]!;
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const characterId = args.id ?? "companion-v1";
  const name = args.name ?? "蓝图管家";
  const outputDir = path.resolve(args.out ?? ".local/puppets/companion-v1");
  const fromLayers = args["from-layers"] ? path.resolve(args["from-layers"]) : undefined;
  const inputPath = args.input ? path.resolve(args.input) : undefined;

  const inputImage = inputPath
    ? { data: await readFile(inputPath), mimeType: "image/png" }
    : undefined;

  const result = await runPuppetBuildJob({
    characterId,
    name,
    outputDir,
    pregeneratedLayersDir: fromLayers,
    inputImage,
    styleBrief: args.brief,
    apiKey: process.env.GEMINI_API_KEY,
    model: args.model,
    onProgress: (stage, detail) => console.log(`[puppet-pipeline] ${stage}: ${detail}`),
  });

  console.log(
    `Built 2D puppet "${result.rig.name}" (${result.rig.parts.length} parts, ${result.rig.physicsChains.length} physics chains) -> ${outputDir}`,
  );
}

main().catch((error) => {
  console.error("[puppet-pipeline] failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});
