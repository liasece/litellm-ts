import { expect, it } from "vitest";
import { routingInputErrors } from "./RouterPayloadLogic";

it("blocks a save that would silently restore the previous JSON or send a non-finite timeout", () => {
	const edits = { timeout: "1e309", retry_policy: "{", allowed_fails: "0", ttl: "wrong" };
	expect(routingInputErrors(edits, "simple-shuffle")).toEqual({ timeout: "number", retry_policy: "json" });
	expect(routingInputErrors(edits, "latency-based-routing")).toMatchObject({ ttl: "number" });
	expect(routingInputErrors({ timeout: "120", retry_policy: "{}", ttl: "5" }, "latency-based-routing")).toEqual({});
});
