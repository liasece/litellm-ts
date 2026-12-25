import { getApiBaseUrl } from "../../platform/support/ApiEnvironmentSupport";
export function gatewayLogoUrl() {
	return getApiBaseUrl() + "/get_image";
}
