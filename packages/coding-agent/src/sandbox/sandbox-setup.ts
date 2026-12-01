// Prepares one MXC sandbox: its folder, the sandboxed agent dir, the policy, and the command that starts the sandboxed pi.
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ENV_AGENT_DIR, ENV_SESSION_DIR, getAgentDir, getPackageDir, isBunBinary } from "../config.ts";
import { getDefaultSessionDir } from "../core/session-manager.ts";
import { SettingsManager } from "../core/settings-manager.ts";
import { isLoopbackUrl } from "./credentials.ts";
import { getOpenShellDir, type WindowsRuntime, writeJsonFile } from "./runtime.ts";
import type { SandboxTerminalTarget } from "./sandbox-terminal.ts";

/** What the sandboxed pi reads at start (`pi sandbox sandbox <file>`). */
export interface SandboxConfig {
	terminal: SandboxTerminalTarget;
	env: Record<string, string>;
	pathPrepend: string[];
	/** The project folder; the sandbox process itself starts in the sandbox folder. */
	cwd: string;
	args: string[];
}

export interface PreparedSandbox {
	name: string;
	sandboxDir: string;
	policyPath: string;
	driverConfig: string;
	warnings: string[];
	sessions: SandboxSessions;
}

/** The project's sessions, copied into the sandbox at start and back at exit. */
export interface SandboxSessions {
	hostDir: string;
	sandboxDir: string;
	/** Modification time of each copied file, so only changed ones go back. */
	copiedIn: Map<string, number>;
}

// MXC silently grants nothing on a folder path of 260 characters or more. pi's session folder name contains the
// project path, so sessions are copied instead of granted.
const MAX_GRANT_PATH = 259;

/** Never `auth.json`. */
const COPIED_AGENT_ENTRIES = [
	"settings.json",
	"models.json",
	"keybindings.json",
	"extensions",
	"skills",
	"prompts",
	"themes",
];

/** Write the sandbox folder, sandboxed agent dir, policy and start config. `tools` are fd and rg, copied into the sandbox. */
export function prepareSandbox(
	runtime: WindowsRuntime,
	cwd: string,
	piArgs: string[],
	tools: string[],
	terminal: SandboxTerminalTarget,
): PreparedSandbox {
	const name = `pi-${slug(basename(cwd))}-${randomBytes(3).toString("hex")}`;
	const sandboxDir = join(getOpenShellDir(), "sandboxes", name);
	const agentDir = join(sandboxDir, "agent");
	const homeDir = join(sandboxDir, "home");
	const code = getPiCodeGrants();
	const readOnly = [...code.paths, dirname(runtime.busyboxBash)];
	const readWrite = [cwd, sandboxDir];
	const tooLong = [...readOnly, ...readWrite].filter((path) => path.length > MAX_GRANT_PATH);
	if (tooLong.length > 0) {
		throw new Error(
			`The sandbox cannot be given folders whose path has more than ${MAX_GRANT_PATH} characters:\n  ${tooLong.join("\n  ")}`,
		);
	}

	mkdirSync(agentDir, { recursive: true });
	mkdirSync(homeDir, { recursive: true });
	const hostAgentDir = getAgentDir();
	const warnings = copyAgentDir(hostAgentDir, agentDir, runtime.busyboxBash);
	const sessions = copySessionsIn(getHostSessionDir(cwd, hostAgentDir), join(sandboxDir, "sessions"));
	const binDir = join(agentDir, "bin");
	mkdirSync(binDir, { recursive: true });
	for (const tool of tools) cpSync(tool, join(binDir, basename(tool)));

	const policyPath = join(sandboxDir, "policy.yaml");
	writeFileSync(policyPath, renderPolicy(readOnly, readWrite));
	const sandboxConfigPath = join(sandboxDir, "sandbox.json");
	const config: SandboxConfig = {
		terminal,
		env: sandboxEnv(agentDir, homeDir, sessions.sandboxDir),
		pathPrepend: [dirname(runtime.busyboxBash)],
		cwd,
		args: piArgs,
	};
	writeJsonFile(sandboxConfigPath, config);
	// Started in the sandbox folder: the supervisor writes `.openshell-runtime/` into the start folder.
	const driverConfig = JSON.stringify({
		mxc: { command: [...code.command, "sandbox", "enter", sandboxConfigPath], cwd: sandboxDir },
	});
	return { name, sandboxDir, policyPath, driverConfig, warnings, sessions };
}

