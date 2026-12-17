import { describe, expect, it } from "vitest";
import { buildCodexApiClientConfig } from "./CodexApiClientConfigLogic";

describe("Codex API client configuration snippet", () => {
	it("enables API-key model discovery for the gateway catalog", () => {
		const snippet = buildCodexApiClientConfig("https://gateway.example/codex-api/v1", "https://gateway.example/codex-api/v1/models");

		expect(snippet).toContain("[features]\napi_key_model_discovery = true\n");
		expect(snippet).toContain('base_url = "https://gateway.example/codex-api/v1"');
		expect(snippet).toContain('model_catalog_url = "https://gateway.example/codex-api/v1/models"');
	});
});
