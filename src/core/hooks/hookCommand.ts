import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join, posix, resolve, sep, win32 } from "node:path";
import { HOOK_FILE_MAX_BYTES, type HookFile, type HookPart } from "@shared/hooks";
import { hostPlatform } from "../platform";
import { digestFile, needsItsFolder } from "../programFile";

/**
 * The files a hook's command line names, and the line with each replaced by
 * a placeholder for its kept copy (docs/hooks.md, "Kept copies"): only a
 * copy of what the person approved runs, never the file as it is later. A
 * native program is the exception: it loads the libraries beside it, so it
 * runs where it is installed, while its bytes are the approved ones.
 *
 * A file counts when a word of the line, quotes taken off, resolves to a
 * regular file under the home folder or the project's folder: an absolute
 * path, one under `~`, `$HOME` or `$CLAUDE_PROJECT_DIR` (in Claude Code's
 * documented form `"$CLAUDE_PROJECT_DIR"/.claude/hooks/x.sh` too), or a
 * relative path, which Claude Code runs from the project's folder. A word
 * that names a file from the project's folder and is not kept so marks the
 * hook `unkept`, since it would run what the crewmate's working copy holds:
 * one under `$CLAUDE_PROJECT_DIR`, `./` or `../` anywhere in the line, or a
 * relative path where the line names a program to run or the script a shell
 * or interpreter runs (`.claude/hooks/guard.sh`, `bash scripts/check.sh`),
 * in a user hook or missing from the project's folder. A name with no folder
 * counts only as that script (`python3 guard.py`): anywhere else it may be
 * any word. Other relative arguments, such as `eslint src/`, are what a
 * program reads, which is not pinned.
 */

export type HookPlaces = {
  home: string;
  /** The project's own folder, for a project's hook; never a task's working copy. */
  project?: string;
};

/** A run of characters a shell reads as one word's text, quotes and expansions of the two folders included. */
const WORD = /(?:"[^"\n]*"|'[^'\n]*'|[^\s;&|<>()`'"])+/g;

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

/** A word's text with its quotes taken off. */
function unquoted(word: string): string {
  let text = "";
  for (const piece of word.match(/"[^"]*"|'[^']*'|[^'"]+/g) ?? []) {
    if (piece.startsWith("'")) text += piece.slice(1, -1);
    else text += piece.startsWith('"') ? piece.slice(1, -1) : piece;
  }
  return text;
}

/**
 * A word that names a file from the project's folder, which a crewmate's
 * hook would read from its working copy, where the crewmate writes, unless
 * a kept copy runs in its place.
 */
function fromProject(word: string, runs: boolean): boolean {
  const text = unquoted(word);
  if (/^(?:\$\{CLAUDE_PROJECT_DIR\}|\$CLAUDE_PROJECT_DIR\b|\.\.?\/)/.test(text)) return true;
  return runs && text.includes("/") && !isAbsolute(text) && !/^(?:~|\$)/.test(text);
}

/**
 * Programs whose first argument that is not an option is the script they
 * run, each with its options after which it runs code given inline or a
 * module instead.
 */
const RUNS_SCRIPT = new Map<string, readonly string[]>([
  ...["sh", "bash", "zsh", "dash"].map((shell): [string, string[]] => [shell, ["-c"]]),
  ["node", ["-e", "-p", "--eval", "--print"]],
  ["bun", ["-e", "-p", "--eval", "--print"]],
  ["python", ["-c", "-m"]],
  ["python3", ["-c", "-m"]],
  ["ruby", ["-e"]],
  ["perl", ["-e", "-E"]],
]);

/** A program's entry in `RUNS_SCRIPT`: looked up by its file name, a Windows path's and `.exe` included. */
const programName = (program: string) => win32.basename(program).replace(/\.exe$/i, "");

/** The entry of an interpreter under its other names: a version's (`python3.12`), Debian's `nodejs` and Windows' `py`. */
function otherName(name: string): string {
  if (name === "nodejs") return "node";
  return name === "py" ? "python" : name.replace(/[\d.]+$/, "");
}

