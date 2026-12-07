/**
 * Anthropic 协议字面量
 *
 * 请求组装、工具映射与 SSE 解析共用同一批协议取值（默认 max_tokens、
 * response_format 工具名、各档思考预算）。放在任一业务模块都会让其余模块
 * 反向依赖它，因此单独成文件；这里只放值，不放逻辑。
 */
export const DEFAULT_ANTHROPIC_CHAT_MAX_TOKENS = 4096;
export const RESPONSE_FORMAT_TOOL_NAME = "json_tool_call";
export const DEFAULT_REASONING_EFFORT_LOW_THINKING_BUDGET = 1024;
export const DEFAULT_REASONING_EFFORT_MEDIUM_THINKING_BUDGET = 2048;
export const DEFAULT_REASONING_EFFORT_HIGH_THINKING_BUDGET = 4096;
export const DEFAULT_REASONING_EFFORT_MINIMAL_THINKING_BUDGET = 128;
