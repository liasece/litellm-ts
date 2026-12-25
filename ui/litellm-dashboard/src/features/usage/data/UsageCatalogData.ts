import { z } from "zod";
import { requestJson } from "../../gateway/data/Requests";
import { accessData } from "../../access-control/data/AccessData";
export const usageCatalogApi = {
	users: (page: number, search: string, signal?: AbortSignal) =>
		accessData.users({ page, page_size: 50, user_email: search || undefined }, signal),
	currentUser: (signal?: AbortSignal) =>
		requestJson("/v2/user/info", { signal }, (v) => z.object({ max_budget: z.number().nullish() }).passthrough().parse(v)),
};
