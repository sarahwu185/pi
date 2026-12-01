// Installs and verifies the pinned Windows runtime: OpenShell, wxc-exec, busybox.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	createReadStream,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "../config.ts";
import { downloadFile, extractZipArchive, getWindowsTarCommand, isOfflineModeEnabled } from "../utils/tools-manager.ts";
import type { BusyboxPin, OpenShellPin, WindowsRuntimePins, WxcExecPin } from "./pins.ts";

export interface WindowsRuntime {
	pins: WindowsRuntimePins;
	openshell: string;
	gateway: string;
	wxcExec: string;
	/** busybox-w32 named `bash.exe`, which makes it run its bash applet. */
	busyboxBash: string;
}

/** Root of everything `pi sandbox` keeps under the agent dir. */
export function getOpenShellDir(): string {
	return join(getAgentDir(), "openshell");
}

/** Download what is missing and check every file against its pinned sha256 (on every call). */
export async function ensureWindowsRuntime(
	pins: WindowsRuntimePins,
	onStatus: (message: string) => void,
): Promise<WindowsRuntime> {
	const runtimeDir = join(getOpenShellDir(), "runtime");
	const openshellDir = join(runtimeDir, pins.openshell.id);
	const wxcDir = join(runtimeDir, pins.wxcExec.id);
	const busyboxDir = join(runtimeDir, pins.busybox.id);
	if (!existsSync(openshellDir)) await installOpenShell(pins.openshell, openshellDir, onStatus);
	if (!existsSync(wxcDir)) await installWxcExec(pins.wxcExec, wxcDir, onStatus);
	if (!existsSync(busyboxDir)) await installBusybox(pins.busybox, busyboxDir, onStatus);

	const runtime: WindowsRuntime = {
		pins,
		openshell: join(openshellDir, "openshell.exe"),
		gateway: join(openshellDir, "openshell-gateway.exe"),
		wxcExec: join(wxcDir, "wxc-exec.exe"),
		busyboxBash: join(busyboxDir, "bash.exe"),
	};
	const checks: [string, string][] = [
		...pins.openshell.binaries.map((binary): [string, string] => [join(openshellDir, binary.name), binary.sha256]),
		[runtime.wxcExec, pins.wxcExec.sha256],
		[runtime.busyboxBash, pins.busybox.sha256],
	];
	await Promise.all(checks.map(([path, sha256]) => expectSha256(path, sha256)));
	return runtime;
}

