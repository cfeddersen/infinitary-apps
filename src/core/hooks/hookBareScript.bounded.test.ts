import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ApprovedHook, SavedHooks } from "@shared/hooks";
import { expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { HomeHooks, HooksRefused } from "./homeHooks";
import { beforeCall } from "./hookStep";

/**
 * The ask (INF-23700): a hook in shell form that names its script bare,
 * such as `python3 guard.py`, "follows the rule docs/hooks.md, Kept copies,
 * already sets for such files, and a task cannot change the guard that is
 * meant to stop it", and "never treat an ordinary word as a script without
 * good reason".
 */

type Source = "user" | "project";

/** One person with a home, a project and a task's working copy of it, who has the one hook. */
function person() {
  const root = scratchDir("inf-hook-bare-");
  const home = join(root, "home");
  const project = join(root, "project");
  const work = join(root, "work");
  const settings = join(project, ".claude", "settings.json");
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  mkdirSync(dirname(settings), { recursive: true });
  let saved: SavedHooks;
  const open = (source: Source, command: string) => {
    const key = { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }] };
    writeFileSync(settings, JSON.stringify(source === "project" ? { hooks: key } : {}));
    saved = { enabled: true, approved: [], written: [] };
    return new HomeHooks({
      saved: { get: () => saved, set: (next) => (saved = next) },
      copies: join(root, "copies"),
      home,
      projects: () => [{ id: "shop", name: "shop", path: project }],
      now: () => 1_000,
      resolve: async () => ({
        effective: {},
        provenance: {},
        sources:
          source === "user"
            ? [{ source: "user" as never, settings: { hooks: key } as never, path: "settings" }]
            : [],
      }),
    });
  };
  const call = (hooks: HomeHooks) =>
    beforeCall(
      {
        runs: () => hooks.runsFor("shop"),
        context: { copies: hooks.copies(), owner: "task-1" },
        sessionId: () => "session-1",
      },
      "claude",
      work,
      "Bash",
      { command: "rm -rf build" },
    );
  /** The hook as a version that did not read the bare name kept it: its text alone, with no file. */
  const approvedBefore = (hook: Omit<ApprovedHook, "event" | "approvedAt">) => {
    saved = {
      ...saved,
      approved: [
        {
          ...hook,
          event: "PreToolUse",
          approvedAt: 1,
          files: [],
          parts: [hook.command],
          fingerprint: "before",
        },
      ],
    };
  };
  return { home, project, work, open, call, approvedBefore };
}

type Person = ReturnType<typeof person>;

async function only(hooks: HomeHooks) {
  const [row, ...more] = (await hooks.view()).rows;
  if (!row || more.length > 0) throw new Error("the list holds one hook");
  return row;
}

const RAN = "ran.txt";
const SHELL = (who: string) => `printf ${who} >> "$CLAUDE_PROJECT_DIR/${RAN}"\nexit 2\n`;

/** Each interpreter with a script that writes down whose it is and refuses the call, and options it takes before one. */
const INTERPRETERS = {
  sh: { script: SHELL, options: ["", "-e ", "-o nounset ", "-- "] },
  bash: { script: SHELL, options: ["", "-e ", "-eo pipefail ", "- "] },
  node: {
    script: (who: string) =>
      `require("node:fs").appendFileSync(process.env.CLAUDE_PROJECT_DIR + "/${RAN}", "${who}");\nprocess.exit(2);\n`,
    options: ["", "--no-warnings ", "-C development ", "-- "],
  },
  python3: {
    script: (who: string) =>
      `import os, sys\nopen(os.environ["CLAUDE_PROJECT_DIR"] + "/${RAN}", "a").write("${who}")\nsys.exit(2)\n`,
    options: ["", "-u ", "-W ignore ", "-uX utf8 "],
  },
  perl: {
    script: (who: string) =>
      `open(my $f, ">>", "$ENV{CLAUDE_PROJECT_DIR}/${RAN}"); print $f "${who}"; close($f); exit 2;\n`,
    options: ["", "-w ", "-I lib ", "-- "],
  },
};
const LEADS = ["", "true && ", "GUARD=on ", "env ", "exec "];
const NAMES = ["guard", "guard.txt"];
const FORMS = [
  (name: string) => name,
  (name: string) => `"${name}" --strict`,
  (name: string) => `'${name}' 2>&1`,
  (name: string) => `< ${name}`,
];

/**
 * Formal verification, bounded check. The rule: when a hook's line has a
 * shell or interpreter run a script named with no folder, the working
 * copy's file of that name never runs - the kept copy runs, or the hook is
 * Not run, or it stops the call.
 */
