import express from "express";
import request from "supertest";
import type { Router as LiteLLMRouter } from "../router/Router";
import { createCodexApiManagementRoutes } from "./CodexApiEndpoint";

function makeConfigDb(initial: Record<string, unknown> = {}) {
	const store = new Map<string, unknown>(Object.entries(initial));
	const rows = (): Array<{ param_name: string; param_value: unknown }> =>
		Array.from(store, ([param_name, param_value]) => ({ param_name, param_value }));
	const selectAll = (): Promise<Array<{ param_name: string; param_value: unknown }>> => Promise.resolve(rows());
	const db = {
		select: () => ({
			from: () => {
				const promise = selectAll();
				return Object.assign(promise, { where: () => promise, limit: () => promise });
			},
		}),
		insert: () => ({
			values: (row: { param_name: string; param_value: unknown }) => ({
				onConflictDoUpdate: () => {
					store.set(row.param_name, row.param_value);
					return Promise.resolve();
				},
			}),
		}),
	};
	return { db: db, store: store };
}

function buildApp(db: unknown): express.Express {
	const router = {
		hasModel: (model: string) => ["deepseek-v4", "solar", "legacy"].includes(model),
	} as unknown as LiteLLMRouter;
	const app = express();
	app.use(express.json());
	const expressRouter = express.Router();
	createCodexApiManagementRoutes(expressRouter, db as never, router);
	app.use(expressRouter);
	return app;
}

describe("Codex API configuration endpoint", () => {
	it("returns all default slugs with their resolved and explicit targets", async () => {
		const { db } = makeConfigDb({
			general_settings: {
				existing: true,
				codex_api: { default_model: "deepseek-v4", aliases: { "gpt-6.3-astra": "solar" } },
			},
		});
		const response = await request(buildApp(db)).get("/codex-api/config").expect(200);
		expect(response.body.config).toEqual({
			default_model: "deepseek-v4",
			aliases: { "gpt-6.3-astra": "solar" },
		});
		expect(response.body.models).toHaveLength(31);
		const explicit = response.body.models.find((model: { slug: string }) => model.slug === "gpt-6.3-astra");
		expect(explicit).toMatchObject({ target: "solar", explicit_target: "solar" });
		const inherited = response.body.models.find((model: { slug: string }) => model.slug === "gpt-6.2-sol");
		expect(inherited).toMatchObject({ target: "deepseek-v4", explicit_target: null });
	});

	it("persists only codex_api while preserving the rest of general_settings", async () => {
		const { db, store } = makeConfigDb({ general_settings: { existing: true } });
		const response = await request(buildApp(db))
			.post("/codex-api/config")
			.send({ default_model: "deepseek-v4", aliases: { "gpt-6.3-astra": "solar" } })
			.expect(200);
		expect(response.body.models.find((model: { slug: string }) => model.slug === "gpt-6.3-astra")?.target).toBe("solar");
		expect(store.get("general_settings")).toEqual({
			existing: true,
			codex_api: { default_model: "deepseek-v4", aliases: { "gpt-6.3-astra": "solar" } },
		});

		await request(buildApp(db)).post("/codex-api/config").send({}).expect(200);
		expect(store.get("general_settings")).toEqual({ existing: true });
	});

	it("rejects nonexistent targets and unknown defaults without mutating config", async () => {
		const { db, store } = makeConfigDb({ general_settings: { existing: true } });
		const app = buildApp(db);
		const missingTarget = await request(app)
			.post("/codex-api/config")
			.send({ aliases: { "gpt-6.3-astra": "missing" } })
			.expect(400);
		expect(missingTarget.body.error.message).toContain("target model does not exist");
		await request(app)
			.post("/codex-api/config")
			.send({ aliases: { "not-a-codex-model": "solar" } })
			.expect(400);
		await request(app).post("/codex-api/config").send({ default_model: "missing" }).expect(400);
		expect(store.get("general_settings")).toEqual({ existing: true });
	});
});
