-- Mirror spendLogStatusSql for the two outcomes affected by historical disconnects.
-- Compute the JSON classification once per relevant write. The trailing keys also
-- serve ordered pagination without inspecting every historical failure on each poll.
CREATE INDEX idx_spend_logs_effective_error_time ON "LiteLLM_SpendLogs" (
 (CASE WHEN status='failure'
    AND metadata->>'termination_reason' IS NULL
    AND metadata->'error_information'->>'error_type'='AbortError'
    AND (metadata->'error_information'->>'error_message'='client aborted'
      OR metadata->'error_information'->>'error_message' LIKE '%客户端在响应完成前断开连接%')
  THEN 'aborted' ELSE status END),
 "startTime", request_id
) WHERE status IN ('failure','aborted');
