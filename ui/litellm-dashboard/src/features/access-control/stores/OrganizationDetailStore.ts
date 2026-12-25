import { t } from "@/features/platform/i18n/Locale";
import { reactive } from "vue";
import { organizationDetailData } from "../data/AccessDetails";
import { buildOrganizationPayload } from "../logic/ResourceDraftLogic";
import type { AccessMember, AccessRecord } from "../support/AccessModels";
export function createOrganizationDetailStore(id: string, onChanged: () => void | Promise<void>) {
	const resource = organizationDetailData(id),
		data = resource.data,
		state = reactive({
			...resource.status,
			editing: false,
			memberOpen: false,
		});
	async function save(draft: AccessRecord) {
		if (!data.value) return;
		try {
			const payload = buildOrganizationPayload(draft, data.value);
			if (await resource.save(payload)) {
				state.editing = false;
				await onChanged();
			}
		} catch (reason) {
			state.error = reason instanceof Error ? reason.message : t("Failed to update organization settings");
		}
	}
	async function member(value: AccessMember) {
		if (await resource.addMember(value)) {
			state.memberOpen = false;
			await onChanged();
		}
	}
	async function deleteMember(member: AccessMember) {
		const userId = member.user_id;
		if (userId && (await resource.removeMember(userId))) await onChanged();
	}
	return { data, state, refresh: resource.refresh, save, member, deleteMember, dispose: resource.dispose };
}
