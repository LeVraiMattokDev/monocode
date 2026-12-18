import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 900, height: 600 } });

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "platform", { get: () => "Win32" });
    localStorage.setItem("monocode.insetLayout", "1");
    localStorage.setItem("monocode.sessionSidebarOpen", "1");
  });
});

test("a narrow window starts with the sidebar closed and Ctrl+B still opens it", async ({
  page,
}) => {
  await page.goto("/tests/browser/screens.html");
  const sidebar = page.locator(".inset-sidebar");
  await expect(
    page.getByRole("button", { name: /^Toggle Sidebar/ }),
  ).toBeVisible();
  await expect(sidebar).toHaveCount(0);

  await page.keyboard.press("Control+b");
  await expect(sidebar).toBeVisible();

  // Widening the window restores the saved choice (open).
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(sidebar).toBeVisible();
  await page.setViewportSize({ width: 900, height: 600 });
  await expect(sidebar).toHaveCount(0);
  expect(
    await page.evaluate(() =>
      localStorage.getItem("monocode.sessionSidebarOpen"),
    ),
  ).toBe("1");
});
