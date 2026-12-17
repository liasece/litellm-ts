export function buildCodexApiClientConfig(baseUrl: string, modelsUrl: string): string {
	return `model = "gpt-6.3-astra"
model_provider = "litellm-codex-api"

[features]
api_key_model_discovery = true

[model_providers.litellm-codex-api]
name = "LiteLLM Codex API"
base_url = "${baseUrl}"
model_catalog_url = "${modelsUrl}"
wire_api = "responses"
env_key = "LITELLM_API_KEY"
`;
}
