import { once } from "node:events";
import { createServer, type RequestListener, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { AuthContext } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLlamaProvider, DEFAULT_LLAMA_SERVER_URL } from "../src/extensions/llama/provider.ts";

const servers: Server[] = [];

async function listen(handler: RequestListener): Promise<{ url: string }> {
	const server = createServer(handler);
	servers.push(server);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

function json(response: ServerResponse, value: unknown): void {
	response.writeHead(200, { "Content-Type": "application/json" });
	response.end(JSON.stringify(value));
}

/** Points the default router address at a test server, or at nothing. */
function routeDefaultRouter(target: string | undefined): void {
	const realFetch = globalThis.fetch;
	vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		if (!url.startsWith(DEFAULT_LLAMA_SERVER_URL)) return realFetch(input, init);
		if (!target) return Promise.reject(new TypeError("fetch failed"));
		return realFetch(url.replace(DEFAULT_LLAMA_SERVER_URL, target), init);
	});
}

afterEach(async () => {
	vi.unstubAllGlobals();
	await Promise.all(
		servers.splice(0).map(
			(server) =>
				new Promise<void>((resolve) => {
					server.close(() => resolve());
					server.closeAllConnections();
				}),
		),
	);
});

describe("router at the default address", () => {
	const emptyContext: AuthContext = {
		env: async () => undefined,
		fileExists: async () => false,
	};
	const signal = new AbortController().signal;

	async function routerAnswering(): Promise<void> {
		const { url } = await listen((request, response) => {
			if (request.url === "/models") {
				json(response, { data: [{ id: "qwen", status: { value: "loaded" }, meta: { n_ctx: 32768 } }] });
				return;
			}
			json(response, {});
		});
		routeDefaultRouter(url);
	}

	it("is configured without a login while a router answers there", async () => {
		await routerAnswering();
		const auth = createLlamaProvider().provider.auth.apiKey!;
		expect(await auth.check?.({ ctx: emptyContext, signal })).toEqual({ type: "api_key", source: "local router" });
		expect(await auth.resolve({ ctx: emptyContext, signal })).toEqual({
			auth: { apiKey: "local", baseUrl: `${DEFAULT_LLAMA_SERVER_URL}/v1` },
			env: { LLAMA_BASE_URL: DEFAULT_LLAMA_SERVER_URL },
			source: "local router",
		});
	});

	it("is not configured when something else answers there", async () => {
		const { url } = await listen((_request, response) => json(response, { data: [{ name: "not a router" }] }));
		routeDefaultRouter(url);
		const auth = createLlamaProvider().provider.auth.apiKey!;
		expect(await auth.check?.({ ctx: emptyContext, signal })).toBeUndefined();
	});

	it("lets a stored credential or LLAMA_BASE_URL win over it", async () => {
		await routerAnswering();
		const auth = createLlamaProvider().provider.auth.apiKey!;
		const credential = { type: "api_key" as const, key: "k", env: { LLAMA_BASE_URL: "http://10.0.0.5:9931" } };
		expect(await auth.resolve({ ctx: emptyContext, credential, signal })).toMatchObject({
			auth: { apiKey: "k", baseUrl: "http://10.0.0.5:9931/v1" },
			source: "stored credential",
		});
		const withEnvironment: AuthContext = {
			...emptyContext,
			env: async (name) => (name === "LLAMA_BASE_URL" ? "http://10.0.0.6:9931" : undefined),
		};
		expect(await auth.check?.({ ctx: withEnvironment, signal })).toEqual({
			type: "api_key",
			source: "LLAMA_BASE_URL",
		});
	});

	// A local address where nothing listens.
	async function deadAddress(): Promise<string> {
		const server = createServer();
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const port = (server.address() as AddressInfo).port;
		await new Promise<void>((resolve) => server.close(() => resolve()));
		return `http://127.0.0.1:${port}`;
	}

	it("replaces a stored login whose router on this machine has stopped", async () => {
		await routerAnswering();
		const dead = await deadAddress();
		const credential = { type: "api_key" as const, key: "old-key", env: { LLAMA_BASE_URL: dead } };
		const auth = createLlamaProvider().provider.auth.apiKey!;
		expect(await auth.check?.({ ctx: emptyContext, credential, signal })).toEqual({
			type: "api_key",
			source: "local router",
		});
		// The old router's key is not sent to the default router.
		expect(await auth.resolve({ ctx: emptyContext, credential, signal })).toEqual({
			auth: { apiKey: "local", baseUrl: `${DEFAULT_LLAMA_SERVER_URL}/v1` },
			env: { LLAMA_BASE_URL: DEFAULT_LLAMA_SERVER_URL },
			source: "local router",
		});
	});

	it("keeps a stored login whose router on this machine answers", async () => {
		await routerAnswering();
		const { url } = await listen((_request, response) => json(response, { data: [] }));
		const credential = { type: "api_key" as const, key: "k", env: { LLAMA_BASE_URL: url } };
		const auth = createLlamaProvider().provider.auth.apiKey!;
		expect(await auth.resolve({ ctx: emptyContext, credential, signal })).toMatchObject({
			auth: { apiKey: "k", baseUrl: `${url}/v1` },
			source: "stored credential",
		});
	});

	it("keeps a stored login when no router answers at all", async () => {
		routeDefaultRouter(undefined);
		const dead = await deadAddress();
		const credential = { type: "api_key" as const, key: "k", env: { LLAMA_BASE_URL: dead } };
		const auth = createLlamaProvider().provider.auth.apiKey!;
		expect(await auth.check?.({ ctx: emptyContext, credential, signal })).toEqual({
			type: "api_key",
			source: "stored credential",
		});
	});

	// Regression: a stale login's stopped router made the refresh throw ECONNREFUSED.
	it("refreshes from the default router when the stored login's router has stopped", async () => {
		await routerAnswering();
		const dead = await deadAddress();
		const controller = createLlamaProvider();
		await controller.provider.refreshModels?.({
			credential: { type: "api_key", key: "old-key", env: { LLAMA_BASE_URL: dead } },
			stored: undefined,
			publish: async (publication) => {
				publication.update?.();
				return true;
			},
			allowNetwork: true,
			signal,
		});
		expect(controller.provider.getModels().map((model) => model.id)).toEqual(["qwen"]);
	});

	it("lists its models on a refresh without any stored credential", async () => {
		await routerAnswering();
		const controller = createLlamaProvider();
		await controller.provider.refreshModels?.({
			credential: undefined,
			stored: undefined,
			publish: async (publication) => {
				publication.update?.();
				return true;
			},
			allowNetwork: true,
			signal,
		});
		expect(controller.provider.getModels().map((model) => model.id)).toEqual(["qwen"]);
	});

	it("refreshes to an empty list, without an error, when no router answers", async () => {
		routeDefaultRouter(undefined);
		const controller = createLlamaProvider();
		await controller.provider.refreshModels?.({
			credential: undefined,
			stored: undefined,
			publish: async (publication) => {
				publication.update?.();
				return true;
			},
			allowNetwork: true,
			signal,
		});
		expect(controller.provider.getModels()).toEqual([]);
	});
});
