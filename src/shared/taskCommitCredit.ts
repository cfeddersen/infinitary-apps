import { z } from "zod";
import { commitIdentitySchema } from "./forges";

const gitHubCommitAccountSchema = z.object({
  user: z.string().min(1),
  identity: commitIdentitySchema,
});

export type GitHubCommitAccount = z.infer<typeof gitHubCommitAccountSchema>;

export const taskGitHubCommitCreditSchema = gitHubCommitAccountSchema.extend({
  repoId: z.string().min(1),
});

export type TaskGitHubCommitCredit = z.infer<typeof taskGitHubCommitCreditSchema>;

export function approvedGitHubCommitIdentity(
  approval: TaskGitHubCommitCredit,
  repoId: string,
  account: GitHubCommitAccount | undefined,
) {
  if (
    approval.repoId === repoId &&
    account?.user === approval.user &&
    account.identity.name === approval.identity.name &&
    account.identity.email === approval.identity.email
  )
    return account.identity;
  return undefined;
}
