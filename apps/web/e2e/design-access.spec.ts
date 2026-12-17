import { expect, test } from "@playwright/test";

for (const path of ["/design/companion", "/design/companion?settings=1"]) test(`internal specimen ${path} is not exposed by the production build`, async ({ page }) => {
  const response = await page.goto(path);
  expect(response?.status()).toBe(404);
});
