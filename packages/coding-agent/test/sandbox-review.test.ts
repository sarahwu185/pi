import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { diffGitSnapshot, revertGitChanges, snapshotProject } from "../src/sandbox/review.ts";

const dirs: string[] = [];

function git(cwd: string, ...args: string[]) {
	const result = spawnSync("git", args, { cwd, encoding: "utf8" });
	if (result.status !== 0) throw new Error(result.stderr);
	return result.stdout.trim();
}

function createRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-sandbox-review-"));
	dirs.push(dir);
	git(dir, "init", "-q");
	git(dir, "config", "user.email", "test@example.com");
	git(dir, "config", "user.name", "test");
	git(dir, "config", "core.autocrlf", "false");
	writeFileSync(join(dir, "kept.txt"), "original\n");
	writeFileSync(join(dir, "edited.txt"), "original\n");
	writeFileSync(join(dir, "deleted.txt"), "original\n");
	git(dir, "add", ".");
	git(dir, "commit", "-q", "-m", "init");
	return dir;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("sandbox review in a git repository", () => {
	it("reports what the sandbox changed, not what was changed before it started", () => {
		const repo = createRepo();
		writeFileSync(join(repo, "kept.txt"), "edited before the sandbox\n");
		writeFileSync(join(repo, "notes.txt"), "untracked before the sandbox\n");
		const snapshot = snapshotProject(repo);
		expect(snapshot.kind).toBe("git");
		if (snapshot.kind !== "git") return;

		writeFileSync(join(repo, "edited.txt"), "edited by the sandbox\n");
		unlinkSync(join(repo, "deleted.txt"));
		writeFileSync(join(repo, "added.txt"), "added by the sandbox\n");

		const changes = diffGitSnapshot(snapshot);
		expect(changes.changed.sort()).toEqual(["deleted.txt", "edited.txt"]);
		expect(changes.added).toEqual(["added.txt"]);
	});

	it("reverts the sandbox's changes and keeps changes made before it started", () => {
		const repo = createRepo();
		writeFileSync(join(repo, "kept.txt"), "edited before the sandbox\n");
		const snapshot = snapshotProject(repo);
		if (snapshot.kind !== "git") throw new Error("expected a git snapshot");

		writeFileSync(join(repo, "kept.txt"), "edited by the sandbox\n");
		writeFileSync(join(repo, "edited.txt"), "edited by the sandbox\n");
		unlinkSync(join(repo, "deleted.txt"));
		writeFileSync(join(repo, "added.txt"), "added by the sandbox\n");

		expect(revertGitChanges(snapshot, diffGitSnapshot(snapshot))).toBeUndefined();
		expect(readFileSync(join(repo, "kept.txt"), "utf8")).toBe("edited before the sandbox\n");
		expect(readFileSync(join(repo, "edited.txt"), "utf8")).toBe("original\n");
		expect(readFileSync(join(repo, "deleted.txt"), "utf8")).toBe("original\n");
		expect(diffGitSnapshot(snapshot)).toEqual({ changed: [], added: [] });
		// The snapshot left no stash entry behind.
		expect(git(repo, "stash", "list")).toBe("");
	});
});

describe("sandbox review in a subfolder of a git repository", () => {
	it("covers only the project folder, so changes elsewhere in the repository are never reverted", () => {
		const repo = createRepo();
		const project = join(repo, "project");
		mkdirSync(project);
		writeFileSync(join(project, "app.txt"), "original\n");
		git(repo, "add", ".");
		git(repo, "commit", "-q", "-m", "project");
		const snapshot = snapshotProject(project);
		if (snapshot.kind !== "git") throw new Error("expected a git snapshot");

		writeFileSync(join(project, "app.txt"), "edited by the sandbox\n");
		writeFileSync(join(repo, "edited.txt"), "edited by another program during the run\n");
		writeFileSync(join(repo, "outside.txt"), "added by another program\n");

		const changes = diffGitSnapshot(snapshot);
		expect(changes).toEqual({ changed: ["app.txt"], added: [] });
		expect(revertGitChanges(snapshot, changes)).toBeUndefined();
		expect(readFileSync(join(project, "app.txt"), "utf8")).toBe("original\n");
		expect(readFileSync(join(repo, "edited.txt"), "utf8")).toBe("edited by another program during the run\n");
	});
});

describe("sandbox review outside git", () => {
	it("records the files of a plain folder", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-sandbox-review-"));
		dirs.push(dir);
		writeFileSync(join(dir, "a.txt"), "a");
		const snapshot = snapshotProject(dir);
		expect(snapshot.kind).toBe("files");
		if (snapshot.kind === "files") expect([...snapshot.files.keys()]).toEqual(["a.txt"]);
	});
});
