// `pi sandbox`: runs pi inside an OpenShell sandbox on Windows (MXC).
import { spawn, spawnSync } from "node:child_process";
import type { Socket } from "node:net";
import { arch } from "node:os";
import { isAbsolute } from "node:path";
import chalk from "chalk";
import { ensureTool } from "../utils/tools-manager.ts";
import { type GeneratedProvider, planProviders } from "./credentials.ts";
import { type Gateway, startGateway } from "./gateway.ts";
import { getWindowsRuntimePins } from "./pins.ts";
import { reviewProjectChanges, snapshotProject } from "./review.ts";
import { ensureWindowsRuntime, type WindowsRuntime } from "./runtime.ts";
import { copySessionsBack, prepareSandbox, removeSandboxDir } from "./sandbox-setup.ts";
import { forwardTerminal, listenForSandbox } from "./sandbox-terminal.ts";

const CONNECT_TIMEOUT_MS = 90_000;

/** Run `pi sandbox [subcommand | pi args]`; returns the exit code. */
export async function runSandboxCommand(args: string[], cwd: string): Promise<number> {
	switch (args[0]) {
		case "doctor":
			return runDoctor();
		case "--help":
		case "-h":
			printHelp();
			return 0;
		default:
			try {
				return await runSandboxed(args, cwd);
			} catch (error) {
				console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
				return 1;
			}
	}
}

function printHelp() {
	console.log(`Usage: pi sandbox [pi arguments]   run pi inside an OpenShell sandbox (Windows)
       pi sandbox doctor            check that this PC can run sandboxed pi

The sandbox may read pi's own code and write only the current folder.
Model keys never enter the sandbox. On Windows, network confinement is best-effort (MXC limits).`);
}

async function runSandboxed(piArgs: string[], cwd: string): Promise<number> {
	const problem = checkHost();
	if (problem) {
		console.error(chalk.red(`Error: ${problem}`));
		return 1;
	}
	const status = (message: string) => console.error(chalk.dim(message));
	const runtime = await ensureWindowsRuntime(getWindowsRuntimePins(arch())!, status);
	// The sandbox cannot download fd and rg itself.
	const tools: string[] = [];
	for (const name of ["fd", "rg"] as const) {
		const tool = await ensureTool(name, (toolStatus) => status(toolStatus.message));
		const path = tool && (isAbsolute(tool) ? tool : findOnPath(tool));
		if (path) tools.push(path);
	}
	const gateway = await startGateway(runtime, status);
	let listener: Awaited<ReturnType<typeof listenForSandbox>> | undefined;
	let sandbox: ReturnType<typeof prepareSandbox> | undefined;
	try {
		listener = await listenForSandbox();
		sandbox = prepareSandbox(runtime, cwd, piArgs, tools, {
			port: listener.port,
			token: listener.token,
			colorDepth: process.stdout.getColorDepth(),
		});
		const before = snapshotProject(cwd);
		const plan = await planProviders(sandbox.sandboxDir, process.execPath);
		for (const provider of plan.providers) await registerProvider(runtime, gateway, provider);
		for (const line of [...plan.skipped, ...sandbox.warnings]) console.error(chalk.yellow(`Note: ${line}`));
		console.error(
			chalk.yellow(
				"pi runs in an OpenShell sandbox. Files outside this folder are hidden from it; network confinement on Windows is best-effort.",
			),
		);
		await runOpenShell(runtime, gateway, [
			"sandbox",
			"create",
			"--name",
			sandbox.name,
			"--policy",
			sandbox.policyPath,
			"--driver-config-json",
			sandbox.driverConfig,
			"--detach",
			"--no-auto-providers",
			...plan.providers.flatMap((provider) => ["--provider", provider.name]),
		]);
		const socket = await waitForSandbox(runtime, gateway, sandbox.name, listener.connected);
		await forwardTerminal(socket);
		const exitCode = await readExitCode(runtime, gateway, sandbox.name);
		await reviewProjectChanges(cwd, before);
		return exitCode;
	} finally {
		listener?.close();
		if (sandbox) {
			await runOpenShell(runtime, gateway, ["sandbox", "delete", sandbox.name]).catch(() => undefined);
			copySessionsBack(sandbox.sessions);
			removeSandboxDir(sandbox.sandboxDir);
		}
		gateway.stop();
	}
}

/** `ensureTool` returns a bare name for tools found on PATH. */
function findOnPath(command: string): string | undefined {
	const result = spawnSync("where.exe", [command], { encoding: "utf8", windowsHide: true });
	return result.status === 0
		? result.stdout.split(/\r?\n/).find((line) => line.toLowerCase().endsWith(".exe"))
		: undefined;
}

