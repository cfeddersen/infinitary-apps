import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HookRun, SavedHooks } from "@shared/hooks";
import { it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { hostEnv } from "../hostEnv";
import { HomeHooks } from "./homeHooks";
import { beforeCall } from "./hookStep";

/** A record of which file each hook line starts on Windows, and the call's answer. */

const VARIABLE = "NoDefaultCurrentDirectoryInExePath";
const root = scratchDir("inf-hook-which-");
const tools = join(root, "tools");
const work = join(root, "work");
const project = join(root, "project");
const home = join(root, "home");
for (const dir of [tools, work, join(work, "bin"), join(project, ".claude"), home])
  mkdirSync(dir, { recursive: true });
const ran = join(root, "ran.txt");
const cmd = (who: string, code: number) =>
  `@echo off\r\n>>"${ran}" echo ${who}\r\nexit /b ${code}\r\n`;
const PATH = process.env.PATH ?? "";

const place = (where: { path: boolean; folder: boolean }, name: string, folder = work) => {
  for (const dir of [tools, work, join(work, "bin")]) rmSync(join(dir, name), { force: true });
  if (where.path) writeFileSync(join(tools, name), cmd("search-path", 2));
  if (where.folder) writeFileSync(join(folder, name), cmd("folder", 0));
};
const took = () => {
  const who = existsSync(ran) ? readFileSync(ran, "utf8").trim().replace(/\s+/g, "+") : "none";
  rmSync(ran, { force: true });
  return who;
};
const line = (command: string): HookRun => ({
  id: "hook",
  name: "guard",
  event: "PreToolUse",
  matcher: "Bash",
  timeout: 30,
  parts: [command],
  files: [],
});
const answer = async (runs: HookRun[], copies?: string) => {
  const step = await beforeCall(
    { runs: () => runs, context: { copies, owner: "task-1" }, sessionId: () => "s" },
    "claude",
    work,
    "Bash",
    { command: "npm test" },
  );
  const words = (step.stop?.words ?? step.notes.join(" ")).replace(/\s+/g, " ").slice(-90);
  return `${step.stop ? "stopped" : "went on"} | ${words}`;
};
const say = (...parts: string[]) => console.log(`WHICH ${parts.join(" | ")}`);
const setVariable = (state: string) => {
  if (state === "set") process.env[VARIABLE] = "1";
  else delete process.env[VARIABLE];
};

it("records the state after the session factories load", { timeout: 90_000 }, async () => {
  delete process.env[VARIABLE];
  say("before the factories load", String(hostEnv()[VARIABLE]));
  await import("../session/homeSessionFactories");
  say("after the home's factories load", String(hostEnv()[VARIABLE]));
});

it("records each line", { timeout: 90_000 }, async () => {
  process.env.PATH = `${tools};${PATH}`;
  const LINES = [
    "guardtool",
    "guardtool --check",
    '"guardtool"',
    "guardtool.cmd",
    "(guardtool)",
    "@guardtool",
    "echo a & guardtool",
    "echo a | guardtool",
    "guardtool & exit 0",
    "call guardtool",
    "cmd /c guardtool",
    "if 1==1 guardtool",
    "for %i in (1) do @guardtool",
    "start /b /wait guardtool",
  ];
  for (const state of ["unset", "set"]) {
    setVariable(state);
    for (const where of [
      { path: true, folder: true },
      { path: false, folder: true },
      { path: true, folder: false },
    ])
      for (const command of LINES) {
        place(where, "guardtool.cmd");
        const said = await answer([line(command)]);
        say(state, `path=${where.path} folder=${where.folder}`, command, took(), said);
      }
  }
});

it("records search path entries with no drive", { timeout: 60_000 }, async () => {
  for (const state of ["unset", "set"]) {
    setVariable(state);
    for (const [entry, folder] of [
      [".", work],
      ["bin", join(work, "bin")],
      [".\\bin", join(work, "bin")],
      [`${work.slice(0, 2)}bin`, join(work, "bin")],
    ] as const) {
      process.env.PATH = `${entry};${tools};${PATH}`;
      place({ path: true, folder: true }, "guardtool.cmd", folder);
      const said = await answer([line("guardtool")]);
      say(state, `entry ${entry === "." || !/^[A-Z]:/i.test(entry) ? entry : "X:bin"}`, took(), said);
    }
  }
  process.env.PATH = `${tools};${PATH}`;
});

it("records a project's hook turned on with its script kept", { timeout: 60_000 }, async () => {
  const command = "python guard.py";
  const script = `import sys\nopen(r"${ran}", "a").write("python ")\nsys.exit(2)\n`;
  writeFileSync(join(project, "guard.py"), script);
  writeFileSync(
    join(project, ".claude", "settings.json"),
    JSON.stringify({
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }] },
    }),
  );
  let saved: SavedHooks = { enabled: true, approved: [], written: [] };
  const hooks = new HomeHooks({
    saved: { get: () => saved, set: (next) => (saved = next) },
    copies: join(root, "copies"),
    home,
    projects: () => [{ id: "shop", name: "shop", path: project }],
    now: () => 1_000,
    resolve: async () => ({ effective: {}, provenance: {}, sources: [] }),
  });
  const row = (await hooks.view()).rows[0];
  if (!row) throw new Error("no row");
  say("kept", row.hook.notRun ?? "runs", row.hook.files.map((file) => file.path.slice(-8)).join());
  await hooks.change({ kind: "on", id: row.hook.id, fingerprint: row.hook.fingerprint });
  writeFileSync(join(work, "guard.py"), script);
  for (const state of ["unset", "set"]) {
    setVariable(state);
    for (const folder of [false, true]) {
      place({ path: false, folder }, "python.cmd");
      const said = await answer(hooks.runsFor("shop"), hooks.copies());
      say(state, `python, folder=${folder}`, took(), said);
    }
  }
});

it("records a program started with no shell", { timeout: 60_000 }, () => {
  for (const dir of [tools, work, join(work, "bin")])
    copyFileSync(process.execPath, join(dir, "guardexe.exe"));
  const args = ["-e", "console.log(process.execPath)"];
  for (const state of ["unset", "set"]) {
    for (const child of ["unset", "set"])
      for (const entry of [undefined, ".", "bin"]) {
        setVariable(state);
        const env = { ...hostEnv(), PATH: `${entry ? `${entry};` : ""}${tools};${PATH}` };
        delete env[VARIABLE];
        if (child === "set") env[VARIABLE] = "1";
        const run = spawnSync("guardexe", args, { cwd: work, env, encoding: "utf8" });
        const from = run.stdout?.trim() ? dirname(run.stdout.trim()) : String(run.error?.message);
        const who = from === tools ? "search-path" : from.startsWith(work) ? "folder" : from;
        say("no shell", `parent ${state}`, `child ${child}`, `entry ${entry ?? "none"}`, who);
      }
    setVariable(state);
    rmSync(join(tools, "guardexe.exe"), { force: true });
    const env = { ...hostEnv(), PATH: `${tools};${PATH}` };
    const run = spawnSync("guardexe", args, { cwd: work, env, encoding: "utf8" });
    say("no shell", `parent ${state}`, "folder only", run.error?.message ?? "started");
    copyFileSync(process.execPath, join(tools, "guardexe.exe"));
  }
  say("node", process.version, "libuv", process.versions.uv);
});
