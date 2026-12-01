import { describe, expect, it } from "vitest";
import { renderProfile } from "../src/sandbox/credentials.ts";

describe("sandbox provider profiles", () => {
	it("sends an Anthropic key as x-api-key, only to the provider's hosts, only from the sandboxed Node", () => {
		const profile = renderProfile(
			"pi-anthropic",
			"ANTHROPIC_API_KEY",
			{ kind: "header", header: "x-api-key" },
			[{ host: "api.anthropic.com", port: 443 }],
			"C:\\Program Files\\nodejs\\node.exe",
		);
		expect(profile).toContain("id: pi-anthropic");
		expect(profile).toContain("env_vars: [ANTHROPIC_API_KEY]");
		expect(profile).toContain("auth_style: header\n    header_name: x-api-key");
		expect(profile).toContain('- host: "api.anthropic.com"\n    port: 443');
		expect(profile).toContain('binaries: ["C:\\\\Program Files\\\\nodejs\\\\node.exe"]');
	});

	it("sends OpenAI-compatible keys as a bearer token and lists every endpoint", () => {
		const profile = renderProfile(
			"pi-openai",
			"OPENAI_API_KEY",
			{ kind: "bearer" },
			[
				{ host: "api.openai.com", port: 443 },
				{ host: "proxy.internal", port: 8443 },
			],
			"node",
		);
		expect(profile).toContain("auth_style: bearer\n    header_name: authorization");
		expect(profile.match(/- host:/g)).toHaveLength(2);
		expect(profile).toContain("port: 8443");
	});
});
