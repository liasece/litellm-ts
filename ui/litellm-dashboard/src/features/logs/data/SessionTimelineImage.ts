import { getApiBaseUrl } from "../../platform/support/ApiEnvironmentSupport";
/**
 * 时间线大图不再 inline，服务端只下发 `data.imageRef`。浏览器无法给 `<img>` 附加
 * Bearer 头，所以引用走短时签名 URL；这里只负责按当前 API base 拼出地址。
 * @param token - 服务端签发的图片引用
 */
export function sessionTimelineImageUrl(token: string): string {
	return `${getApiBaseUrl()}/spend/logs/session/image/${encodeURIComponent(token)}`;
}
