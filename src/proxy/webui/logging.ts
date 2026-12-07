/**
 * WebUI 支撑端点的共享日志器
 *
 * 拆分后 Usage 日报查询层与端点注册都要写日志，而模块名必须保持拆分前的
 * "WebUiSupportEndpoints"，否则按模块名过滤日志的既有排查方式会失效。两处各自
 * 创建一份同名子日志器虽然输出相同，但改名时容易只改一处，因此只在这里建一次。
 */

import { createModuleLogger } from "../../core/utils/logger";

export const logger = createModuleLogger("WebUiSupportEndpoints");
