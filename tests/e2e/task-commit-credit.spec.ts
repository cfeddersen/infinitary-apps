import { mkdirSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { joinHome } from "../../src/core/helper/join";
import { CONTRIBUTION_WORDS } from "../../src/shared/contributions";
import * as m from "../../src/shared/i18n/messages.generated";
import { scratchDir } from "../helpers/scratchDirs";
import { seedAccountAuth, seedAccountRegistry, seedAccountStore } from "./accountFixtures";
import { startContributionForge } from "./contributionForge";
import { startContributionWorld } from "./contributionWorld";
import { cardBody } from "./frames";
import { STUB_LOGIN, seedGitHubSignIn } from "./githubStub";
import { FIRST_CONTACT_TIMEOUT_MS } from "./helperContact";
import { type HelperRun, startHelper } from "./helperRun";
import { MOCK_PROVIDER_ID, mockModelsJson } from "./mockModels";
import { type Scenario, SPAWN_PROMPT_MARKER, STEER_PROMPT_MARKER } from "./mockProvider";
import { heroShot, windowShot } from "./pictures";
import { promptInput } from "./prompt";
import { isTaskRequest, sinceLastUser } from "./providerRequest";
import { taskKey } from "./rails";
import { cardSurface, showCard, shownCard } from "./stack";
import { starterFor } from "./starters";
import { focusOn, pressKey } from "./windowKeys";

const TITLE = m.cardTaskCommitCreditTitle();
const CONTRIBUTION = "Credit a contribution through sample-project";
const OTHER = "Update a different example through sample-project";
const FOLLOW_UP = "Read Git's identity again";
const ORIGINAL = "Example contributor <contributor@example.invalid>";
const ACCOUNT = `${STUB_LOGIN} <2+${STUB_LOGIN}@users.noreply.github.com>`;

const readGit =
  `printf 'DIR=%s\\nHEAD=%s\\nAUTHOR=%s\\nCOMMITTER=%s\\nCONFIG=%s\\n' ` +
  `"$PWD" "$(git rev-parse HEAD)" "$(git var GIT_AUTHOR_IDENT)" "$(git var GIT_COMMITTER_IDENT)" "$(git config user.email)"`;
const commit = `git commit --allow-empty -qm 'docs: credit the example' && git show -s --format='CREDIT=%an <%ae> / %cn <%ce>'`;

function scriptedContribution() {
  const readings = new Map<string, string[]>();
  const script: Scenario =
    () =>
    ({ body, isFirstmate, wantsStream, latestUserTail }) => {
      if (isFirstmate || !wantsStream) return undefined;
      const title = [CONTRIBUTION, OTHER].find((name) => isTaskRequest(body, name));
      if (!title) return undefined;
      const last = sinceLastUser(body).results.at(-1);
      if (last) {
        if (last.includes("DIR=")) {
          const old = readings.get(title) ?? [];
          readings.set(title, [...old, last]);
          if (title === CONTRIBUTION && old.length === 0)
            return { calls: [{ name: "check_change", args: { commitCredit: true } }] };
        }
        return { text: "Git's reading is recorded." };
      }
      return {
        calls: [
          {
            name: "bash",
            args: {
              command:
                (latestUserTail.includes(FOLLOW_UP) ||
                  latestUserTail.includes(m.cardTaskCommitCreditDecline())) &&
                title === CONTRIBUTION
                  ? `${readGit}; ${commit}`
                  : readGit,
              description: "Read Git attribution in the disposable task shell",
            },
          },
        ],
      };
    };
  return { script, readings };
}

async function send(page: Page, text: string) {
  const prompt = promptInput(page);
  await prompt.fill(text);
  await prompt.press("Enter");
}

function readingValue(reading: string, key: string): string {
  const value = reading.split("\n").find((line) => line.startsWith(`${key}=`));
  if (!value) throw new Error(`Git did not return ${key}: ${reading}`);
  return value.slice(key.length + 1);
}

async function taskIdle(page: Page, title: string) {
  const key = await taskKey(page, title);
  await expect
    .poll(
      () =>
        page.evaluate(
          async (key) =>
            (await window.infinitary.tasks.board()).tasks.find((task) => task.key === key)
              ?.activity,
          key,
        ),
      { timeout: 30_000 },
    )
    .toBe("idle");
}

// The contribution-credit request requires approval for this task alone. The forge and model
// are disposable; the app opens the task sessions and Git makes and reads the actual commit.
for (const approve of [true, false]) {
  test(`a contributor can ${approve ? "approve" : "decline"} the private commit address by keyboard`, async () => {
    test.setTimeout(120_000);
    const { script, readings } = scriptedContribution();
    const world = await startContributionWorld(true, [script]);
    try {
      const { app, page } = world.app;
      const destination = CONTRIBUTION_WORDS.destinationTitle(world.repo.name);
      await showCard(page, destination);
      await shownCard(page, destination)
        .getByRole("button", { name: CONTRIBUTION_WORDS.contribute, exact: true })
        .click();
      const connection = () =>
        page.evaluate(async () =>
          (await window.infinitary.forges.list()).signIns.find((row) => row.host === "github.com"),
        );
      await expect
        .poll(async () => (await connection())?.accountAddress?.email)
        .toBe(`2+${STUB_LOGIN}@users.noreply.github.com`);
      const setting = (await connection())?.commitIdentity;
      expect(setting).toBeNull();

      await send(page, `${SPAWN_PROMPT_MARKER} ${CONTRIBUTION}`);
      await expect.poll(() => readings.get(CONTRIBUTION)?.length, { timeout: 45_000 }).toBe(1);
      await showCard(page, TITLE);
      await expect(cardBody(page, TITLE).getByText(ACCOUNT, { exact: true })).toBeVisible();
      const before = readings.get(CONTRIBUTION)?.[0] ?? "";
      expect(readingValue(before, "AUTHOR")).toContain(ORIGINAL);
      expect(readingValue(before, "COMMITTER")).toContain(ORIGINAL);

      const evidence = process.env.INFINITARY_TASK_EVIDENCE_DIR;
      if (approve && evidence && test.info().repeatEachIndex === 0) {
        for (const [width, height, size] of [
          [1440, 1000, "desktop"],
          [960, 640, "minimum"],
        ] as const) {
          await app.evaluate(
            ({ BrowserWindow }, { width, height }) =>
              BrowserWindow.getAllWindows()[0]?.setSize(width, height),
            { width, height },
          );
          await windowShot(page, join(evidence, `commit-credit-after-${size}.png`));
        }
        if (process.env.INFINITARY_COMMIT_CREDIT_HERO)
          await heroShot(app, page, {
            region: cardSurface(page),
            name: "task-github-commit-credit",
          });
      }
      const choice = shownCard(page, TITLE).getByRole("button", {
        name: approve ? m.cardTaskCommitCreditApprove() : m.cardTaskCommitCreditDecline(),
        exact: true,
      });
      await focusOn(choice, { focusVisible: true });
      await pressKey(choice, "Enter");
      await expect(shownCard(page, TITLE)).not.toBeVisible();
      await taskIdle(page, CONTRIBUTION);
      if (approve) await send(page, `${STEER_PROMPT_MARKER} ${CONTRIBUTION}: ${FOLLOW_UP}`);
      const last = () => readings.get(CONTRIBUTION)?.find((line) => line.includes("CREDIT="));
      await expect.poll(last, { timeout: 45_000 }).toBeDefined();
      const after = last() ?? "";
      const identity = approve ? ACCOUNT : ORIGINAL;
      expect(readingValue(after, "DIR")).toBe(readingValue(before, "DIR"));
      expect(readingValue(after, "HEAD")).toBe(readingValue(before, "HEAD"));
      expect(readingValue(after, "CONFIG")).toBe("contributor@example.invalid");
      expect(readingValue(after, "CREDIT")).toBe(`${identity} / ${identity}`);
      expect((await connection())?.commitIdentity).toBeNull();

      if (approve) {
        await send(page, `${SPAWN_PROMPT_MARKER} ${OTHER}`);
        await expect.poll(() => readings.get(OTHER)?.length, { timeout: 45_000 }).toBe(1);
        const other = readings.get(OTHER)?.[0] ?? "";
        expect(readingValue(other, "AUTHOR")).toContain(ORIGINAL);
        expect(readingValue(other, "COMMITTER")).toContain(ORIGINAL);
      }
    } finally {
      await world.close();
    }
  });
}

const WORK_LOGIN = "octo-workshop";
const WORK_PROFILE = { id: 2, login: WORK_LOGIN };
const WORK_CREDIT = `${WORK_LOGIN} <2+${WORK_LOGIN}@users.noreply.github.com>`;
const WORK_MODEL = starterFor("xai", "medium");

function workModels(port: number): string {
  const original = JSON.parse(mockModelsJson(port));
  return JSON.stringify({
    providers: {
      ...original.providers,
      xai: {
        ...original.providers[MOCK_PROVIDER_ID],
        models: [{ id: WORK_MODEL, name: "Mock Grok", input: ["text"] }],
      },
    },
  });
}

function seedWorkModel(dataDir: string, port: number) {
  const account = {
    id: "acct_commit_credit",
    providerId: "xai",
    kind: "api_key" as const,
    label: "Workshop",
    enabled: true,
    createdAt: 1,
  };
  seedAccountStore(dataDir, account.providerId, account.id);
  seedAccountAuth(dataDir, account.providerId, account.id, {
    xai: { type: "api_key", key: "disposable-key" },
  });
  seedAccountRegistry(dataDir, [account]);
  mkdirSync(join(dataDir, "pi-base"), { recursive: true });
  writeFileSync(join(dataDir, "pi-base", "models.json"), workModels(port));
}

// The captain chose coverage wherever tasks run. The same GitHub account has a newer
// login on the worker, so the home’s older address cannot satisfy this journey.
test("the approval uses the paired work computer’s own GitHub sign-in", async () => {
  test.setTimeout(120_000);
  const { script, readings } = scriptedContribution();
  const world = await startContributionWorld(true, [script], workModels);
  const workForge = await startContributionForge(WORK_PROFILE);
  const env = {
    ...workForge.env,
    GIT_CONFIG_GLOBAL: join(world.homeDir, ".gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
    PI_OFFLINE: "1",
  };
  const previous = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  let worker: HelperRun | undefined;
  try {
    const { app, page } = world.app;
    const destination = CONTRIBUTION_WORDS.destinationTitle(world.repo.name);
    await showCard(page, destination);
    await shownCard(page, destination)
      .getByRole("button", { name: CONTRIBUTION_WORDS.contribute, exact: true })
      .click();
    const port = world.app.mockProvider?.port;
    if (!port) throw new Error("The stand-in model is not listening");
    const dataDir = scratchDir("infinitary-credit-work-computer-");
    seedWorkModel(dataDir, port);
    seedGitHubSignIn(dataDir);
    const invite = await page.evaluate(() => window.infinitary.devices.invite({ kind: "work" }));
    const joined = await joinHome({
      text: invite.link,
      dataDir,
      io: { say: () => {}, ask: async () => "yes" },
      device: { name: "Workshop Mac", user: { name: "builder", uid: userInfo().uid + 1000 } },
      timeoutMs: 5_000,
    });
    if (!joined.ok) throw new Error(joined.reason);
    Object.assign(process.env, env);
    const started = startHelper({ dataDir, say: () => {}, retryMs: [50], log: () => {} });
    if (!started.ok) throw new Error(started.reason);
    worker = started.run;
    await expect
      .poll(() => worker?.state().contact, { timeout: FIRST_CONTACT_TIMEOUT_MS })
      .toBe("in-reach");
    const deviceId = joined.grant.deviceId;
    await expect
      .poll(
        () =>
          page.evaluate(
            async (id) =>
              (await window.infinitary.devices.signIns())
                .find((row) => row.deviceId === id)
                ?.signIns?.forges?.signIns.find((row) => row.host === "github.com")?.accountAddress
                ?.email,
            deviceId,
          ),
        { timeout: FIRST_CONTACT_TIMEOUT_MS },
      )
      .toBe(`2+${WORK_LOGIN}@users.noreply.github.com`);
    await page.evaluate(
      ({ repoId, deviceId }) => window.infinitary.devices.runsOn(repoId, deviceId),
      { repoId: world.repo.id, deviceId },
    );

    await send(page, `${SPAWN_PROMPT_MARKER} ${CONTRIBUTION}`);
    await expect.poll(() => readings.get(CONTRIBUTION)?.length, { timeout: 45_000 }).toBe(1);
    await showCard(page, TITLE);
    await expect(cardBody(page, TITLE).getByText(WORK_CREDIT, { exact: true })).toBeVisible();
    const evidence = process.env.INFINITARY_TASK_EVIDENCE_DIR;
    if (evidence && test.info().repeatEachIndex === 0) {
      await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0]?.setSize(960, 640),
      );
      await windowShot(page, join(evidence, "commit-credit-after-work-computer.png"));
    }
    const before = readings.get(CONTRIBUTION)?.[0] ?? "";
    const choice = shownCard(page, TITLE).getByRole("button", {
      name: m.cardTaskCommitCreditApprove(),
      exact: true,
    });
    await focusOn(choice, { focusVisible: true });
    await pressKey(choice, "Enter");
    await expect(shownCard(page, TITLE)).not.toBeVisible();
    await taskIdle(page, CONTRIBUTION);
    await send(page, `${STEER_PROMPT_MARKER} ${CONTRIBUTION}: ${FOLLOW_UP}`);
    const result = () => readings.get(CONTRIBUTION)?.find((line) => line.includes("CREDIT="));
    await expect.poll(result, { timeout: 45_000 }).toBeDefined();
    const after = result() ?? "";
    expect(readingValue(after, "DIR")).toBe(readingValue(before, "DIR"));
    expect(readingValue(after, "HEAD")).toBe(readingValue(before, "HEAD"));
    expect(readingValue(after, "CONFIG")).toBe("contributor@example.invalid");
    expect(readingValue(after, "CREDIT")).toBe(`${WORK_CREDIT} / ${WORK_CREDIT}`);
    const home = await page.evaluate(async () =>
      (await window.infinitary.forges.list()).signIns.find((row) => row.host === "github.com"),
    );
    expect(home?.accountAddress?.email).toBe(`2+${STUB_LOGIN}@users.noreply.github.com`);
    expect(home?.commitIdentity).toBeNull();
  } finally {
    try {
      await worker?.stop();
      await workForge.close();
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await world.close();
    }
  }
});
