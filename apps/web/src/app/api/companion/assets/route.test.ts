import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET } from "./route";

const fixture = vi.hoisted(() => ({
  actor: vi.fn(),
  asset: vi.fn(),
  list: vi.fn(),
}));

vi.mock("@/lib/supabase/request", () => ({
  resolveRequestActor: fixture.actor,
}));
vi.mock("@/lib/companion/assets", () => ({
  privatePuppetAsset: fixture.asset,
  listPuppetCharacters: fixture.list,
}));

beforeEach(() => {
  vi.clearAllMocks();
  fixture.actor.mockResolvedValue({ ok: false });
  fixture.asset.mockResolvedValue({
    data: Buffer.from('{"schemaVersion":1}'),
    contentType: "application/json; charset=utf-8",
  });
  fixture.list.mockResolvedValue([{ id: "companion-v1", name: "小蓝" }]);
});

afterEach(() => vi.unstubAllEnvs());

it.each(["production", "test"])(
  "never bypasses account authentication in %s",
  async (mode) => {
    vi.stubEnv("NODE_ENV", mode);
    vi.stubEnv("COMPANION_LOCAL_PREVIEW", "true");
    expect(
      (
        await GET(
          new Request(
            "http://127.0.0.1:3000/api/companion/assets?character=companion-v1&file=rig.json",
          ),
        )
      ).status,
    ).toBe(401);
    expect(fixture.asset).not.toHaveBeenCalled();
  },
);

it("requires an explicit development opt-in even on loopback", async () => {
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("COMPANION_LOCAL_PREVIEW", "false");
  expect(
    (
      await GET(
        new Request(
          "http://127.0.0.1:3000/api/companion/assets?character=companion-v1&file=rig.json",
        ),
      )
    ).status,
  ).toBe(401);
  expect(fixture.asset).not.toHaveBeenCalled();
});

it("allows opted-in loopback development review with private cache headers", async () => {
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("COMPANION_LOCAL_PREVIEW", "true");
  const result = await GET(
    new Request(
      "http://127.0.0.1:3000/api/companion/assets?character=companion-v1&file=rig.json",
    ),
  );
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toContain("no-store");
  expect(result.headers.get("content-type")).toContain("application/json");
  expect(fixture.asset).toHaveBeenCalledWith("companion-v1", "rig.json");
});

it("lists available 2D characters when list=1 is requested", async () => {
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("COMPANION_LOCAL_PREVIEW", "true");
  const result = await GET(
    new Request("http://127.0.0.1:3000/api/companion/assets?list=1"),
  );
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({
    ok: true,
    characters: [{ id: "companion-v1", name: "小蓝" }],
  });
});

it("does not permit the development opt-in for a public hostname", async () => {
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("COMPANION_LOCAL_PREVIEW", "true");
  expect(
    (
      await GET(
        new Request(
          "http://example.test/api/companion/assets?character=companion-v1&file=rig.json",
        ),
      )
    ).status,
  ).toBe(401);
});