/** Why this host cannot run sandboxed pi, or undefined. */
function checkHost(): string | undefined {
	if (process.platform !== "win32") return "pi sandbox currently runs on Windows only.";
	if (!getWindowsRuntimePins(arch())) return `pi sandbox has no OpenShell build for ${arch()}.`;
	if (!process.stdin.isTTY || !process.stdout.isTTY) return "pi sandbox needs an interactive terminal.";
	// Without the user's desktop session, Node in the sandbox dies at start.
	if (process.env.SSH_CONNECTION || process.env.SSH_CLIENT) {
		return "pi sandbox cannot run over SSH: the sandbox needs this user's desktop session.";
	}
	return undefined;
}

/** Wait until the sandboxed pi connected, or fail when the sandbox stops first. */
async function waitForSandbox(runtime: WindowsRuntime, gateway: Gateway, name: string, connected: Promise<Socket>) {
	let settled = false;
	const failed = (async () => {
		const deadline = Date.now() + CONNECT_TIMEOUT_MS;
		while (!settled && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 1000));
			if (settled) break;
			const state = await readSandbox(runtime, gateway, name);
			if (state && (state.phase === "Error" || state.phase === "Completed")) {
				throw new Error(`The sandbox stopped before pi connected: ${state.message || state.phase}`);
			}
		}
		if (!settled) throw new Error("pi did not start in the sandbox within 90 seconds.");
		return undefined as never;
	})();
	try {
		return await Promise.race([connected, failed]);
	} finally {
		settled = true;
	}
}

interface SandboxState {
	phase: string;
	exitCode: number | null;
	message: string;
}

async function readSandbox(runtime: WindowsRuntime, gateway: Gateway, name: string): Promise<SandboxState | undefined> {
	try {
		const output = await runOpenShell(runtime, gateway, ["sandbox", "get", name, "-o", "json"]);
		const parsed = JSON.parse(output) as {
			phase?: unknown;
			exit_code?: unknown;
			conditions?: { type?: unknown; message?: unknown }[];
		};
		const ready = parsed.conditions?.find((condition) => condition.type === "Ready");
		return {
			phase: typeof parsed.phase === "string" ? parsed.phase : "",
			exitCode: typeof parsed.exit_code === "number" ? parsed.exit_code : null,
			message: typeof ready?.message === "string" ? ready.message : "",
		};
	} catch {
		return undefined;
	}
}

/** The record can take a moment to show the exit code. */
async function readExitCode(runtime: WindowsRuntime, gateway: Gateway, name: string): Promise<number> {
	for (let attempt = 0; attempt < 20; attempt++) {
		const state = await readSandbox(runtime, gateway, name);
		if (state?.exitCode !== null && state?.exitCode !== undefined) return state.exitCode;
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
	return 0;
}

/** The real key is only in the environment of the one `provider create` process. */
async function registerProvider(runtime: WindowsRuntime, gateway: Gateway, provider: GeneratedProvider) {
	await runOpenShell(runtime, gateway, ["profile", "import", "-f", provider.profilePath]);
	await runOpenShell(
		runtime,
		gateway,
		["provider", "create", "--name", provider.name, "--type", provider.name, "--credential", provider.envVar],
		{ [provider.envVar]: provider.key },
	);
}

/** Resolves with stdout, rejects with stderr. */
function runOpenShell(
	runtime: WindowsRuntime,
	gateway: Gateway,
	args: string[],
	extraEnv?: Record<string, string>,
): Promise<string> {
	return new Promise((resolve, reject) => {
		const env = extraEnv ? { ...gateway.cliEnv, ...extraEnv } : gateway.cliEnv;
		const child = spawn(runtime.openshell, args, { env, windowsHide: true });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (data: Buffer) => {
			stdout += data.toString("utf8");
		});
		child.stderr.on("data", (data: Buffer) => {
			stderr += data.toString("utf8");
		});
		child.on("error", reject);
		child.on("exit", (code) => {
			if (code === 0) resolve(stdout);
			else reject(new Error(`openshell ${args.slice(0, 2).join(" ")} failed: ${stderr.trim() || `exit ${code}`}`));
		});
	});
}

function runDoctor(): number {
	const problem = checkHost();
	console.log(`Platform: ${process.platform} ${arch()}`);
	console.log(`Session: ${process.env.SESSIONNAME ?? "unknown"}`);
	if (problem) {
		console.log(chalk.red(problem));
		return 1;
	}
	console.log(chalk.green("This terminal can run pi sandbox."));
	return 0;
}
