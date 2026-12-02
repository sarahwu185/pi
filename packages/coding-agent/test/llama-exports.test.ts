import { describe, expect, it } from "vitest";
import * as client from "../src/extensions/llama/client.ts";
import * as provider from "../src/extensions/llama/provider.ts";
import { LlamaClient, normalizeLlamaServerUrl, toPiModel } from "../src/index.ts";

describe("llama.cpp client exports", () => {
	it("are the built-in extension's own", () => {
		expect(LlamaClient).toBe(client.LlamaClient);
		expect(normalizeLlamaServerUrl).toBe(client.normalizeLlamaServerUrl);
		expect(toPiModel).toBe(provider.toPiModel);
	});
});
