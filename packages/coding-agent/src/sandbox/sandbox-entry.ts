// Inside the MXC sandbox: `pi sandbox enter <config>` sets up the environment and terminal, then pi runs normally.
import { readFileSync } from "node:fs";
import chalk from "chalk";
import type { SandboxConfig } from "./sandbox-setup.ts";
import { attachSandboxTerminal } from "./sandbox-terminal.ts";

/** Local model servers are reached directly, not through the OpenShell proxy. */
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "::1"];

/** Apply the sandbox config and connect the terminal; returns the pi arguments. */
export async function enterSandbox(configPath: string): Promise<string[]> {
	const config = JSON.parse(readFileSync(configPath, "utf8")) as SandboxConfig;
	Object.assign(process.env, config.env);
	process.env.PATH = [...config.pathPrepend, process.env.PATH ?? ""].join(";");
	process.chdir(config.cwd);
	for (const name of ["NO_PROXY", "no_proxy"]) {
		const current = (process.env[name] ?? "").split(",").filter(Boolean);
		process.env[name] = [...new Set([...current, ...LOOPBACK_HOSTS])].join(",");
	}
	await attachSandboxTerminal(config.terminal);
	// chalk detected colours from the sandbox's (missing) console at load.
	chalk.level =
		config.terminal.colorDepth >= 24
			? 3
			: config.terminal.colorDepth >= 8
				? 2
				: config.terminal.colorDepth >= 4
					? 1
					: 0;
	return config.args;
}