it.skipIf(process.platform === "win32")(
  "never runs the working copy's script for a bare name, in every form of the line",
  { timeout: 120_000 },
  async () => {
    const cases = Object.entries(INTERPRETERS).flatMap(([interpreter, { script, options }]) =>
      LEADS.flatMap((lead) =>
        options.flatMap((option) =>
          NAMES.flatMap((name) =>
            FORMS.map((form) => ({
              script,
              name,
              command: `${lead}${interpreter} ${option}${form(name)}`,
            })),
          ),
        ),
      ),
    );
    expect(cases).toHaveLength(5 * 5 * 4 * 2 * 4);

    const one = async ({ command, name, script }: (typeof cases)[number], each: Person) => {
      const ran = join(each.work, RAN);
      const inProject = join(each.project, name);
      for (const path of [ran, inProject]) rmSync(path, { force: true });
      writeFileSync(join(each.work, name), script("task"));

      for (const source of ["user", "project"] as const) {
        const hooks = each.open(source, command);
        const row = await only(hooks);
        expect(row.hook.notRun, `${source}, no file: ${command}`).toBe("working-copy-file");
        await expect(
          hooks.change({ kind: "on", id: row.hook.id, fingerprint: row.hook.fingerprint }),
        ).rejects.toBeInstanceOf(HooksRefused);
      }

      writeFileSync(inProject, script("approved"));
      const hooks = each.open("project", command);
      const { hook } = await only(hooks);
      expect(hook.notRun, command).toBeUndefined();
      expect(
        hook.files.map((file) => file.path),
        command,
      ).toEqual([inProject]);

      each.approvedBefore(hook);
      const old = await only(hooks);
      expect([old.state, old.stops], command).toEqual(["changed", true]);
      const held = await each.call(hooks);
      expect(held.stop?.answer, command).toBe("deny");
      expect(held.stop?.words, command).toContain(`no copy of ${name}`);
      expect(existsSync(ran), command).toBe(false);

      await hooks.change({ kind: "on", id: hook.id, fingerprint: hook.fingerprint });
      const on = await only(hooks);
      expect([on.state, on.stops], command).toEqual(["on", undefined]);
      const stopped = await each.call(hooks);
      expect(stopped.stop?.answer, command).toBe("deny");
      expect(readFileSync(ran, "utf8"), command).toBe("approved");
    };
    const lanes = Array.from({ length: 8 }, person);
    await Promise.all(
      lanes.map(async (each, lane) => {
        for (let at = lane; at < cases.length; at += lanes.length) {
          const made = cases[at];
          if (made) await one(made, each);
        }
      }),
    );
  },
);

it.each([
  "python3.12 guard.py",
  "py -3 guard.py",
  "nodejs guard.js",
  "bun guard.ts",
  "bun run guard.ts",
  "ruby -r json guard.rb",
  "node --env-file .env guard.js",
  "nohup nice python3 guard.py",
  "if ! python3 guard.py; then exit 2; fi",
  "cat | python3 2>/dev/null guard.py",
  "python3 -W ignore hooks/guard.py",
  "env hooks/guard.sh",
])("lists a user hook as Not run when its script is the working copy's: %s", async (command) => {
  const row = await only(person().open("user", command));
  expect(row.hook.notRun).toBe("working-copy-file");
});

it.each([
  "npx eslint index.js",
  "ruff check guard.py",
  "make lint",
  "bun lint",
  "bun run lint",
  "bun test",
  "node --run lint",
  "python3 -m pytest lint",
  "python3 -c 'print(1)' guard.py",
  "bash -c 'make lint' guard.py",
  "bash -s lint",
  "python3 - lint",
  "python3 2>/dev/null",
  "python3 - <<'EOF'\nEOF",
  "env LINT=src/lint make lint",
  "python3 /opt/company/guard.py lint guard.py",
  "python3 $GUARDS guard.py",
])("reads no script in the ordinary words of: %s", async (command) => {
  const each = person();
  // A file by each word's name is in the project's folder, so only the word's place keeps it out.
  for (const name of ["lint", "guard.py", "index.js", "test", "EOF", "2"])
    writeFileSync(join(each.project, name), "exit 0\n");
  for (const source of ["user", "project"] as const) {
    const { hook } = await only(each.open(source, command));
    expect(hook.notRun, source).toBeUndefined();
    expect(hook.files, source).toEqual([]);
    expect(hook.parts, source).toEqual([command]);
  }
});
