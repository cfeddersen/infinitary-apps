import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { freshDatabase } from "../../../tests/helpers/database";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { appPathsFor } from "../paths";
import { seedTask } from "../tasks/seedTask";
import { TaskService } from "../tasks/taskService";
import { git } from "../workspace/git";
import { seedProject } from "../workspace/seedProject";
import { WorkspaceService } from "../workspace/workspaceService";
import type { CrewSupervisorOptions } from "./crewSupervisorOptions";
import { SettleFacts } from "./settleCardFacts";

vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);
vi.setConfig({ testTimeout: 10_000 });

async function meterChange(workingBranch: "main" | "beta") {
  const workspace = new WorkspaceService(appPathsFor(scratchDir("pull-request-lines-")), {
    workingBranch: () => workingBranch,
  });
  const repoDir = await workspace.ensureDefaultRepo();
  const commit = async (subject: string, file: string, content: string) => {
    writeFileSync(join(repoDir, file), content);
    await git(repoDir, ["add", file]);
    await git(repoDir, ["commit", "-m", subject]);
  };
  await commit("docs: document meter units", "meter.md", "Monthly totals are in megawatt-hours.\n");
  await git(repoDir, ["switch", "-c", "beta"]);
  await commit("feat: collect monthly readings", "readings.csv", "month,total\nApril,24\nMay,39\n");
  const branch = "inf/meter-unit";
  await git(repoDir, ["switch", "-c", branch]);
  await commit("fix: correct meter units", "meter.md", "Monthly totals are in kilowatt-hours.\n");
  const headSha = await git(repoDir, ["rev-parse", "HEAD"]);

  const db = freshDatabase();
  seedProject(db, {
    id: "meter",
    path: repoDir,
    name: "Meter",
    origin: "https://github.com/octo/meter.git",
    delivery: "direct-pr",
  });
  const tasks = new TaskService({ db, strict: true });
  const id = "meter-unit";
  seedTask(tasks, {
    id,
    title: "Correct the meter unit",
    status: "idle",
    repoId: "meter",
    repoDir,
    branch,
  });
  const facts = new SettleFacts(
    { tasks, workspace, repos: { get: () => undefined } } as unknown as CrewSupervisorOptions,
    { now: () => 3_000, taskDelivery: () => "direct-pr", reviewOpen: () => false },
  );
  return {
    target(prBase: "main" | "beta") {
      tasks.delivery.recordChangeEvidence(id, {
        prNumber: 71,
        prUrl: "https://github.com/octo/meter/pull/71",
        prBase,
        headSha,
      });
    },
    lines: () => facts.strip(id)?.match(/data-fact="lines"[^>]*><span[^>]*>([^<]+)/)?.[1],
  };
}

// The reported merge-card defect: a pull request counts from its host target,
// even when a task or project would normally compare from another branch.
it.each([
  { target: "main", configured: "beta", expected: "+4 −1" },
  { target: "beta", configured: "main", expected: "+1 −1" },
] as const)(
  "counts from a pull request targeting $target, not configured $configured",
  async ({ target, configured, expected }) => {
    const change = await meterChange(configured);
    change.target(target);
    await expect.poll(change.lines).toBe(expected);
  },
);

it("does not present a previous target’s count after retargeting the same head", async () => {
  const change = await meterChange("main");
  change.target("main");
  await expect.poll(change.lines).toBe("+4 −1");
  change.target("beta");
  expect(change.lines()).toBeUndefined();
  await expect.poll(change.lines).toBe("+1 −1");
});
