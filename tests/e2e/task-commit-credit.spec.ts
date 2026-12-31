import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { CONTRIBUTION_WORDS } from "../../src/shared/contributions";
import * as m from "../../src/shared/i18n/messages.generated";
import { startContributionWorld } from "./contributionWorld";
import { cardBody } from "./frames";
import { STUB_LOGIN } from "./githubStub";
import { type Scenario, SPAWN_PROMPT_MARKER, STEER_PROMPT_MARKER } from "./mockProvider";
import { heroShot, windowShot } from "./pictures";
import { promptInput } from "./prompt";
import { isTaskRequest, sinceLastUser } from "./providerRequest";
import { taskKey } from "./rails";
import { cardSurface, showCard, shownCard } from "./stack";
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
                latestUserTail.includes(FOLLOW_UP) && title === CONTRIBUTION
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
      await send(page, `${STEER_PROMPT_MARKER} ${CONTRIBUTION}: ${FOLLOW_UP}`);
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
