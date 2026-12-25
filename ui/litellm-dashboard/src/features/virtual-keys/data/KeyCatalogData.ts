import { sessionSignal } from "../../gateway/data/SessionScope";
import { queryUsers, queryTeams, queryOrganizations, accessData } from "../../access-control/data/AccessData";
import { z } from "zod";
import { queryUiSettings } from "../../application/data/ApplicationData";
import { queryAvailableModels } from "../../models/data/ModelQueries";
import { requestJson } from "../../gateway/data/Requests";
import {
	emptyKeyCatalog,
	recordValue,
	selectedString,
	type KeyCatalog,
	type KeyOrganization,
	type KeyTeam,
} from "../support/VirtualKeyModels";
import type { UiSelectOption } from "../../platform/support/UiTypes";

const recordSchema = z.record(z.string(), z.unknown());
function records(payload: unknown, keys: readonly string[] = []): Record<string, unknown>[] {
	if (Array.isArray(payload)) return payload.map((value) => recordSchema.parse(value));
	const object = recordSchema.parse(payload);
	for (const key of keys) if (Array.isArray(object[key])) return (object[key] as unknown[]).map((value) => recordSchema.parse(value));
	return Object.values(object)
		.filter((value) => value !== null && typeof value === "object" && !Array.isArray(value))
		.map((value) => recordSchema.parse(value));
}
export function teamModels(teamId?: string, signal?: AbortSignal) {
	return queryAvailableModels(teamId, "assignable", signal).then((value) =>
		records(value, ["data"])
			.map((model) => selectedString(model.id))
			.filter(Boolean),
	);
}
export async function loadKeyCatalog(teamId?: string, signal?: AbortSignal): Promise<KeyCatalog> {
	const owner = sessionSignal();
	const [teams, organizations, models, settings, roles] = await Promise.all([
		queryTeams(signal).catch(() => []),
		queryOrganizations({}, signal).catch(() => []),
		teamModels(teamId, signal).catch(() => []),
		queryUiSettings(signal).catch(() => []),
		requestJson("/user/available_roles", { signal }).catch(() => []),
	]);
	if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
	const result = emptyKeyCatalog();
	if (owner.aborted) return result;
	result.teams = records(teams, ["teams", "data"]).filter((team) => typeof team.team_id === "string") as KeyTeam[];
	result.organizations = records(organizations, ["organizations", "data"]).filter(
		(org) => typeof org.organization_id === "string",
	) as KeyOrganization[];
	result.models = models;
	result.uiSettings = recordValue(recordValue(settings).values);
	result.userRoles = recordValue(roles);
	return result;
}
export function searchKeyOwners(email: string, signal?: AbortSignal): Promise<UiSelectOption[]> {
	return queryUsers(new URLSearchParams({ user_email: email, page: "1", page_size: "50" }), signal).then((payload) =>
		records(payload, ["users", "data"]).map((user) => ({
			value: selectedString(user.user_id),
			label: selectedString(user.user_email) + " (" + selectedString(user.user_id) + ")",
		})),
	);
}
export async function createOwner(payload: Record<string, unknown>) {
	const result = recordSchema.parse(await accessData.createUser(payload));
	return selectedString(recordValue(result.data).user_id ?? result.user_id);
}
