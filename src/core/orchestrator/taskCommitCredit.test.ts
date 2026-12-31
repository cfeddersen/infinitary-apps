import * as m from "@shared/i18n/messages.generated";
import { expect, it } from "vitest";
import {
  endTurn,
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
  setup,
  tick,
} from "../../../tests/helpers/crewHarness";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { seedProject } from "../workspace/seedProject";

fakeCrewTimersEachTest();

const connected = {
  user: "84215",
  revision: "github-sign-in",
  identity: { name: "Casey Meter", email: "84215+casey-meter@users.noreply.github.com" },
};

async function contributor(signIn: () => typeof connected | undefined) {
  const crewmate = fakeCrewmate();
  const h = setup(crewmate, {
    privateGitHubCommitIdentity: signIn,
    crewmates: [fakeCrewmate()],
    openChange: async () => "No pull request was sent.",
    checkChange: async () => "No pull request is open.",
  });
  const project = seedProject(h.db, {
    id: "meter-docs",
    name: "Meter docs",
    path: scratchDir("infinitary-meter-docs-"),
    origin: "https://github.com/meter-labs/meter-docs.git",
    delivery: "direct-pr",
    runsOn: null,
  });
  const { taskId } = await h.supervisor.intake.commission({
    title: "Improve the meter’s battery instructions",
    intent: intentOf("Clarify when to replace the meter’s battery"),
    repoId: project.id,
  });
  await tick();
  const ask = h.specs[0]?.onCheckChange;
  if (!ask) throw new Error("The task did not open with change tools");
  return { ...h, crewmate, taskId, ask: () => ask({ commitCredit: true }) };
}

it("does not offer task credit if the connected account has no private address", async () => {
  const h = await contributor(() => undefined);
  expect(await h.ask()).toContain("connected account with a private commit address");
  expect(h.supervisor.cards.snapshot().filter((card) => card.taskId === h.taskId)).toEqual([]);
});

it("does not accept a private GitHub address after that connection changed", async () => {
  let signIn: typeof connected | undefined = connected;
  const h = await contributor(() => signIn);
  await h.ask();
  await endTurn(h.crewmate, h.taskId);
  const card = h.supervisor.cards.snapshot().find((card) => card.taskId === h.taskId);
  const approve = card?.actions.find((action) => action.label === m.cardTaskCommitCreditApprove());
  if (!card || !approve) throw new Error("The app did not ask to approve the connected address");

  signIn = undefined;
  expect(() => h.supervisor.cardActions.act(card.id, approve.id)).toThrow(
    m.cardTaskCommitCreditChanged(),
  );
  expect(h.supervisor.cards.snapshot().find((offered) => offered.id === card.id)).toBeDefined();
  expect(h.tasks.get(h.taskId)?.shape?.github_commit_credit).toBeUndefined();
  expect(h.sessions.open).toHaveBeenCalledTimes(1);
});

it.each([
  [
    "keeps the running session until the approved task reaches the end of its turn",
    m.cardTaskCommitCreditApprove(),
    2,
  ],
  ["keeps the running session after the contributor declines", m.cardTaskCommitCreditDecline(), 1],
] as const)("%s", async (_name, label, opens) => {
  const h = await contributor(() => connected);
  await h.ask();
  const card = h.supervisor.cards.snapshot().find((card) => card.taskId === h.taskId);
  const choice = card?.actions.find((action) => action.label === label);
  if (!card || !choice) throw new Error("The app did not offer the contributor’s choice");

  h.supervisor.cardActions.act(card.id, choice.id);
  await tick();
  expect(h.sessions.open).toHaveBeenCalledTimes(1);
  await endTurn(h.crewmate, h.taskId);
  expect(h.sessions.open).toHaveBeenCalledTimes(opens);
});
