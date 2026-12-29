import type { CloudLimits, IntegrationCloudView } from "@shared/cloudSandboxes";
import type { IntegrationsView, IntegrationView } from "@shared/integrations";
import { CLOUD } from "@shared/runsIn";
import { drawRow } from "./integrationPresses";
import type { SettingDraw } from "./settingSave";

/** An account at a cloud sandbox provider, as its row in Integrations. */
export type CloudRow = IntegrationView & { cloud: IntegrationCloudView };

export const isCloudRow = (row: IntegrationView): row is CloudRow => row.cloud !== undefined;

/** The connected accounts, in the order new tasks try them. */
export const cloudRows = (view: IntegrationsView): CloudRow[] =>
  view.integrations.filter(isCloudRow);

/** Whether the account's Use on covers the project, as the home reads it (`servedUnderUseOn`). */
export const servesProject = (row: IntegrationView, projectId: string | null): boolean =>
  !row.useOnUnread &&
  (row.useOn === undefined || (projectId !== null && row.useOn.includes(projectId)));

/** A project whose tasks run in cloud sandboxes, with the repositories set to them. */
export type CloudProjectAsk = { name: string; repoIds: string[] };

/** The projects in cloud sandboxes that an account serves and whose code may not go there yet. */
export function projectsToAllow(
  row: CloudRow,
  projects: readonly {
    id: string;
    name: string;
    archived: boolean;
    repos: readonly { id: string; runsIn?: string | null | undefined }[];
  }[],
): CloudProjectAsk[] {
  return projects.flatMap(({ id, name, archived, repos }) => {
    if (archived || !servesProject(row, id)) return [];
    const repoIds = repos
      .filter((repo) => repo.runsIn === CLOUD && !row.cloud.allowed.includes(repo.id))
      .map((repo) => repo.id);
    return repoIds.length ? [{ name, repoIds }] : [];
  });
}

export const drawLimits = (id: string, limits: Partial<CloudLimits>) =>
  drawRow(id, (row) => (row.cloud ? { ...row, cloud: { ...row.cloud, ...limits } } : row));

/** The account moves before the other cloud rows, and every other row keeps its place. */
export const drawFirst =
  (id: string): SettingDraw<IntegrationsView> =>
  (view) => {
    const rows = cloudRows(view);
    const ordered: IntegrationView[] = [
      ...rows.filter((row) => row.id === id),
      ...rows.filter((row) => row.id !== id),
    ];
    return {
      ...view,
      integrations: view.integrations.map((row) =>
        isCloudRow(row) ? (ordered.shift() ?? row) : row,
      ),
    };
  };
