import { randomUUID } from "node:crypto";
import type { Card, CardAction, HostEffect } from "@shared/cards";
import { APPLY_TASK_COMMIT_CREDIT } from "@shared/hostOps";
import * as m from "@shared/i18n/messages.generated";
import { cardWordsMark, englishOf, said, saidMark, saidPart } from "@shared/i18n/said";
import {
  approvedGitHubCommitIdentity,
  taskGitHubCommitCreditSchema,
} from "@shared/taskCommitCredit";
import { z } from "zod";
import { LOCAL_MACHINE_ID } from "../session/session";
import { CardChoiceUnavailableError } from "./cardActions";
import type { CrewCore } from "./crewCore";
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

  private current(taskId: string): Offer | undefined {
    const { tasks, repos, privateGitHubCommitIdentity } = this.core.options;
    const task = tasks.get(taskId);
    if (
      task?.status !== "active" ||
      !task.branch ||
      !task.worktreeDir ||
      !task.repoId ||
      deliverableOf(task) !== "change" ||
      this.core.disposed() ||
      this.core.facts.machineOf(taskId) !== LOCAL_MACHINE_ID ||
      task.pendingSettle ||
      this.core.tasks.get(taskId)?.turn.closing ||
      this.core.moves.isMoving(taskId) ||
      tasks.stays.door(taskId, "switch-reopen").kind !== "pass"
    )
      return undefined;
    const project = repos.get(task.repoId);
    if (project?.host?.name !== "github.com") return undefined;
    const current = privateGitHubCommitIdentity?.(project.forgeAccount);
    return (
      current && {
        ...current,
        repoId: project.id,
        branch: task.branch,
        stay: tasks.placement.stayOf(taskId).stay,
      }
    );
  }

  offer(taskId: string): string {
    const offer = this.current(taskId);
    if (!offer)
      // i18n-exempt: the change command answers the crewmate in English
      return "This task needs a prepared github.com working copy on the first mate’s computer and a connected account with a private commit address.";
    const task = this.core.options.tasks.get(taskId)!;
    const kept = task.shape?.github_commit_credit;
    if (kept && approvedGitHubCommitIdentity(kept, offer.repoId, offer))
      // i18n-exempt: the change command answers the crewmate in English
      return "The connected GitHub commit address is already approved for this task.";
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
      // i18n-exempt: the change command answers the crewmate in English
      return "The app’s approval is already waiting on the card. End your turn to let the task reopen after approval.";
    this.core.cards.hostCards.raiseHostCard({
      id,
      taskId,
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
    // i18n-exempt: the change command answers the crewmate in English
    return "The app put up the task’s GitHub commit address approval. End your turn; the task reopens after approval. Approval changes no existing commits.";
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
      current.revision !== offered.revision ||
      current.branch !== offered.branch ||
      current.stay !== offered.stay ||
      !approvedGitHubCommitIdentity(offered, current.repoId, current)
    )
      throw new Error(m.cardTaskCommitCreditChanged());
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
    if (!current || !kept || !approvedGitHubCommitIdentity(kept, current.repoId, current)) {
      this.core.hostOps.reportCardEffectFailure(taskId, new Error(m.cardTaskCommitCreditChanged()));
      return false;
    }
    if (runtime) {
      this.core.sessions.releaseSession(runtime);
      this.core.tasks.delete(taskId);
    }
    void this.core.sessions
      .resumeTask(taskId, "switch-reopen")
      .then((reopened) => this.core.turns.carryOnUnlessHeld(reopened))
      .catch((error: unknown) => this.core.hostOps.reportCardEffectFailure(taskId, error));
    return true;
  }
}
