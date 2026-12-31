import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { CLAUDE_PROVIDER_ID } from "@shared/providers";
import type { TaskGitHubCommitCredit } from "@shared/taskCommitCredit";
import { type PlacedSpec, worktreesDirOf } from "@shared/work";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fakeCrewmate, setup } from "../../../tests/helpers/crewHarness";
import { fakeSessionFactory } from "../../../tests/helpers/fakeSession";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { ForgeSignInStore } from "../forge/signInStore";
import type { SessionSpec } from "../session/session";
import { seedTask } from "../tasks/seedTask";
import { resolveCommitName } from "../workspace/commitName";
import { git } from "../workspace/git";
import { seedProject } from "../workspace/seedProject";
import { startConversations } from "./conversations";
import { computerForgesDir } from "./forges";
import { PlacedTasks } from "./placedTasks";

vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

const TASK = "task-meter-instructions";
const BRANCH = "fix/meter-instructions";
const REPO = "meter-docs";
const ORIGIN = "https://github.com/meter-labs/meter-docs.git";
const APPROVAL: TaskGitHubCommitCredit = {
  computerId: "workshop-mac",
  repoId: REPO,
  user: "84215",
  identity: { name: "Casey Meter", email: "84215+casey-meter@users.noreply.github.com" },
};
const GIT_NAME = "Casey Jones";
const GIT_EMAIL = "contributor@example.invalid";

beforeEach(() => {
  const home = scratchDir("infinitary-credit-test-home-");
  vi.stubEnv("HOME", home);
  vi.stubEnv("CFFIXED_USER_HOME", home);
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(home, ".claude"));
  vi.stubEnv("GIT_CONFIG_GLOBAL", join(home, ".gitconfig"));
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
});
afterEach(() => vi.unstubAllEnvs());

async function initializeGit(cwd: string) {
  mkdirSync(cwd, { recursive: true });
  await git(cwd, ["init", "-b", BRANCH]);
  await git(cwd, ["remote", "add", "origin", ORIGIN]);
  await git(cwd, ["config", "--local", "user.name", GIT_NAME]);
  await git(cwd, ["config", "--local", "user.email", GIT_EMAIL]);
}

async function expectUsualGitIdentity(spec: SessionSpec | undefined) {
  const env = spec?.shell?.env;
  if (!spec || !env) throw new Error("The task session started without its shell");
  const identities = await Promise.all(
    ["AUTHOR", "COMMITTER"].map((role) => git(spec.cwd, ["var", `GIT_${role}_IDENT`], { env })),
  );
  const expected = `${GIT_NAME} <${GIT_EMAIL}`;
  expect(identities.map((ident) => ident.split(">", 1)[0])).toEqual([expected, expected]);
}

// The approval belongs to its work placement, not to a task ID wherever it reopens (docs/forge.md).
it.each([
  ["computer", APPROVAL],
  ["project", { ...APPROVAL, computerId: null, repoId: "meter-firmware" }],
] as const)("leaves approval out of the session opened on a different %s", async (_, credit) => {
  const cwd = scratchDir("infinitary-moved-credit-");
  await initializeGit(cwd);
  const h = setup(fakeCrewmate(), {
    commitName: async (dir, _, credit) => credit?.identity ?? resolveCommitName(dir),
  });
  seedProject(h.db, {
    id: REPO,
    name: "Meter docs",
    path: cwd,
    origin: ORIGIN,
    delivery: "direct-pr",
  });
  seedTask(h.tasks, {
    id: TASK,
    title: "Update the battery instructions",
    repoId: REPO,
    repoDir: cwd,
    worktreeDir: cwd,
    branch: BRANCH,
    sessionFile: join(h.paths.fleetDir, "meter-instructions.jsonl"),
    status: "idle",
    shape: { kind: "fix", github_commit_credit: credit },
  });

  await h.supervisor.sessions.resumeTask(TASK, "lane-resume");
  const opened = h.sessionSpecs[0];
  await expectUsualGitIdentity(opened);
  expect(opened?.githubCommitCredit).toBeUndefined();
});

// GitHub keeps the account ID through a login rename; matching that ID alone would trust the old address.
it("opens a new worker shell with its usual identity when the carried address no longer matches", async () => {
  const dataDir = scratchDir("infinitary-worker-credit-");
  const tasks = new PlacedTasks(dataDir, worktreesDirOf(dataDir));
  await initializeGit(tasks.folders(TASK).work);
  const store = new ForgeSignInStore(computerForgesDir(dataDir));
  store.write("github.com", {
    user: APPROVAL.user,
    login: "casey-workshop",
    address: { name: "Casey Meter", email: "84215+casey-workshop@users.noreply.github.com" },
    token: "disposable-forge-fixture",
    scopes: ["repo"],
    createdAt: 1,
  });
  const factory = fakeSessionFactory("claude");
  const worker = await startConversations({
    dataDir,
    tasks,
    watchFactories: () => ({ claude: factory }),
    ask: async () => ({}),
    belowUi: false,
    log: () => {},
  });
  const spec: PlacedSpec = {
    binding: { backend: "claude", project: REPO },
    model: { provider: CLAUDE_PROVIDER_ID, id: "claude-haiku-4-5" },
    thinking: { level: "off" },
    instructions: "Update the battery instructions.",
    tools: [],
    appCommandTool: true,
  };
  try {
    await worker.host.answer("inf:session:open", [{ orderId: "open-baseline", task: TASK, spec }]);
    await worker.host.answer("inf:session:open", [
      {
        orderId: "open-approved-credit",
        task: TASK,
        spec: { ...spec, githubCommitCredit: APPROVAL },
      },
    ]);
    expect(factory.specs).toHaveLength(2);
    await expectUsualGitIdentity(factory.specs[1]);
  } finally {
    await worker.close();
  }
});
