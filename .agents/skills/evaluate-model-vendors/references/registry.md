# 服务商台账

> 这是 `$evaluate-model-vendors` 的待刷新名单，不是当前报价。启动时逐项打开官方入口复核，再把本轮日期、变化和结论写回这里。上次整体复核：**2026-12-23**；更早的名单来自 2026-10-29 至 2026-12-17 的调研。

## 已纳入

| slug | 服务商 | 形态 | 官方入口 | 上次核验 | 上轮已知（只用于发现变化） |
|---|---|---|---|---|---|
| command-code | Command Code | 订阅额度 + API | [GOAT](https://commandcode.ai/docs/plans/goat) · [额度](https://commandcode.ai/docs/resources/pricing-limits) · [模型](https://commandcode.ai/models) · [Terms](https://commandcode.ai/terms) · [隐私](https://commandcode.ai/privacy) · [ZDR](https://commandcode.ai/docs/resources/zdr) | 2026-12-23 | GOAT $10/月、$100 用量；5h $20 / 每周 $50，均从首次使用滚算；表里只剩 DS V4.1 Flash 1214；峰谷 01–04、06–10 UTC 工作日翻倍；Langbase, Inc.，一人一号、个人不可转让，团队用 Team Pro；默认保留请求内容最多 30 天，ZDR 可 opt-in 但适用模型未逐项核实；未找到明确支付手续费 |
| opencode-go | OpenCode Go | 订阅额度 | [Go 规则](https://opencode.ai/v2/docs/console/go/) · [协议](https://opencode.ai/legal/terms-of-service) | 2026-12-23 | Go $10/月、DS 1214 月额度 $100；5h $20（从首次使用滚算）、7d $50（周一 00:00 UTC 重置），均占月额度的 20% / 50%；峰谷价差按官方模型价表；Go Plus $40 → $200，Go Teams $20/席 → $105；个人只覆盖本人与 workspace API keys，团队要 Teams；DeepSeek ZDR 声明续到 2026-12-31；ANOMALY INNOVATIONS, INC. |
| openkodo | OpenKodo | 订阅额度 | [pricing](https://openkodo.ai/pricing) · [Terms](https://openkodo.ai/legal/terms) · [AUP](https://openkodo.ai/legal/aup) · [状态](https://openkodo.ai/status) | 2026-12-23 | Lite $4.99 → $60、Go $9.9 → $120、Pro $19.9 → $250；5h / 7d 为账期起算的 15% / 30%，各模型上限共用但不相加；Go 的 DS 1214 上限 $120；12-22 新增 Team $29.9/席/月（2 席起、每席 $250 额度，2–5 席的 5h/7d 比例随席位增加，6 席起封顶 25% / 50%）；Terms / AUP 同日更新，个人计划明文不得公司/团队共享，团队须买 Team；Max / Ultra 仍停新签；状态页正常 |
| qoder-intl | Qoder 国际版 | IDE/Agent Credits | [pricing](https://qoder.com/pricing) · [Model Selector](https://docs.qoder.com/qoder/model-selector) · [Credits](https://docs.qoder.com/Credits) · [DS 1214 公告](https://forum.qoder.com/t/deepseek-v4-1-flash-1214-is-live-on-qoder-day-0/14712) | 2026-12-23 | Lite $10/1,000、Pro $20/2,000、Pro+ $60/6,000、Ultra $200/20,000 Credits；DS 1214 仍是 0.1×（12-15 官方论坛公告），没有官方 Credits/token 单价；只有 IDE/CLI 产品、不能接通用 API；Lite 首月 $4.9、Pro 首月 $9.9；限时 100 Credits/日签到最高 3,000/月，未计入主表 |
| qoder-cn | Qoder 国内版 | IDE/Agent Credits | [官网](https://qoder.cn) · [定价](https://qoder.cn/pricing) · [计费说明](https://docs.qoder.cn/product-overview/billing-description) | 2026-12-23 | 专业版 ¥59/2,000、高级版 ¥169/6,000、旗舰版 ¥559/20,000 Credits；专业版首月 ¥29.9（限量）；高级版/旗舰版续费赠 Qwen Credits，签到最多 3,000/月；团队版 ¥99/席/3,000 Credits；只有 IDE/CLI 产品、不能接通用 API；个人订阅未公布 5h / 7d 额度窗口；1214 的 0.1× 与 11-29–30 DS Flash 1017 实测费率是不同证据 |
| zhipu-coding-plan | 智谱 GLM Coding Plan | 订阅额度 | [套餐概览](https://docs.bigmodel.cn/cn/coding-plan/overview) · [入口](https://bigmodel.cn/glm-coding) | 2026-12-23 | 本轮首录价格：Lite ¥118/月（季付 8 折≈¥94.4/月）、Pro ¥538、Max ¥1,078，年付 7 折；5h / 每周积分 2,000/10,000、12,000/60,000、28,000/140,000；5h 积分在请求消耗 5 小时后动态刷新，周积分按下单日 7 天周期；仅 GLM-5.4、GLM-5.3、GLM-5.3-Flash，不含 DS V4.1 Flash，且只限支持的工具内用 |
| opendesign-go | OpenDesign（Go/Plus/Pro/Max） | 订阅额度 | [Model credits](https://open-design.ai/model-credits/) · [pricing](https://open-design.ai/pricing/) · [Terms](https://open-design.ai/terms/) | 2026-12-23 | 常规价 Go $10、Plus $20、Pro $100、Max $200；Go 总池 $220、DS 1214 单模型月上限 $140、乘数 0.42×，5h $18 / 7d $55；Plus $310 总池、1214 $190、7d $74，无 5h；Pro $780 总池、1214 $425、7d $107；Max $1,410 总池、1214 $710、7d $178。Year-End Sale（11-21 18:00 至 12-28 21:00 CST）给新购/升级/续订的 Pro 及以上 7–30 天指定模型不限量，Go/Plus 没有；页面还残留 10 月旧促销 0.21× 浮层，已过期，不能叠加 |
| ollama | Ollama Cloud | 订阅额度 | [pricing](https://ollama.com/pricing) · [Terms](https://ollama.com/terms) | 2026-12-23 | 常规价 Pro $20（年付 $200）→ $60 月额度、Max $100 → $300；本轮另有 Team $500/月 → $1,000 共享；月额度从订阅日起每月同日重置；新 Pro/Max 不再有旧计划的 session / weekly 限额，无公开 5h / 7d；DS 1214 高峰 12–18 UTC 工作日，闲时半价；一人一号，团队用独立 Team 账号 |
| tencent-tokenhub | 腾讯 TokenHub | 积分 | [套餐概览](https://cloud.tencent.com/document/product/1823/130060) · [积分规则](https://cloud.tencent.com/document/product/1823/133811) · [限时优惠](https://cloud.tencent.com/document/product/1823/140042) | 2026-12-23 | Lite ¥39/780 积分、Standard ¥99/1,980、Pro ¥299/5,980、Max ¥599/11,980；20 积分 = ¥1；按订阅月计、未见公开 5h / 7d 窗口；DS 1214 按 10-30 起的峰谷规则，工作日 9–12 与 14–18（北京时间）高峰，其余空闲但页面称空闲折扣“限时”；12-15–12-31 12:00 对 DS 1214 的通用 Token Plan 限时 3 折；严禁账号共享、禁止自动脚本/后端 API，仅限交互式 AI 工具 |
| volcengine-ark | 火山方舟 Agent / Coding Plan | 额度 | [Agent Plan 概览](https://docs.volcengine.com/docs/ark/agent-plan-personal-plan-overview?lang=zh) · [AFP 规则](https://docs.volcengine.com/docs/ark/agent-plan-personal-afp-credits-billing-rules?lang=zh) · [Coding 概览](https://docs.volcengine.com/docs/ark/coding-plan-personal-plan-overview?lang=zh) · [折扣活动](https://docs.volcengine.com/docs/ark/agent-plan-personal-model-discount?lang=zh) | 2026-12-23 | Agent Plan 常规价 Small ¥40/20,000 AFP、Medium ¥200/100,000、Large ¥500/250,000、Max ¥1,000/500,000；周 7,000/35,000/87,500/175,000，5h 2,000/10,000/25,000/50,000（首次请求起算，每周一 00:00、每订阅月 1 日重置）；DS 1214 的输入/输出系数常驻 2.5，12-15 至 2027-01-31 活动 0.75；Small/Medium 新客首 2 个月限时 ¥9.9/¥49.9；Coding Plan Lite ¥40、Pro ¥200（5 倍用量）另售，只给“约请求次数”不含可换算的固定 token 额度；两者均禁止在自己工具以外做 API 调用 |
| minimax-m-plan | MiniMax M Plan | 订阅额度 | [M Plan](https://www.minimax.io/m-plan) · [Usage](https://platform.minimax.io/docs/m-plan/usage-rules) · [FAQ](https://platform.minimax.io/docs/m-plan/faq) · [付费协议](https://platform.minimax.cn/protocol/paid-agreement) | 2026-12-23（本轮首见） | Go $22、Explore $55、Build $132、Scale $200；用量相对 Go 为 1×/3×/7.5×/11.5×；四档都有 DS V4.1 Flash；Go/Explore/Build 上 DS 1214 只计每周额度、不占 5h，Scale 全部只有周限额；官方未给绝对额度，不能换算 token 单价；年付送 2 个月；个人协议禁止账号转让/共享 |
| alibaba-token-plan | 阿里云百炼 Token Plan | 订阅额度/积分 | [个人版](https://www.alibabacloud.com/help/zh/model-studio/token-plan-personal-overview) · [用量规则](https://help.aliyun.com/zh/model-studio/token-plan-usage-quota) · [使用规范](https://help.aliyun.com/zh/model-studio/token-plan-permissions-and-usage) · [产品动态](https://www.alibabacloud.com/help/zh/model-studio/token-plan-product-updates) | 2026-12-23（本轮首见） | 新加坡/全球个人版 Lite $6/20,000、Essential $10/45,000、Standard $18/80,000、Pro $43/200,000 Credits；国内版 ¥39/79/139/312 同额，Lite/Essential 新客首月半价到 2027-01-01；12-15 上线 DS 1214，官方列空闲 5 折；无 5h / 7d 窗口、订阅月重置；仅限交互式编程/智能体工具、不可自动脚本或后端；官方没有写 Credits 面值，1 Credit = ¥0.01 只来自第三方实测；团队版 ¥180/250,000 Credits 等席位价另见官网 |

## 上轮见过、未达到纳入门槛

- **NanoGPT**：$12/月订阅存在，但普通 Flash 与 1017 的模型页当时标注 Unavailable，不能当确定可用的订阅。
- **七牛**：Conatus 是免费活动，不保证指定 Flash；融合资源包有模型系数，不能直接当 token 包。
- **阿里云**：上轮是「旧 Coding Plan 与支持 DeepSeek 的 Token Plan 是不同产品」的提醒；12-23 已把现在支持 DS 1214、公开可换算的 **阿里云百炼 Token Plan** 以 `alibaba-token-plan` 转入已纳入。
- **Chutes / OpenCode Black**：旧 Chutes 订阅价不能继续用，Black 入口已转向 Go，不重复算成另一个套餐。
- **Command Code Team**：有购买入口，但 Flash 专项额度未核实，不按标准档额度推单价；本轮 GOAT 的 `one account per person` 与 Team Pro 入口已确认，仍未补到 Team Pro 的逐模型额度。
- **腾讯 TokenHub / 火山 / Ollama 之外的同类家族套餐**：只见过同一品牌的其它入口时，先查是不是同运营者与同一额度池，不能当新供应商。
- **TaoToken（taotoken.net，本轮新见）**：北京灵明智码科技有限公司，ICP 备案可见，RDAP 域名注册 2026-03-17；卖 GLM-5.3 Flash + DeepSeek-Flash（1214）双 Flash Coding Plan，月付 ¥39/¥129/¥338，季付折合 ¥39/¥99/¥299。官网只给每次 5h / 每周的“约调用次数”，月限额写“以平台规则为准”，**不能换算成 token 单价**，不进主表。另有 LINUX DO（2026-06/07）速度、客服反馈，以及黑猫投诉（2026-08-25）稳定性/无 SLA 的投诉；主体独立信息可追，但履约证据不足。先观察。

## 台账维护

- 新服务商达到门槛后新增：slug、服务商名、形态、官网定价 / 条款 / 状态页、first_seen、last_verified。
- 复核后更新 last_verified 与上轮已知列；价格变化写进本轮报告，不要把旧数字改动当新发现。
- 改名、合并或停售保留说明；不要删旧 slug。
- 观察名单中的候选可以继续放「上轮见过、未达到纳入门槛」，写清还缺哪一条证据。
