/**
 * Responses 端点族共用的模块日志器。
 *
 * 拆分后流式映射与记账两个模块都要写 `Proxy:Responses` 前缀的日志，标签只在这里定义一次，
 * 免得改动时只改一处、线上日志出现两种模块名。日志器也不能留在端点文件里由其他模块反向
 * 引用，否则中转模块与端点会形成循环导入。
 */

import { createModuleLogger } from "../../core/utils/logger";

/** 模块子日志器；标签沿用拆分前的 "Proxy:Responses"，日志前缀与拆分前完全一致。 */
export const logger = createModuleLogger("Proxy:Responses");
