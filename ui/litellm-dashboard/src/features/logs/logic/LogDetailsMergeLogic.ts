import { record } from "./LogsPresentationLogic";
import type { LogEntry } from "../support/LogsModels";
import { assertLogDetailEntry, parseLogUpstreamAccount } from "../data/LogDetailsPayloadData";
import { isActiveLogStatus } from "./LogsIdentityLogic";
export type LogDetailsPayload = Record<string, unknown> | null;
export const LOG_DETAILS_POLL_INTERVAL_MS = 2000;
export function isLogEntryInProgress(row: LogEntry | null | undefined): boolean {
	return isActiveLogStatus(row?.status) || isActiveLogStatus(row?.metadata?.status);
}
export function shouldPollLogDetails(payload: LogDetailsPayload | undefined, streaming: boolean, listRowInProgress: boolean): boolean {
	if (streaming) return false;
	if (isActiveLogStatus(payload?.status)) return true;
	return listRowInProgress && payload == null;
}
export function isDetailInProgress(row: LogEntry | null, payload: LogDetailsPayload | undefined): boolean {
	const detailInProgress = isActiveLogStatus(payload?.status);
	const detailSettled = payload != null && !detailInProgress;
	return !detailSettled && (isLogEntryInProgress(row) || detailInProgress);
}
export function mergeLogDetails(row: LogEntry | null, payload: LogDetailsPayload | undefined): LogEntry | null {
	if (!row) return null;
	const active = isDetailInProgress(row, payload);
	const extras = active && payload ? payload : {};
	// 账号归因在结算后才由详情接口返回，属于已结算负载；它不像正文那样只用于在途合并，
	// 因此单独带上，避免已结算详情打开后账号行被丢掉。
	const upstreamAccount = parseLogUpstreamAccount(payload?.upstream_account);
	// 完成态详情只补充回退计时。保留列表里的路由轨迹、费用和状态。
	const timing = record(payload?.metadata).fallback_timing;
	const result = {
		...row,
		...extras,
		...(!active && timing !== undefined ? { metadata: { ...row.metadata, fallback_timing: timing } } : {}),
		request_id: row.request_id,
		...(upstreamAccount === undefined ? {} : { upstream_account: upstreamAccount }),
		messages: payload?.messages || row.messages,
		response: payload?.response || row.response,
		proxy_server_request: payload?.proxy_server_request || row.proxy_server_request,
	};
	assertLogDetailEntry(result);
	return result;
}
