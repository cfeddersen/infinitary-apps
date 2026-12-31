import { randomUUID } from "node:crypto";
import type { Card, CardAction, HostEffect } from "@shared/cards";
import { APPLY_TASK_COMMIT_CREDIT } from "@shared/hostOps";
import * as m from "@shared/i18n/messages.generated";
import { cardWordsMark, englishOf, said, saidMark, saidPart } from "@shared/i18n/said";
import { sameTaskGitHubCredit, taskGitHubCommitCreditSchema } from "@shared/taskCommitCredit";
import { z } from "zod";
import { TASK_COMMIT_CREDIT } from "../connection/taskCommitCreditChange";
import { CardChoiceUnavailableError } from "./cardActions";
import type { CrewCore } from "./crewCore";
import { SUPERVISOR_STEER } from "./crewRuntime";
import type { ChoiceSource } from "./voiceClickOnly";
import { deliverableOf } from "./workShape";

const offerSchema = taskGitHubCommitCreditSchema.extend({
  branch: z.string(),
  stay: z.number(),
  revision: z.string(),
});

type Offer = z.infer<typeof offerSchema>;
type Approval = { taskId: string; offer: Offer };

const cardId = (taskId: string) => `card-task-commit-credit-${taskId}`;

export class TaskCommitCredit {
  private readonly reopening = new Set<string>();

  constructor(private readonly core: CrewCore) {}

  private current(taskId: string): Offer | "older" | undefined {
    const { tasks, repos, taskCommitCreditComputer } = this.core.options;
    const task = tasks.get(taskId);
    if (
      task?.status !== "active" ||
      !task.branch ||
      !task.repoId ||
      deliverableOf(task) !== "change" ||
      this.core.disposed() ||
      task.pendingSettle ||
      this.core.tasks.get(taskId)?.turn.closing ||
      this.core.moves.isMoving(taskId) ||
      tasks.stays.door(taskId, "switch-reopen").kind !== "pass"
    )
      return undefined;
    const project = repos.get(task.repoId);
    if (project?.host?.name !== "github.com") return undefined;
    const computerId = task.deviceId ?? null;
    const computer = taskCommitCreditComputer?.(computerId);
    const reach = computer?.reach();
    if (!computer || (reach !== "here" && reach !== "in-reach")) return undefined;
    if (!computer.supports(TASK_COMMIT_CREDIT)) return "older";
    const current = computer.signIns.forges.commitCredit(project.forgeAccount);
    return (
      current && {
        ...current,
        repoId: project.id,
        computerId,
        branch: task.branch,
        stay: tasks.placement.stayOf(taskId).stay,
      }
    );
  }

  offer(taskId: string): string {
    const offer = this.current(taskId);
    if (offer === "older")
      // i18n-exempt: the change command answers the crewmate in English
      return "Update Infinitary on the computer that runs this task before asking for commit credit.";
    if (!offer)
      // i18n-exempt: the change command answers the crewmate in English
      return "This task needs a prepared github.com change and a connected account with a private commit address on the computer running it.";
    const kept = this.core.options.tasks.get(taskId)?.shape?.github_commit_credit;
    if (sameTaskGitHubCredit(kept, offer))
      // i18n-exempt: the change command answers the crewmate in English
      return "The connected GitHub commit address is already approved for this task.";
    this.raise(taskId, offer);
    // i18n-exempt: the change command answers the crewmate in English
    return "The app is waiting for the task’s GitHub commit address decision. End your turn. Approval reopens the task without rewriting any commits; a decline reaches the same session so the task can carry on.";
  }

