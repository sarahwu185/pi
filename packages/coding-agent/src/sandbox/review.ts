// The review after `pi sandbox`: what the sandbox changed in the project, and in git, an offer to revert it.
import { spawnSync } from "node:child_process";
import { readdirSync, rmSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { createInterface } from "node:readline/promises";
import chalk from "chalk";

/** The project's state when the sandbox started. */
export type ProjectSnapshot =
	| {
			kind: "git";
			/** The project folder; the sandbox can write nowhere else in the repository. */
			dir: string;
			/** `git stash create` of the start state, or HEAD when nothing was modified. */
			base: string;
			untracked: Set<string>;
	  }
	| { kind: "files"; files: Map<string, string> }
	| { kind: "none"; reason: string };

const MAX_WALKED_FILES = 20_000;
const SKIPPED_DIRS = new Set([".git", "node_modules"]);

/** Record the project's state; changes neither files nor git state. */
export function snapshotProject(cwd: string): ProjectSnapshot {
	if (git(cwd, ["rev-parse", "--show-toplevel"]).ok) {
		const head = git(cwd, ["rev-parse", "--verify", "HEAD"]);
		if (!head.ok) return { kind: "none", reason: "the git repository has no commit yet" };
		const stash = git(cwd, ["stash", "create"]);
		const base = stash.ok && stash.output ? stash.output : head.output;
		return { kind: "git", dir: cwd, base, untracked: new Set(listUntracked(cwd)) };
	}
	const files = new Map<string, string>();
	const complete = walkFiles(cwd, cwd, files);
	if (!complete) return { kind: "none", reason: `the folder has more than ${MAX_WALKED_FILES} files` };
	return { kind: "files", files };
}

/** Show what the sandbox changed and, in a git repository, offer to put it back. */
export async function reviewProjectChanges(cwd: string, snapshot: ProjectSnapshot): Promise<void> {
	switch (snapshot.kind) {
		case "none":
			console.error(chalk.dim(`No change summary: ${snapshot.reason}.`));
			return;
		case "files":
			return reportFileChanges(cwd, snapshot.files);
		case "git":
			return reviewGitChanges(snapshot);
	}
}

type GitSnapshot = Extract<ProjectSnapshot, { kind: "git" }>;

/** Paths relative to the project folder. */
export interface GitChanges {
	changed: string[];
	added: string[];
}

/** Compare the project folder with its snapshot. */
export function diffGitSnapshot(snapshot: GitSnapshot): GitChanges {
	const changed = git(snapshot.dir, ["diff", "--relative", "--name-only", snapshot.base, "--", "."])
		.output.split("\n")
		.filter(Boolean);
	const added = listUntracked(snapshot.dir).filter((file) => !snapshot.untracked.has(file));
	return { changed, added };
}

/** Restore tracked files to the snapshot and delete added ones; returns git's error, if any. */
export function revertGitChanges(snapshot: GitSnapshot, changes: GitChanges): string | undefined {
	for (const file of changes.added) rmSync(join(snapshot.dir, file), { force: true });
	if (changes.changed.length === 0) return undefined;
	const restored = git(snapshot.dir, ["restore", `--source=${snapshot.base}`, "--worktree", "--", ...changes.changed]);
	return restored.ok ? undefined : restored.output;
}

async function reviewGitChanges(snapshot: GitSnapshot) {
	const changes = diffGitSnapshot(snapshot);
	if (changes.changed.length === 0 && changes.added.length === 0) {
		console.error(chalk.dim("The sandbox changed no files."));
		return;
	}
	console.error(chalk.bold("\nThe sandbox changed these files:"));
	if (changes.changed.length > 0) {
		console.error(git(snapshot.dir, ["diff", "--relative", "--stat", snapshot.base, "--", "."]).output);
	}
	for (const file of changes.added) console.error(`  ${chalk.green("added")} ${file}`);
	const rl = createInterface({ input: process.stdin, output: process.stderr });
	const answer = (await rl.question("Keep these changes? [Y]es / [r]evert: ")).trim().toLowerCase();
	rl.close();
	if (answer !== "r" && answer !== "revert") return;
	const error = revertGitChanges(snapshot, changes);
	console.error(error ? chalk.red(`Could not restore all files: ${error}`) : chalk.dim("Reverted."));
}

function reportFileChanges(cwd: string, before: Map<string, string>) {
	const after = new Map<string, string>();
	walkFiles(cwd, cwd, after);
	const added = [...after.keys()].filter((file) => !before.has(file));
	const changed = [...after.keys()].filter((file) => before.has(file) && before.get(file) !== after.get(file));
	const removed = [...before.keys()].filter((file) => !after.has(file));
	if (added.length + changed.length + removed.length === 0) {
		console.error(chalk.dim("The sandbox changed no files."));
		return;
	}
	console.error(chalk.bold("\nThe sandbox changed these files (not a git repository, so they cannot be reverted):"));
	for (const file of changed) console.error(`  ${chalk.yellow("changed")} ${file}`);
	for (const file of added) console.error(`  ${chalk.green("added")} ${file}`);
	for (const file of removed) console.error(`  ${chalk.red("removed")} ${file}`);
}

/** False when the walk hit its limit. */
function walkFiles(root: string, dir: string, files: Map<string, string>): boolean {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (SKIPPED_DIRS.has(entry.name)) continue;
			if (!walkFiles(root, path, files)) return false;
		} else if (entry.isFile()) {
			const stats = statSync(path);
			files.set(relative(root, path), `${stats.size}:${stats.mtimeMs}`);
			if (files.size > MAX_WALKED_FILES) return false;
		}
	}
	return true;
}

function listUntracked(dir: string): string[] {
	return git(dir, ["ls-files", "--others", "--exclude-standard"]).output.split("\n").filter(Boolean);
}

function git(cwd: string, args: string[]): { ok: boolean; output: string } {
	const result = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
	const ok = !result.error && result.status === 0;
	return { ok, output: (ok ? result.stdout : result.stderr || result.error?.message || "").trim() };
}
