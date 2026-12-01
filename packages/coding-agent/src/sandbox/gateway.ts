// One private OpenShell gateway per `pi sandbox` run, as a plain child process: a detached (shareable) gateway has no
// console, so the programs it starts would each open a visible window.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import type { WindowsRuntime } from "./runtime.ts";
import { getOpenShellDir } from "./runtime.ts";

export interface Gateway {
	endpoint: string;
	/** Environment for `openshell` CLI calls against this gateway. */
	cliEnv: NodeJS.ProcessEnv;
	stop(): void;
}

const HEALTH_TIMEOUT_MS = 30_000;

/** Start this run's gateway and wait until it answers. */
export async function startGateway(runtime: WindowsRuntime, onStatus: (message: string) => void): Promise<Gateway> {
	const root = getOpenShellDir();
	const runsDir = join(root, "gateway", "runs");
	removeStaleRunDirs(runsDir);
	const runDir = join(runsDir, String(process.pid));
	mkdirSync(join(runDir, "mxc"), { recursive: true });
	const configPath = join(runDir, "gateway.toml");
	writeFileSync(configPath, renderGatewayConfig(runtime, ensureSigningKeys(join(root, "gateway", "keys")), runDir));
	const port = await pickFreePort();
	const endpoint = `http://127.0.0.1:${port}`;
	const cliEnv = cliEnvFor(endpoint);
	onStatus("Starting the OpenShell gateway");
	const logPath = join(runDir, "gateway.log");
	const log = openSync(logPath, "w");
	let child: ChildProcess;
	try {
		child = spawn(
			runtime.gateway,
			[
				"--bind-address",
				"127.0.0.1",
				"--port",
				String(port),
				"--health-port",
				"0",
				"--metrics-port",
				"0",
				"--disable-tls",
				"--db-url",
				"sqlite::memory:",
				"--log-level",
				"info",
			],
			{
				windowsHide: true,
				stdio: ["ignore", log, log],
				env: { ...cliEnv, OPENSHELL_GATEWAY_CONFIG: configPath, OPENSHELL_COMPUTE_DRIVER: "mxc" },
			},
		);
	} finally {
		closeSync(log);
	}
	let exited = false;
	child.once("exit", () => {
		exited = true;
	});
	const stop = () => {
		if (!exited && child.pid !== undefined) {
			spawnSync("taskkill.exe", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true });
		}
		rmSync(runDir, { recursive: true, force: true });
	};
	const deadline = Date.now() + HEALTH_TIMEOUT_MS;
	while (!exited && Date.now() < deadline) {
		if (await isHealthy(runtime, cliEnv)) return { endpoint, cliEnv, stop };
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
	const output = existsSync(logPath) ? readFileSync(logPath, "utf8").trim().split("\n").slice(-5).join("\n") : "";
	stop();
	throw new Error(`The OpenShell gateway did not start.${output ? `\n${output}` : ""}`);
}

/** Folders of runs whose launcher is gone; Windows ended their gateways with them. */
function removeStaleRunDirs(runsDir: string) {
	if (!existsSync(runsDir)) return;
	for (const name of readdirSync(runsDir)) {
		const pid = Number(name);
		if (!Number.isInteger(pid) || !isAlive(pid)) rmSync(join(runsDir, name), { recursive: true, force: true });
	}
}

interface SigningKeys {
	signingKey: string;
	publicKey: string;
	kidPath: string;
	kid: string;
}

/** The keys gateways sign sandbox launches with, generated once. */
function ensureSigningKeys(keysDir: string): SigningKeys {
	const keys = {
		signingKey: join(keysDir, "signing.pem"),
		publicKey: join(keysDir, "public.pem"),
		kidPath: join(keysDir, "kid"),
	};
	if (!existsSync(keys.signingKey)) {
		mkdirSync(keysDir, { recursive: true });
		const pair = generateKeyPairSync("ed25519");
		writeFileSync(keys.signingKey, pair.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
		writeFileSync(keys.publicKey, pair.publicKey.export({ type: "spki", format: "pem" }));
		writeFileSync(keys.kidPath, randomBytes(8).toString("hex"));
	}
	return { ...keys, kid: readFileSync(keys.kidPath, "utf8").trim() };
}

/** Loopback without client authentication for now; mTLS is a later step. */
function renderGatewayConfig(runtime: WindowsRuntime, keys: SigningKeys, runDir: string): string {
	const toml = (value: string) => JSON.stringify(value);
	return [
		"# Written by pi sandbox for one run.",
		"[openshell]",
		"version = 2",
		"",
		"[openshell.gateway]",
		'compute_driver = "mxc"',
		"",
		"[openshell.gateway.auth]",
		"allow_unauthenticated_users = true",
		"",
		"[openshell.gateway.gateway_jwt]",
		`signing_key_path = ${toml(keys.signingKey)}`,
		`public_key_path = ${toml(keys.publicKey)}`,
		`kid_path = ${toml(keys.kidPath)}`,
		`gateway_id = ${toml(`pi-${keys.kid}-${process.pid}`)}`,
		"",
		"[openshell.drivers.mxc]",
		"allow_driver_config = true",
		`wxc_exec_path = ${toml(runtime.wxcExec)}`,
		`state_dir = ${toml(join(runDir, "mxc"))}`,
		'backend = "process_container"',
		"debug = false",
		"",
	].join("\n");
}

/** OpenShell CLI environment: pi's own config homes, this gateway, telemetry off. */
export function cliEnvFor(endpoint: string): NodeJS.ProcessEnv {
	const cliDir = join(getOpenShellDir(), "cli");
	const env: NodeJS.ProcessEnv = {
		...process.env,
		XDG_CONFIG_HOME: join(cliDir, "config"),
		XDG_STATE_HOME: join(cliDir, "state"),
		OPENSHELL_GATEWAY_ENDPOINT: endpoint,
		OPENSHELL_TELEMETRY_ENABLED: "false",
	};
	delete env.OPENSHELL_GATEWAY;
	delete env.OPENSHELL_GATEWAY_INSECURE;
	return env;
}

async function isHealthy(runtime: WindowsRuntime, cliEnv: NodeJS.ProcessEnv): Promise<boolean> {
	const code = await new Promise<number | null>((resolve) => {
		const child = spawn(runtime.openshell, ["sandbox", "list"], { env: cliEnv, stdio: "ignore", windowsHide: true });
		child.on("error", () => resolve(null));
		child.on("exit", resolve);
	});
	return code === 0;
}

function pickFreePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			server.close(() =>
				address && typeof address === "object" ? resolve(address.port) : reject(new Error("no port")),
			);
		});
	});
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}