  private raise(taskId: string, offer: Offer): void {
    const task = this.core.options.tasks.get(taskId);
    if (!task) return;
    const title = said("cardTaskCommitCreditTitle");
    const approve = saidPart("cardTaskCommitCreditApprove");
    const decline = saidPart("cardTaskCommitCreditDecline");
    const id = cardId(taskId);
    const arg = JSON.stringify(offer);
    const version = randomUUID();
    const prior = this.core.cards.shown(id);
    if (
      prior?.actions.some((action) => action.effect?.kind === "host" && action.effect.arg === arg)
    )
      return;
    this.core.cards.hostCards.raiseHostCard({
      id,
      taskId,
      answeredBy: "crewmate",
      title: englishOf(title),
      meta: "",
      body: `${cardWordsMark([title, approve, decline])}${saidMark(said("cardTaskCommitCreditScope", { task: task.title }), "p")}<p>${saidMark(said("cardTaskCommitCreditAddress", offer.identity))}</p>${saidMark(said("cardTaskCommitCreditUnchanged"), "p")}`,
      actions: [
        {
          id: `use-address-${version}`,
          label: englishOf(approve),
          labelSaid: approve,
          default: true,
          variant: "primary",
          effect: { kind: "host", op: APPLY_TASK_COMMIT_CREDIT, arg },
        },
        {
          id: `keep-address-${version}`,
          label: englishOf(decline),
          labelSaid: decline,
          declines: true,
        },
      ],
    });
  }

  owns(card: Card): boolean {
    return card.author === "host" && card.taskId !== undefined && card.id === cardId(card.taskId);
  }

  checkedPress(card: Card, action: CardAction, source: ChoiceSource): Approval | undefined {
    const effect = action.effect;
    if (effect?.kind !== "host" || effect.op !== APPLY_TASK_COMMIT_CREDIT) return undefined;
    if (source !== "chrome" || !card.taskId || !this.owns(card))
      throw new CardChoiceUnavailableError("undeclared");
    const offered = offerSchema.parse(JSON.parse(effect.arg ?? "null"));
    const current = this.current(card.taskId);
    if (
      !current ||
      current === "older" ||
      current.revision !== offered.revision ||
      current.branch !== offered.branch ||
      current.stay !== offered.stay ||
      !sameTaskGitHubCredit(offered, current)
    ) {
      if (current && current !== "older") this.raise(card.taskId, current);
      else {
        this.core.cards.hostCards.withdrawHostCard(card.id, m.cardTaskCommitCreditChanged());
        // i18n-exempt: the task's supervision message is served to the crewmate in English
        this.tellCrew(
          card.taskId,
          "GitHub commit credit is no longer available for this task. The stale offer was withdrawn without accepting it; continue with the current session.",
        );
      }
      throw new Error(m.cardTaskCommitCreditChanged());
    }
    return { taskId: card.taskId, offer: offered };
  }

  keep({ taskId, offer }: Approval): void {
    this.core.options.tasks.placement.setGitHubCommitCredit(
      taskId,
      taskGitHubCommitCreditSchema.parse(offer),
    );
  }

  afterPress(card: Card, effect: HostEffect): boolean {
    if (effect.op !== APPLY_TASK_COMMIT_CREDIT) return false;
    if (card.taskId) {
      this.reopening.add(card.taskId);
      this.reopenIfIdle(card.taskId);
    }
    return true;
  }

  reopenIfIdle(taskId: string): boolean {
    if (!this.reopening.has(taskId)) return false;
    const runtime = this.core.tasks.get(taskId);
    if (runtime?.turn.busy) return false;
    this.reopening.delete(taskId);
    const current = this.current(taskId);
    const kept = this.core.options.tasks.get(taskId)?.shape?.github_commit_credit;
    if (!current || current === "older" || !sameTaskGitHubCredit(kept, current)) {
      if (current && current !== "older") this.raise(taskId, current);
      else {
        // i18n-exempt: the task's supervision message is served to the crewmate in English
        this.tellCrew(
          taskId,
          "This task could not reopen with the approved GitHub commit credit. Continue with the current session. The saved approval applies only if its computer, project and GitHub identity match at a future open.",
        );
      }
      return false;
    }
    const ended = runtime?.session;
    if (runtime) {
      this.core.sessions.releaseSession(runtime);
      this.core.tasks.delete(taskId);
    }
    void Promise.resolve(ended?.closed())
      .then(() => this.core.sessions.resumeTask(taskId, "switch-reopen"))
      .then((reopened) => this.core.turns.carryOnUnlessHeld(reopened))
      .catch((error: unknown) => this.core.hostOps.reportCardEffectFailure(taskId, error));
    return true;
  }

  private tellCrew(taskId: string, text: string): void {
    void this.core.steer
      .steerInternal(taskId, text, { ...SUPERVISOR_STEER, cardId: cardId(taskId) })
      .catch((error: unknown) => this.core.hostOps.reportCardEffectFailure(taskId, error));
  }
}
