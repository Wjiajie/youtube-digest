import { resolveRequestActor } from "@/lib/supabase/request";
import {
  listPuppetCharacters,
  privatePuppetAsset,
} from "@/lib/companion/assets";
import { localCompanionMode } from "@/lib/companion/local-config";

export const runtime = "nodejs";

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const host = url.hostname;
    const localPreview =
      process.env.NODE_ENV === "development" &&
      (localCompanionMode() || process.env.COMPANION_LOCAL_PREVIEW === "true") &&
      ["localhost", "127.0.0.1", "[::1]"].includes(host);

    if (!localPreview) {
      const identity = await resolveRequestActor();
      if (!identity.ok) return new Response("Unauthorized", { status: 401 });
    }

    if (url.searchParams.get("list") === "1") {
      const characters = await listPuppetCharacters();
      return Response.json(
        { ok: true, characters },
        {
          headers: {
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
          },
        },
      );
    }

    const character = url.searchParams.get("character") ?? "";
    const file = url.searchParams.get("file") ?? "";
    const asset = await privatePuppetAsset(character, file);

    return new Response(new Uint8Array(asset.data), {
      headers: {
        "Content-Type": asset.contentType,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    return new Response("Companion 2D puppet asset unavailable", {
      status: 404,
      headers: { "Cache-Control": "private, no-store" },
    });
  }
}