function copySessionsIn(hostDir: string, sandboxDir: string): SandboxSessions {
	mkdirSync(sandboxDir, { recursive: true });
	const copiedIn = new Map<string, number>();
	if (existsSync(hostDir)) {
		for (const name of readdirSync(hostDir)) {
			const source = join(hostDir, name);
			if (!statSync(source).isFile()) continue;
			cpSync(source, join(sandboxDir, name));
			copiedIn.set(name, statSync(join(sandboxDir, name)).mtimeMs);
		}
	}
	return { hostDir, sandboxDir, copiedIn };
}

/** Copy sessions the sandboxed pi created or changed back to the host. */
export function copySessionsBack(sessions: SandboxSessions): void {
	if (!existsSync(sessions.sandboxDir)) return;
	for (const name of readdirSync(sessions.sandboxDir)) {
		const source = join(sessions.sandboxDir, name);
		const stats = statSync(source);
		if (!stats.isFile() || sessions.copiedIn.get(name) === stats.mtimeMs) continue;
		mkdirSync(sessions.hostDir, { recursive: true });
		cpSync(source, join(sessions.hostDir, name));
	}
}

/** Remove a sandbox folder once its sandbox is deleted. */
export function removeSandboxDir(sandboxDir: string): void {
	rmSync(sandboxDir, { recursive: true, force: true });
}

function slug(value: string): string {
	return (
		value
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 24) || "project"
	);
}

/** Copy the user's config, set busybox as the shell, and drop non-local API keys from `models.json`. */
function copyAgentDir(hostAgentDir: string, agentDir: string, busyboxBash: string): string[] {
	for (const entry of COPIED_AGENT_ENTRIES) {
		const source = join(hostAgentDir, entry);
		if (existsSync(source)) cpSync(source, join(agentDir, entry), { recursive: true });
	}
	const settingsPath = join(agentDir, "settings.json");
	const settings = readJsonObject(settingsPath) ?? {};
	// Git Bash cannot start in an MXC sandbox.
	settings.shellPath = busyboxBash;
	writeJsonFile(settingsPath, settings);

	const warnings: string[] = [];
	const modelsPath = join(agentDir, "models.json");
	if (!existsSync(modelsPath)) return warnings;
	const models = readJsonObject(modelsPath);
	if (!models) {
		rmSync(modelsPath);
		warnings.push("models.json could not be read, so its custom models are not available in the sandbox");
		return warnings;
	}
	const providers = models.providers;
	if (providers && typeof providers === "object") {
		for (const [id, provider] of Object.entries(providers as Record<string, unknown>)) {
			if (provider && typeof provider === "object" && "apiKey" in provider && !isLoopbackProvider(provider)) {
				delete (provider as Record<string, unknown>).apiKey;
				warnings.push(`the key of custom provider "${id}" in models.json stays outside the sandbox`);
			}
		}
	}
	writeJsonFile(modelsPath, models);
	return warnings;
}

function isLoopbackProvider(provider: object): boolean {
	const baseUrl = (provider as Record<string, unknown>).baseUrl;
	return typeof baseUrl === "string" && isLoopbackUrl(baseUrl);
}

