import type { Message } from "../../platform/i18n/Locale";

export interface NavigationItem {
	page: string;
	label: Message;
	icon: string;
	roles?: readonly string[];
	badge?: string;
}
export interface NavigationGroup {
	label: Message;
	collapsible?: boolean;
	roles?: readonly string[];
	items: readonly NavigationItem[];
}
export interface NavigationAccess {
	role: string;
	isOrganizationAdmin: boolean;
	enabledInternalPages: readonly string[] | null;
}
