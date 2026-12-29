import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { integrationKeys } from "../../../../../tests/helpers/integrationKeys";
import { scratchDir } from "../../../../../tests/helpers/scratchDirs";
import { MemoryCloud } from "../../../../../tests/worker-environments/memoryCloud";
import type { CloudHosts } from "../../../environments/cloudDriver";
import {
  type CloudSandboxes,
  type CloudTask,
  cloudSandboxes,
} from "../../../environments/cloudSandboxes";
import { TasksStay } from "../../../environments/taskEnvironments";
import { type AppDatabase, openInMemoryDatabase } from "../../../storage/db";
import type { IntegrationBinding } from "../../binding";
import { IntegrationRefusal } from "../../serviceTypes";
import { cloudIntegration } from "./cloudIntegration";

/**
 * INF-23026's approved design: "List active sandboxes and Read this month's
 * cost answer through the same integration command as every other action. No
 * answer holds a key", "foreign sandboxes only id and state, never touched",
 * and on Remove "nothing is forgotten and the row says which task's work
 * could not come home". The accounts, the driver and the records of cost are
 * the app's own, over a provider kept in memory at a dollar an hour.
 */

const KEY = "e2b_invented-key-for-tests";
const account = vi.hoisted(() => ({ now: undefined as MemoryCloud | undefined }));
vi.mock("../../../../../worker-environments/drivers/cloud/providers.ts", async (importOriginal) => {
  const real =
    await importOriginal<
      typeof import("../../../../../worker-environments/drivers/cloud/providers.ts")
    >();
  return { ...real, PROVIDERS: { ...real.PROVIDERS, e2b: () => account.now?.provider("app") } };
});

const NOW = new Date("2026-06-10T09:00:00Z");
const tasks: Record<string, CloudTask> = {
  cart: { repoId: "website", projectId: "shop", key: "SHOP-1", title: "Fix the cart", open: true },
  help: { repoId: "website", projectId: "shop", key: "SHOP-2", title: "Write help", open: true },
};

let db: AppDatabase;
let sandboxes: CloudSandboxes;
let binding: IntegrationBinding;
let hosts: CloudHosts;
let leave: () => Promise<void>;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  account.now = new MemoryCloud(Date.now);
  db = openInMemoryDatabase();
  leave = async () => {};
  const dataDir = scratchDir("cloud-integration-");
  sandboxes = cloudSandboxes({
    db,
    secrets: integrationKeys().keys,
    dataDir,
    resourcesDir: ".",
    taskOf: (id) => tasks[id],
    standing: () => ({ name: "E2B", paused: false, served: true }),
    environments: () => ({ account: () => hosts.account(), leave: () => leave() }),
    changed: () => {},
    log: () => {},
  });
  binding = cloudIntegration({
    sandboxes,
    projectName: (id) => (id === "shop" ? "Storefront" : undefined),
    changed: () => {},
  });
  await sandboxes.add({ provider: "e2b", key: KEY });
  sandboxes.allow(["e2b"], ["website"]);
  const none = async () => {};
  const opened = sandboxes.clouds.hosts("e2b", { woke: none, rest: none, works: none });
  if (!opened) throw new Error("No account.");
  hosts = opened;
  /** A machine of the task's, as its first command makes it. */
  for (const task of ["help", "cart"]) {
    const workspace = { mode: "inside" as const, path: join(dataDir, task) };
    const spec = { network: { egress: "open" as const }, ...hosts.spec(), workspace };
    await hosts.work.create(`${task}-00000000`, spec);
    // The first one's half hour ends before the second begins.
    if (task === "help") vi.setSystemTime(NOW.getTime() + 60 * 60_000);
  }
  account.now.machines.set("someone-elses", {
    handle: "someone-elses",
    key: "k",
    tags: {},
    running: true,
    leases: 0,
  });
});

afterEach(async () => {
  await hosts.close();
  sandboxes.dispose();
  db.close();
  vi.useRealTimers();
});

const answer = async (action: string) => {
  const said = await binding.call("e2b", action, {}, {} as never);
  return "text" in said ? said.text : "";
};

it("lists each task's sandbox with its project, state and cost, and of any other only its id and state", async () => {
  const listed = await answer("list_sandboxes");
  expect(listed.split("\n").sort()).toEqual([
    "- SHOP-1 (Storefront): running, stops at 2026-06-10T10:30:00.000Z unless its task goes on; $0.50 this month.",
    "- SHOP-2 (Storefront): stopped; $0.50 this month.",
    "- someone-elses: running. Not made by Infinitary, which never touches it.",
  ]);
  expect(listed).not.toContain(KEY);
});

it("reads the month's cost against the account's limit, by project", async () => {
  const cost = await answer("read_month_cost");
  expect(cost).toContain("$1 used of the $10 monthly limit");
  expect(cost).toContain("- Storefront: $1");
  expect(cost).not.toContain(KEY);
});

it("offers only actions that read", () => {
  const [row] = binding.connections();
  expect(row?.actions.map(({ name, effect }) => [name, effect])).toEqual([
    ["list_sandboxes", "reads"],
    ["read_month_cost", "reads"],
  ]);
});

it("refuses Remove by the task's key and forgets nothing when its work could not come home", async () => {
  leave = async () => {
    throw new TasksStay(["cart"]);
  };
  const refused = await Promise.resolve(binding.remove("e2b")).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(refused).toBeInstanceOf(IntegrationRefusal);
  expect((refused as Error).message).toBe(
    "E2B stays: the work of SHOP-1 could not come home from there. Nothing was forgotten.",
  );
  expect(binding.connections()).toHaveLength(1);
});
