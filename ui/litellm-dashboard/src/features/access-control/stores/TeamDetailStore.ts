import { t } from "@/features/platform/i18n/Locale";
import { reactive } from "vue";
import { teamDetailData } from "../data/AccessDetails";
import type { AccessMember, AccessRecord } from "../support/AccessModels";
import { buildTeamUpdatePayload } from "../logic/ResourceDraftLogic";
export function createTeamDetailStore(id: string, onChanged: () => void | Promise<void>) {
	const resource = teamDetailData(id),
		data = resource.data,
		state = reactive({
			...resource.status,
			memberOpen: false,
			deletingMember: null as AccessMember | null,
			editing: false,
		});
	async function save(draft: AccessRecord) {
		try {
			const payload = buildTeamUpdatePayload(id, draft);
			if (await resource.save(payload)) {
				state.editing = false;
				await onChanged();
			}
		} catch (reason) {
			state.error = reason instanceof Error ? reason.message : t("Failed to update team");
		}
	}
	async function member(value: AccessMember) {
		if (await resource.addMember(value)) {
			state.memberOpen = false;
			await onChanged();
		}
	}
	async function deleteMember() {
		const member = state.deletingMember;
		if (member && (await resource.removeMember(member))) {
			if (state.deletingMember === member) state.deletingMember = null;
			await onChanged();
		}
	}
	return { data, state, refresh: resource.refresh, save, member, deleteMember, dispose: resource.dispose };
}
