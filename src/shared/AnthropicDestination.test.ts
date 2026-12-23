import { isOfficialAnthropicUrl } from "./AnthropicDestination";

describe("Anthropic 官方出站目的地", () => {
	it("只认 HTTPS 的 api.anthropic.com", () => {
		expect(isOfficialAnthropicUrl("https://api.anthropic.com/v1/messages")).toBe(true);
		expect(isOfficialAnthropicUrl("https://api.anthropic.com:443/v1/messages?beta=true")).toBe(true);
		expect(isOfficialAnthropicUrl("http://api.anthropic.com/v1/messages")).toBe(false);
		expect(isOfficialAnthropicUrl("https://api.anthropic.com:8443/v1/messages")).toBe(false);
		expect(isOfficialAnthropicUrl("https://relay.api.anthropic.com/v1/messages")).toBe(false);
		expect(isOfficialAnthropicUrl("https://api.anthropic.com.evil.example/v1/messages")).toBe(false);
		expect(isOfficialAnthropicUrl("https://api.anthropic.com@evil.example/v1/messages")).toBe(false);
	});

	it("其它协议与不可解析地址都按非官方处理", () => {
		expect(isOfficialAnthropicUrl("litellm-subscription://claude/messages")).toBe(false);
		expect(isOfficialAnthropicUrl("https://gateway.example/anthropic/v1/messages")).toBe(false);
		expect(isOfficialAnthropicUrl("not a url")).toBe(false);
	});
});