function readJsonObject(path: string): Record<string, unknown> | undefined {
	if (!existsSync(path)) return undefined;
	try {
		const value: unknown = JSON.parse(readFileSync(path, "utf8"));
		return value && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

function getHostSessionDir(cwd: string, hostAgentDir: string): string {
	const fromEnv = process.env[ENV_SESSION_DIR];
	if (fromEnv) return fromEnv;
	const fromSettings = SettingsManager.create(cwd, hostAgentDir, { projectTrusted: false }).getSessionDir();
	return fromSettings ?? getDefaultSessionDir(cwd, hostAgentDir);
}

/** Read-only paths the sandbox needs to run this pi, and the command that starts it. */
function getPiCodeGrants(): { paths: string[]; command: string[] } {
	if (isBunBinary) return { paths: [dirname(process.execPath)], command: [process.execPath] };
	const entry = process.argv[1]!;
	// Without these, Node's path resolution lstats the drive root, which the sandbox denies.
	const node = [process.execPath, "--preserve-symlinks", "--preserve-symlinks-main", ...absoluteExecArgv(), entry];
	const packageDir = getPackageDir();
	const paths = [dirname(process.execPath)];
	if (entry.endsWith(".ts")) {
		const workspaceRoot = dirname(dirname(packageDir));
		paths.push(join(workspaceRoot, "packages"), join(workspaceRoot, "node_modules"));
		for (const file of readdirSync(workspaceRoot)) {
			const path = join(workspaceRoot, file);
			if (file.endsWith(".json") && statSync(path).isFile()) paths.push(path);
		}
		return { paths, command: node };
	}
	paths.push(packageDir);
	for (let dir = dirname(packageDir); dir !== dirname(dir); dir = dirname(dir)) {
		const nodeModules = basename(dir) === "node_modules" ? dir : join(dir, "node_modules");
		if (existsSync(nodeModules) && !paths.includes(nodeModules)) paths.push(nodeModules);
	}
	return { paths, command: node };
}

/** Node flags with relative `--import`/`--require` paths made absolute, since the sandbox starts in another folder. */
function absoluteExecArgv(): string[] {
	const result: string[] = [];
	const args = process.execArgv;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		const match = /^(--import|--require|-r)(=(.*))?$/.exec(arg);
		if (!match) {
			result.push(arg);
			continue;
		}
		const value = match[2] ? match[3]! : args[++index];
		if (value === undefined) {
			result.push(arg);
			continue;
		}
		const isRelativePath = value.startsWith("./") || value.startsWith("../") || value.startsWith(".\\");
		result.push(match[1]!, isRelativePath ? pathToFileURL(resolve(value)).href : value);
	}
	return result;
}

function renderPolicy(readOnly: string[], readWrite: string[]): string {
	const list = (paths: string[]) => paths.map((path) => `    - ${JSON.stringify(path)}`);
	return [
		"version: 1",
		"filesystem_policy:",
		"  include_workdir: false",
		"  read_only:",
		...list(readOnly),
		"  read_write:",
		...list(readWrite),
		"ui:",
		// Node loads user32, which needs a desktop.
		"  allow_graphical_ui: true",
		"  clipboard: none",
		"  allow_input_injection: false",
		"",
	].join("\n");
}

const TERMINAL_ENV = [
	"TERM",
	"COLORTERM",
	"TERM_PROGRAM",
	"TERM_PROGRAM_VERSION",
	"WT_SESSION",
	"WT_PROFILE_ID",
	"LANG",
];

function sandboxEnv(agentDir: string, homeDir: string, sessionDir: string): Record<string, string> {
	const env: Record<string, string> = {
		[ENV_AGENT_DIR]: agentDir,
		[ENV_SESSION_DIR]: sessionDir,
		USERPROFILE: homeDir,
		HOME: homeDir,
		PI_SANDBOX: "1",
		PI_SKIP_VERSION_CHECK: "1",
	};
	for (const name of TERMINAL_ENV) {
		const value = process.env[name];
		if (value) env[name] = value;
	}
	return env;
}
