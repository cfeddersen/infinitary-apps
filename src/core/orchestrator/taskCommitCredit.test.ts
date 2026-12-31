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

async function contributor(signIn: () => typeof connected | undefined, supported = true) {
  const crewmate = fakeCrewmate();
  const h = setup(crewmate, {
    taskCommitCreditComputer: () => ({
      reach: () => "here",
      supports: () => supported,
      signIns: { forges: { commitCredit: signIn } },
    }),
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

const foundCard = (h: Awaited<ReturnType<typeof contributor>>) =>
  h.supervisor.cards.snapshot().find((card) => card.taskId === h.taskId);

async function waitForCredit(h: Awaited<ReturnType<typeof contributor>>) {
  await h.ask();
  await endTurn(h.crewmate, h.taskId);
  const card = foundCard(h);
  const approve = card?.actions.find((action) => action.label === m.cardTaskCommitCreditApprove());
  if (!card || !approve) throw new Error("The app did not ask to approve the connected address");
  return { card, approve };
}

it("replaces a stale GitHub offer and requires a new click for the replacement account", async () => {
  const replacement = {
    user: "85216",
    revision: "new-github-sign-in",
    identity: { name: "Alex Meter", email: "85216+alex-meter@users.noreply.github.com" },
  };
  let signIn = connected;
  const h = await contributor(() => signIn);
  const { card, approve } = await waitForCredit(h);

  signIn = replacement;
  expect(() => h.supervisor.cardActions.act(card.id, approve.id)).toThrow(
    m.cardTaskCommitCreditChanged(),
  );
  const refreshed = foundCard(h);
  expect(refreshed?.body).toContain(replacement.identity.email);
  expect(refreshed?.actions.map(({ id }) => id)).not.toContain(approve.id);
  expect(h.tasks.get(h.taskId)?.shape?.github_commit_credit).toBeUndefined();

  const newApproval = refreshed?.actions.find(
    ({ label }) => label === m.cardTaskCommitCreditApprove(),
  );
  if (!refreshed || !newApproval) throw new Error("The replacement did not offer approval");
  h.supervisor.cardActions.act(refreshed.id, newApproval.id);
  expect(h.tasks.get(h.taskId)?.shape?.github_commit_credit?.identity).toEqual(
    replacement.identity,
  );
});

it("withdraws an approval whose account disappears and sends the task back to work", async () => {
  let signIn: typeof connected | undefined = connected;
  const h = await contributor(() => signIn);
  const { card, approve } = await waitForCredit(h);

  signIn = undefined;
  expect(() => h.supervisor.cardActions.act(card.id, approve.id)).toThrow(
    m.cardTaskCommitCreditChanged(),
  );
  await tick();
  expect(foundCard(h)).toBeUndefined();
  expect(h.crewmate.promptCalls.at(-1)).toContain(
    "The stale offer was withdrawn without accepting it",
  );
  expect(h.tasks.get(h.taskId)?.shape?.github_commit_credit).toBeUndefined();
});

it("offers no approval when the work protocol cannot carry task commit credit", async () => {
  const h = await contributor(() => connected, false);
  expect(await h.ask()).toContain("Update Infinitary on the computer that runs this task");
  expect(foundCard(h)).toBeUndefined();
});

it("keeps the running session until the approved task reaches the end of its turn", async () => {
  const h = await contributor(() => connected);
  await h.ask();
  const card = foundCard(h);
  const approve = card?.actions.find((action) => action.label === m.cardTaskCommitCreditApprove());
  if (!card || !approve) throw new Error("The app did not offer approval");

  h.supervisor.cardActions.act(card.id, approve.id);
  await tick();
  expect(h.sessions.open).toHaveBeenCalledTimes(1);
  await endTurn(h.crewmate, h.taskId);
  expect(h.sessions.open).toHaveBeenCalledTimes(2);
});

it("sends a decline to the waiting crewmate without reopening its session", async () => {
  const h = await contributor(() => connected);
  const { card } = await waitForCredit(h);
  const decline = card.actions.find((action) => action.label === m.cardTaskCommitCreditDecline());
  if (!decline) throw new Error("The app did not offer a decline");

  h.supervisor.cardActions.act(card.id, decline.id);
  await tick();
  expect(h.crewmate.promptCalls.at(-1)).toContain(m.cardTaskCommitCreditDecline());
  expect(h.sessions.open).toHaveBeenCalledTimes(1);
});
