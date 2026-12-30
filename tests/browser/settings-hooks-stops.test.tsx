import type { HookRow } from "@shared/hooks";
import * as m from "@shared/i18n/messages.generated";
import { expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { fakeBridge } from "./bridge";
import { freshHome } from "./freshHome";
import { openSize, openWindow } from "./window";

/**
 * INF-23700: a hook turned on with no copy of the script it runs stops its
 * calls until the person turns it on again (docs/hooks.md, "Kept copies"),
 * so its row says that, never that the approved copy keeps running.
 */

const hook = {
  id: "project-guard",
  source: "project" as const,
  project: { id: "shop", name: "shop" },
  origin: "/Users/sam/shop/.claude/settings.json",
  event: "PreToolUse" as const,
  matcher: "Bash",
  type: "command",
  command: "python3 guard.py",
  timeout: 60,
};

const ROW: HookRow = {
  hook: {
    ...hook,
    files: [{ path: "/Users/sam/shop/guard.py", sha256: "a".repeat(64), size: 40, exec: false }],
    parts: ["python3 ", { file: 0 }],
    fingerprint: "now",
  },
  state: "changed",
  approved: { ...hook, files: [], parts: [hook.command], fingerprint: "before", approvedAt: 1 },
  stops: true,
};

test("Hooks says a hook turned on with no copy of its script stops its calls", async () => {
  await openSize();
  const bridge = fakeBridge({
    ...freshHome(),
    "inf:settings:hooks:get": { enabled: true, rows: [ROW], written: [], organization: [] },
  });
  await openWindow(bridge);
  await userEvent.click(page.getByRole("button", { name: "Settings", exact: true }));
  await expect.element(page.getByText(m.settingsHooksStopsNote())).toBeVisible();
  await expect.element(page.getByText(m.settingsHooksChangedNote())).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: m.settingsHooksTurnOnAgain() }))
    .toBeVisible();
});