async function installOpenShell(pin: OpenShellPin, targetDir: string, onStatus: (message: string) => void) {
	const staging = startStaging(targetDir);
	try {
		const archive = join(staging, "openshell.zip");
		await download(pin.archiveUrl, archive, `OpenShell ${pin.version}`, onStatus);
		await expectSha256(archive, pin.archiveSha256);
		const extracted = join(staging, "extracted");
		mkdirSync(extracted);
		extractZipArchive(archive, extracted, "OpenShell");
		const binDir = findSingleBinDir(extracted);
		const files = pin.binaries.map((binary) => join(staging, binary.name));
		for (const binary of pin.binaries) {
			renameSync(join(binDir, binary.name), join(staging, binary.name));
			await expectSha256(join(staging, binary.name), binary.sha256);
		}
		expectSigner(files, pin.signer);
		rmSync(archive);
		rmSync(extracted, { recursive: true });
		renameSync(staging, targetDir);
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

async function installWxcExec(pin: WxcExecPin, targetDir: string, onStatus: (message: string) => void) {
	const staging = startStaging(targetDir);
	try {
		const tarball = join(staging, "mxc-sdk.tgz");
		await download(pin.tarballUrl, tarball, "Microsoft MXC SDK (wxc-exec)", onStatus);
		const integrity = `sha512-${createHash("sha512").update(readFileSync(tarball)).digest("base64")}`;
		if (integrity !== pin.tarballIntegrity) {
			throw new Error(`MXC SDK tarball integrity mismatch: expected ${pin.tarballIntegrity}, got ${integrity}`);
		}
		runTar(["-xzf", tarball, "-C", staging, pin.member]);
		const file = join(staging, "wxc-exec.exe");
		renameSync(join(staging, ...pin.member.split("/")), file);
		await expectSha256(file, pin.sha256);
		expectSigner([file], pin.signer);
		rmSync(tarball);
		rmSync(join(staging, "package"), { recursive: true });
		renameSync(staging, targetDir);
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

async function installBusybox(pin: BusyboxPin, targetDir: string, onStatus: (message: string) => void) {
	const staging = startStaging(targetDir);
	try {
		const file = join(staging, "bash.exe");
		await download(pin.url, file, "busybox-w32 (the sandbox's shell)", onStatus);
		await expectSha256(file, pin.sha256);
		renameSync(staging, targetDir);
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

function startStaging(targetDir: string): string {
	const staging = `${targetDir}.partial-${process.pid}`;
	rmSync(staging, { recursive: true, force: true });
	mkdirSync(staging, { recursive: true });
	return staging;
}

async function download(url: string, dest: string, label: string, onStatus: (message: string) => void) {
	if (isOfflineModeEnabled()) {
		throw new Error(`${label} is not installed and offline mode is on (PI_OFFLINE). Run once without it.`);
	}
	onStatus(`Downloading ${label} from ${url}`);
	await downloadFile(url, dest);
}

function findSingleBinDir(extracted: string): string {
	const found = readdirSync(extracted)
		.map((top) => join(extracted, top, "bin"))
		.filter((dir) => existsSync(dir));
	if (found.length !== 1)
		throw new Error(`OpenShell archive layout changed: expected one <top>/bin, found ${found.length}`);
	return found[0]!;
}

function runTar(args: string[]) {
	const result = spawnSync(getWindowsTarCommand(), args, { encoding: "utf8" });
	if (result.status !== 0) throw new Error(`tar ${args.join(" ")} failed: ${result.stderr || result.error?.message}`);
}

/** Refuse a file whose sha256 differs from its pin. */
export async function expectSha256(path: string, expected: string): Promise<void> {
	const actual = await sha256File(path);
	if (actual !== expected) {
		throw new Error(
			`${path} does not match its pinned sha256 (expected ${expected}, got ${actual}); refusing to run it`,
		);
	}
}

async function sha256File(path: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return hash.digest("hex");
}

/** Refuse files without a valid Authenticode signature whose certificate name is `signer`. */
export function expectSigner(files: string[], signer: string): void {
	// Paths go in an environment variable: `-Command` would join extra arguments into the command text.
	const script =
		"$ErrorActionPreference='Stop'; foreach ($f in ($env:PI_SIGNED_FILES -split \"`n\")) { $s = Get-AuthenticodeSignature -LiteralPath $f; " +
		"$cn = if ($s.SignerCertificate) { $s.SignerCertificate.GetNameInfo('SimpleName', $false) } else { '' }; " +
		'Write-Output ("{0}|{1}" -f $s.Status, $cn) }';
	const result = spawnSync(
		"powershell.exe",
		["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
		{ encoding: "utf8", env: { ...process.env, PI_SIGNED_FILES: files.join("\n") }, windowsHide: true },
	);
	if (result.status !== 0) throw new Error(`Could not check signatures: ${result.stderr || result.error?.message}`);
	const lines = result.stdout.split(/\r?\n/).filter(Boolean);
	files.forEach((file, index) => {
		const [status, name] = (lines[index] ?? "").split("|");
		if (status !== "Valid" || name !== signer) {
			throw new Error(`${file} is not validly signed by ${signer} (status ${status}, signer ${name || "none"})`);
		}
	});
}

/** Write JSON via a temporary file and rename. */
export function writeJsonFile(path: string, value: unknown): void {
	writeFileSync(`${path}.tmp`, `${JSON.stringify(value, null, "\t")}\n`);
	renameSync(`${path}.tmp`, path);
}
