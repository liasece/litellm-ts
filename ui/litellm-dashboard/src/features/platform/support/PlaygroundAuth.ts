export type PlaygroundAuth = { readonly kind: "session" } | { readonly kind: "virtual-key"; readonly apiKey: string };
export type PlaygroundProtocol = "openai" | "anthropic";
