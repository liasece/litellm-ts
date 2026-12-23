# 服务商台账

> 这是 `$evaluate-model-vendors` 的待刷新名单，不是当前报价。启动时逐项打开官方入口复核，再把本轮日期、变化和结论写回这里。上次整体复核：**2026-12-17**（12-15 调价之后）；更早的名单来自 2026-10-29 至 2026-12-17 的调研。

## 已纳入

| slug | 服务商 | 形态 | 官方入口 | 上次核验 | 上轮已知（只用于发现变化） |
|---|---|---|---|---|---|
| command-code | Command Code | 订阅额度 + API | [GOAT](https://commandcode.ai/docs/plans/goat) · [额度](https://commandcode.ai/docs/resources/pricing-limits) · [MOAT](https://commandcode.ai/docs/moat) | 2026-12-17 | GOAT $10/月、$100 Flash 月额度、5h $20 / 7d $50；有未公开手续费；GOAT 与 MOAT 同运营者但不同产品；一般条款需核对多账号与网关 |
| opencode-go | OpenCode Go | 订阅额度 | [Go 规则](https://opencode.ai/v2/docs/console/go/) | 2026-12-17 | $10/月、$100 Flash 月额度；高峰双倍扣额；5h/7d 限额；与 GOAT 同价、同杠杆，窗口规则另见官方页 |
| openkodo | OpenKodo | 订阅额度 | [pricing](https://openkodo.ai/pricing) · [公告](https://openkodo.ai/announcements) · [Terms](https://openkodo.ai/legal/terms) · [AUP](https://openkodo.ai/legal/aup) | 2026-12-17 | 上线 22 天；Go $9.9 → $120，5h $18 / 7d $36；12-15 月额 +20% 但窗口 −28%；Max/Ultra 停新签；AUP 禁多账号、团队共享与网关 |
| qoder-intl | Qoder 国际版 | IDE/Agent Credits | [pricing](https://qoder.com/pricing) · [Credits](https://docs.qoder.com/Credits) · [Model Selector](https://docs.qoder.com/qoder/model-selector) | 2026-12-17 | Lite $10/1,000、Pro $20/2,000、Pro+ $60/6,000、Ultra $200/20,000；DS V4.1 Flash 参考 0.1×；每月签到最多 3,000 Credits（限时）；不是通用 API |
| qoder-cn | Qoder 国内版 | IDE/Agent Credits | [官网](https://qoder.cn) · [计费](https://docs.qoder.cn/product-overview/billing-description) | 2026-12-17 | Pro ¥59/2,000、Pro+ ¥169/6,000、Ultra ¥559/20,000；Pro 首月 ¥29.9（限量）；与海外版价差大 |
| zhipu-coding-plan | 智谱 GLM Coding Plan | 订阅额度 | [套餐概览](https://docs.bigmodel.cn/cn/coding-plan/overview) · [入口](https://bigmodel.cn/glm-coding) | 2026-11-23 | 此前与 CommandCode 对比过；查当前是否覆盖 DS V4.1 Flash 与最新窗口/模型上限 |
| opendesign-go | OpenDesign Go | 订阅额度 | [Model credits](https://open-design.ai/model-credits/) | 2026-11-10 | 曾记录 Go $10 / $220 用量，Flash 0.5×，5h $18 / 7d $55；页面口径有冲突，需在控制台核实 |
| ollama | Ollama Cloud | 订阅额度 | [pricing](https://ollama.com/pricing) | 2026-11-10 | Pro $20/$60、Max $100/$300；按模型价扣美元额度；官方写一人一号；并发 3 / 10 |
| tencent-tokenhub | 腾讯 TokenHub | 积分 | [文档](https://cloud.tencent.com/document/product/1823/133811) | 2026-11-10 | 四档 780–11,980 积分，20 积分 = ¥1；未列峰谷；复核积分/token 系数和合同限用范围 |
| volcengine-ark | 火山方舟 Agent / Coding Plan | 额度 | [Agent Plan 规则](https://console.volcengine.com/ark/region:cn-beijing/docs/agent-plan-personal-afp-credits-billing-rules) · [Coding Plan](https://docs.volcengine.com/docs/ark/coding-plan-personal-universal-promotion?lang=zh) | 2026-11-10 | 有绝对额度与折扣期；费用按 AFP 系数而非纯 token；需复核优惠截止和缓存是否减额 |

## 上轮见过、未达到纳入门槛

- **NanoGPT**：$12/月订阅存在，但普通 Flash 与 1017 的模型页当时标注 Unavailable，不能当确定可用的订阅。
- **七牛**：Conatus 是免费活动，不保证指定 Flash；融合资源包有模型系数，不能直接当 token 包。
- **阿里云**：旧 Coding Plan 与支持 DeepSeek 的 Token Plan 是不同产品，节省计划折扣不能直接套给 DeepSeek。
- **Chutes / OpenCode Black**：旧 Chutes 订阅价不能继续用，Black 入口已转向 Go，不重复算成另一个套餐。
- **Command Code Team**：有购买入口，但 Flash 专项额度未核实，不按标准档额度推单价。
- **腾讯 TokenHub / 火山 / Ollama 之外的同类家族套餐**：只见过同一品牌的其它入口时，先查是不是同运营者与同一额度池，不能当新供应商。

## 台账维护

- 新服务商达到门槛后新增：slug、服务商名、形态、官网定价 / 条款 / 状态页、first_seen、last_verified。
- 复核后更新 last_verified 与上轮已知列；价格变化写进本轮报告，不要把旧数字改动当新发现。
- 改名、合并或停售保留说明；不要删旧 slug。
- 观察名单中的候选可以继续放「上轮见过、未达到纳入门槛」，写清还缺哪一条证据。
