import { spawnSync } from "node:child_process";
import process from "node:process";

// The one observation this branch asks for: which file a hook line starts.
if (process.argv[2] === "shell") {
  const run = spawnSync(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      "--disable-console-intercept",
      "src/core/hooks/whichProgram.integration.test.ts",
    ],
    { stdio: "inherit" },
  );
  process.exit(run.status ?? 1);
}