/** What may stand before a command's program: a variable it sets, a shell's own word, or a program that starts it. */
const BEFORE_PROGRAM =
  /^(?:[A-Za-z_]\w*=.*|!|\{|if|then|elif|else|while|until|do|time|exec|command|(?:.*\/)?(?:env|nohup|nice))$/s;

/**
 * The options of `RUNS_SCRIPT`'s programs whose value is the next word, so
 * that value is not the script. One missing here makes its value read as the
 * script, which lists the hook as Not run rather than running it.
 */
const OPTION_VALUE = new Map<string, RegExp>([
  ...["sh", "bash", "zsh", "dash"].map((shell): [string, RegExp] => [
    shell,
    /^(?:[-+][A-Za-z]*[oO]|--rcfile|--init-file)$/,
  ]),
  [
    "node",
    /^(?:-r|--require|--import|--loader|--experimental-loader|-C|--conditions|--env-file|--env-file-if-exists|--input-type|--run|--title|--watch-path)$/,
  ],
  ["bun", /^(?:-r|--preload|--env-file|-c|--config|--cwd)$/],
  ["python", /^(?:-[A-Za-z]*[WX]|--check-hash-based-pycs)$/],
  ["python3", /^(?:-[A-Za-z]*[WX]|--check-hash-based-pycs)$/],
  ["ruby", /^-[rICE]$/],
  ["perl", /^-I$/],
]);

/** An option that has `name` read its program from standard input, so a word after it is that program's argument. */
const readsInput = (name: string, option: string) =>
  /^(?:sh|bash|zsh|dash)$/.test(name) ? /^-[A-Za-z]*s[A-Za-z]*$/.test(option) : option === "-";

/**
 * Whether `option` is one of `options`, alone or within a cluster of short
 * options such as `-lc` or `-ne`, where the code still follows.
 */
function inlineCode(option: string, options: readonly string[]): boolean {
  if (options.includes(option)) return true;
  if (!/^-[A-Za-z]{2,}$/.test(option)) return false;
  return options.some((one) => /^-[A-Za-z]$/.test(one) && option.includes(one[1] ?? ""));
}

type LineWord = {
  word: string;
  index: number;
  /** A program, or a word where a shell or interpreter takes its script: what an organization's hook must name in full. */
  runs: boolean;
  /** Certainly a file the line runs, so one with no folder in its name is a file too. */
  script: boolean;
};

/**
 * Each word of a command line with whether the line runs it: a program, at
 * the line's start and after each `;`, `&`, `|`, `(` or line break, never
 * after a redirection such as `&>` or `2>&1`, or the script a shell or
 * interpreter it names runs, as an argument or from `<`. Code given inline,
 * as `bash -c` or `node -e` takes it, is the command's own text, kept whole.
 * An option's value, a redirection's number and target, and what follows
 * `python3 -` or `bash -s` are never the script, and since `bun lint` runs a
 * package's script by its name, a name counts after `bun` only with an ending.
 *
 * `runs` holds only an interpreter's first word that is not an option, and
 * leaves out an interpreter behind another word (`env python3`) or under
 * another name (`python3.12`): an organization's hook written so already
 * runs, and would stop every call.
 */
function* lineWords(command: string): Generator<LineWord> {
  let end = 0;
  let name = "";
  let inline: readonly string[] | undefined;
  let value = false;
  let input = false;
  let before = false;
  let plain = true;
  for (const match of command.matchAll(WORD)) {
    const word = match[0];
    const text = unquoted(word);
    const index = match.index ?? 0;
    const between = command.slice(end, index);
    const gap = between.replace(/&>>?|>>?&|<&/g, "");
    const program = end === 0 ? /^\s*$/.test(gap) : /[;&|(\n]/.test(gap);
    const runs = program || (inline !== undefined && plain && !word.startsWith("-"));
    end = index + word.length;
    let script = false;
    if (program || (before && !text.startsWith("-"))) {
      const own = programName(text);
      name = RUNS_SCRIPT.has(own) ? own : otherName(own);
      inline = RUNS_SCRIPT.get(name);
      plain = program && name === own;
      before = BEFORE_PROGRAM.test(text);
      script = !program && !before && text.includes("/");
      value = input = false;
    } else if (inline) {
      const redirect = /[<>]+[&|]?(?=\s*$)/.exec(between)?.[0];
      const redirects =
        redirect !== undefined || (/^\d+$/.test(word) && /[<>]/.test(command[end] ?? ""));
      if (runs) plain = false;
      if (redirects) script = redirect === "<";
      else if (value) value = false;
      else if (text.startsWith("-") || (name === "bun" && text === "run")) {
        if (inlineCode(text, inline)) inline = undefined;
        value = OPTION_VALUE.get(name)?.test(text) ?? false;
        input ||= readsInput(name, text);
      } else {
        script = !input && (name !== "bun" || win32.extname(text) !== "");
        inline = undefined;
      }
    }
    yield { word, index, runs, script };
  }
}

/** A word the line runs from the working copy, unless a kept copy runs in its place. */
function runsWorkingCopy({ word, runs, script }: LineWord): boolean {
  if (fromProject(word, runs)) return true;
  const text = unquoted(word);
  return script && text !== "" && !isAbsolute(text) && !/^[~$]/.test(text);
}

/**
 * A word's text with its quotes taken off and the two folders' names
 * expanded; undefined when it expands anything else, or is a name with no
 * folder that is not a `script`.
 */
function wordPath(word: string, script: boolean, places: HookPlaces): string | undefined {
  const text = unquoted(word);
  const project = places.project;
  const expanded = text
    .replace(/^~(?=\/|$)/, places.home)
    .replace(/\$\{HOME\}|\$HOME\b/g, places.home)
    .replace(/\$\{CLAUDE_PROJECT_DIR\}|\$CLAUDE_PROJECT_DIR\b/g, project ?? "\u0000");
  if (expanded.includes("\u0000") || expanded.includes("$")) return undefined;
  if (!script && !expanded.includes("/") && !expanded.includes(sep)) return undefined;
  if (expanded.startsWith("-")) return undefined;
  return isAbsolute(expanded)
    ? resolve(expanded)
    : project
      ? resolve(project, expanded)
      : undefined;
}

const under = (path: string, folder: string) =>
  path === folder || path.startsWith(`${folder}${sep}`);

/** A file a command names; a program's bytes are not held, since no copy of it is kept. */
export type NamedHookFile = HookFile & { data?: Buffer };

async function readNamed(path: string): Promise<NamedHookFile | "large" | undefined> {
  try {
    const found = await stat(path);
    if (!found.isFile()) return undefined;
    const exec = (found.mode & 0o111) !== 0;
    if (await needsItsFolder(path))
      return { path, sha256: await digestFile(path), size: found.size, exec, program: true };
    if (found.size > HOOK_FILE_MAX_BYTES) return "large";
    const data = await readFile(path);
    return { path, sha256: sha256(data), size: data.length, exec, data };
  } catch {
    return undefined;
  }
}

/** The files a command names and its parts, each file read now. */
export async function hookCommandFiles(
  command: string,
  places: HookPlaces,
): Promise<{
  files: NamedHookFile[];
  parts: HookPart[];
  large: boolean;
  /** A word names a file from the project's folder that has no kept copy, so it would run from the working copy. */
  unkept: boolean;
}> {
  const files: NamedHookFile[] = [];
  const parts: HookPart[] = [];
  let large = false;
  let unkept = false;
  let at = 0;
  for (const each of lineWords(command)) {
    const { word, index: start, script } = each;
    const path = wordPath(word, script, places);
    const inside =
      path !== undefined &&
      (under(path, places.home) || (places.project !== undefined && under(path, places.project)));
    const read = inside && path ? await readNamed(path) : undefined;
    if (read === "large") large = true;
    if (!path || !read || read === "large") {
      if (runsWorkingCopy(each)) unkept = true;
      continue;
    }
    if (start > at) parts.push(command.slice(at, start));
    let index = files.findIndex((file) => file.path === path);
    if (index < 0) {
      files.push(read);
      index = files.length - 1;
    }
    parts.push({ file: index });
    at = start + word.length;
  }
  if (at < command.length) parts.push(command.slice(at));
  return { files, parts, large, unkept };
}

/**
 * Why an organization's hook command cannot run as written, or undefined
 * when it can (docs/hooks.md, "An organization's hooks"): each program the
 * line runs, and each script a shell or interpreter it names runs, must be
 * an absolute path the administrator installed, and no word may name a
 * file from the project's folder, since the crewmate's working copy would
 * decide what runs.
 */
export function organizationCommandProblem(
  command: string,
): "not-absolute" | "working-copy" | undefined {
  const absolute = (word: string) => {
    const text = unquoted(word);
    return posix.isAbsolute(text) || /^(?:[A-Za-z]:[\\/]|\\\\)/.test(text);
  };
  let any = false;
  for (const { word, runs } of lineWords(command)) {
    any = true;
    if (fromProject(word, runs)) return "working-copy";
    if (runs && !absolute(word)) return "not-absolute";
  }
  return any ? undefined : "not-absolute";
}

/** A path as one shell word, in single quotes. */
export function shellWord(path: string, platform: NodeJS.Platform = hostPlatform()): string {
  if (platform === "win32") return `"${path.replace(/"/g, '""')}"`;
  return `'${path.replace(/'/g, `'\\''`)}'`;
}

/**
 * The command line that runs, each file part naming what runs in its place
 * (`copy` gives a file index's path: its kept copy, or a program's own
 * path), or undefined when a copy is missing.
 */
export function runLine(
  parts: readonly HookPart[],
  copy: (index: number) => string | undefined,
  platform: NodeJS.Platform = hostPlatform(),
): string | undefined {
  let line = "";
  for (const part of parts) {
    if (typeof part === "string") {
      line += part;
      continue;
    }
    const path = copy(part.file);
    if (!path) return undefined;
    line += shellWord(path, platform);
  }
  return line;
}

/** Where a kept copy sits under a folder of copies: its fingerprint, then its own name. */
export function keptCopyPath(root: string, file: { sha256: string; name: string }): string {
  return join(root, file.sha256, file.name);
}

/**
 * What an approved command line still runs from the working copy, each file
 * it keeps a copy of set aside: only one approved while Infinitary did not
 * read that word as the script it runs.
 */
export function unkeptScript(hook: {
  parts: readonly HookPart[];
  files: readonly Pick<HookFile, "path">[];
}): string | undefined {
  const line = runLine(hook.parts, (index) => hook.files[index]?.path);
  for (const each of lineWords(line ?? "")) if (runsWorkingCopy(each)) return unquoted(each.word);
  return undefined;
}
