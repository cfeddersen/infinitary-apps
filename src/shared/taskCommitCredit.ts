import { z } from "zod";
import { signInServingProject } from "./forgeAccounts";
import { commitIdentitySchema, type ForgeSignInView } from "./forges";

const gitHubCommitAccountSchema = z.object({
  user: z.string().min(1),
  identity: commitIdentitySchema,
});

export type GitHubCommitAccount = z.infer<typeof gitHubCommitAccountSchema>;

export const taskGitHubCommitCreditSchema = gitHubCommitAccountSchema.extend({
  repoId: z.string().min(1),
  computerId: z.string().min(1).nullable(),
});

export type TaskGitHubCommitCredit = z.infer<typeof taskGitHubCommitCreditSchema>;
export type GitHubCommitReading = GitHubCommitAccount & { revision: string };

export function creditForTaskPlacement(
  credit: TaskGitHubCommitCredit | undefined,
  repoId: string | null | undefined,
  computerId: string | null | undefined,
): TaskGitHubCommitCredit | undefined {
  return credit && credit.repoId === repoId && credit.computerId === (computerId ?? null)
    ? credit
    : undefined;
}

export function gitHubCommitReading(
  rows: readonly Omit<ForgeSignInView, "projects">[],
  account?: string | null,
): GitHubCommitReading | undefined {
  const key = signInServingProject(
    { host: "github.com", account },
    rows.map((row) => ({
      host: row.host,
      key: row.key ?? row.host,
      user: row.user,
      createdAt: row.since,
    })),
  );
  const held = rows.find((row) => (row.key ?? row.host) === key);
  if (!held?.user || !held.accountAddress || !held.identityRevision) return undefined;
  return { user: held.user, identity: held.accountAddress, revision: held.identityRevision };
}

export function sameTaskGitHubCredit(
  a: TaskGitHubCommitCredit | undefined,
  b: TaskGitHubCommitCredit | undefined,
): boolean {
  if (!a || !b) return !a && !b;
  return (
    a.computerId === b.computerId &&
    a.repoId === b.repoId &&
    matchingGitHubCommitIdentity(a, b) !== undefined
  );
}

export function matchingGitHubCommitIdentity(
  approval: GitHubCommitAccount,
  account: GitHubCommitAccount | undefined,
) {
  if (
    account?.user === approval.user &&
    account.identity.name === approval.identity.name &&
    account.identity.email === approval.identity.email
  )
    return account.identity;
  return undefined;
}
