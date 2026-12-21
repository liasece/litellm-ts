# 免费模型盘点与变更

本文件只写操作细节：取哪些事实、怎么判读、怎么写生产、怎么回滚。生产主机、容器名和 SSH 入口从
`$deploy-litellm-ts` 的 reference 读取，并用远端 `pwd`、`docker inspect` 现场确认；下文用 `<host>`、
`<container>` 占位。

## 事实源

| 事实 | 入口 |
| --- | --- |
| 部署行（公共名、上游 ID、provider、价格、model_info） | 数据库 `LiteLLM_ProxyModelTable`；管理员接口 `GET /model/info`、`GET /v2/model/info` |
| 模型组别名与 fallback | 数据库 `LiteLLM_Config.router_settings`；`GET /router/settings` |
| 上游目录缓存（模型、价格、上下文、能力） | 数据库 `LiteLLM_UpstreamModelMeta`；`GET /model/upstream_info?model=<公共名>` |
| 引用面与悬空 | `GET /model/references/audit` |
| 最近用量 | `LiteLLM_SpendLogs`（`model_group`、`upstream_model`、`spend`、`startTime`） |

目录缓存是弱缓存：`expires_at` 过期后仍可读旧值，后台才会刷新。判读前先看 `fetched_at`、
`expires_at` 和来源级 `model_id = '*'` 行的 `status` / `error`。缓存过期、拉取失败或来源级报错时，
只能说「上游目录当前不可用」，不能宣布模型过期。

## 建快照

所有读取都只读。把快照放在 `mktemp -d` 下，不要写仓库工作区。

```sh
TMP=$(mktemp -d)/free-models-$(date +%Y%m%dT%H%M%S)
mkdir -p "$TMP"

# 1) 部署行、alias、fallback、上游目录（脚本只读，输出单个 JSON）
ssh <host> 'docker exec -i -w /app <container> node -' \
  < .agents/skills/manage-free-models/scripts/inventory.cjs > "$TMP/inventory.json"

# 2) 管理员视角的模型列表（价格/上下文按上游目录补位后的有效值）
ssh <host> 'docker exec <container> sh -c "curl -sS -H \"Authorization: Bearer \$LITELLM_MASTER_KEY\" http://localhost:4000/model/info"' \
  > "$TMP/model-info.json"

# 3) 引用面审计（只读）
ssh <host> 'docker exec <container> sh -c "curl -sS -H \"Authorization: Bearer \$LITELLM_MASTER_KEY\" http://localhost:4000/model/references/audit"' \
  > "$TMP/references-before.json"

# 4) 近 30 天免费模型用量（只用于判断影响面，不作为删除依据）
ssh <host> 'docker exec -w /app <container> node -e "
const {Client}=require(\"pg\");const c=new Client({connectionString:process.env.DATABASE_URL});
c.connect().then(()=>c.query(\"select model_group, upstream_model, count(*) n, sum(spend) spend, max(\\\"startTime\\\") last_seen from \\\"LiteLLM_SpendLogs\\\" where \\\"startTime\\\" > now() - interval \x2730 days\x27 group by 1,2 order by n desc\")).then(r=>{console.log(JSON.stringify(r.rows));return c.end();}).catch(e=>{console.error(e.message);process.exit(1)});
"' > "$TMP/usage-30d.json"
```

`$TMP/model-info.json`、`$TMP/inventory.json` 可能包含完整部署配置；只在本机临时目录使用，不贴进回复，
不提交到仓库。

## 判读

`inventory.json.candidates` 已按下面的口径预先算出一版：`free_deployments`、`expired_deployments`、
`unpriced_deployments`、`catalog_free_not_deployed`、`free_not_in_free_alias`、`dangling_alias_targets`。
它只做机械匹配，命名、重复来源、账号故障和「已部署但未进 free 是否有意为之」仍要人工复核。

### 现有部署是否免费

按「上游证据」判断，不按公共名猜：

- 来源是 `deveco`、`opencode-go` 等订阅来源时，在 `catalogs.<source>.models` 找到同一个上游 ID，
  `input_cost_per_token == 0 && output_cost_per_token == 0` 才是免费。
- `commandcode` 的 `:free` 条目目录里没有价格；ID 本身是免费标记，可判为免费，但要在报告里写明
  「按 ID 标记」而不是「按目录价格」。
- 本地/自托管部署（`local` → `qwen4-35b-a3b`）按部署配置的 0 价判断；同时确认它不经过按量付费账号。
- `codex-subscription`、`claude`、`kimi-subscription`、`antigravity`、`xai` 的套餐内模型不计入免费。
- 部署行价格为 `null` 或 `0` 但上游目录没有 0 价证据时，标为「待确认」，不进入新增或删除的推荐集合。

本地/自托管模型没有上游目录价，配置里的 0 价只是兜底；必须用真实请求后的 `spend = 0` 证明免费，
不能只看部署配置。

### 过期信号

按强度排序，全部满足才建议删除：

1. 上游目录新鲜（`expires_at` 未过期或刚过期且 `status = ok`），同一来源还有其他条目，但找不到该部署的
   上游 ID；部署的 `updated_at` 早于目录 `fetched_at`。
2. 同名上游 ID 在目录里已变成正价（`input_cost_per_token > 0` 或 `output_cost_per_token > 0`），
   不再是免费模型。
3. alias 目标不存在（既不是部署公共名，也不是另一个 alias 名）——这是引用悬空，必须处理。
4. 来源账号已不可用或冷却不恢复；这先按账号故障处理，不直接删模型。

只用名称相似做模糊匹配会把「同族新版本」误判成「旧模型改名」。找不到精确 ID 时标为「待确认」，
把候选列给用户。

### 新增信号

1. 目录里价格 0 或带 `:free` 标记的条目，在部署行里找不到同一个 `provider + upstream_model`。
2. 同一个上游模型存在多个来源（例如 OpenCode Go 与 CommandCode 都有某免费模型）：可以作为两个部署保留，
   用于分摊限流；是否合并成一个多目标 alias 交给用户决定。
3. 已部署但未进入 `free` 的免费模型：先判断是否有意为之（例如需要单独计量、能力太弱、上下文太小），
   默认只列出，不自动加入。

`free_not_in_free_alias` 只比较 `free` 这一条 alias，不代表模型没有别的入口；例如它可能挂在
`muse-ember-1.1-free` 这类聚合别名下。报告时把其他 alias 的归属一起查清。

### 命名

优先沿用现有同来源的写法：

- `opencode-go` 的免费模型通常直接用上游 ID，例如 `subq-savant-1.4-free`。
- `commandcode` 用 `<来源>/<模型 ID>`，去掉上游目录里的厂牌前缀，保留模型名与 `:free`，例如
  `meta/muse-ember-1.1:free` → `commandcode/muse-ember-1.1:free`；
  `reflection/beam-contributor:free` → `commandcode/beam-contributor:free`。
- `deveco` 用 `<来源>/<上游显示名>`，例如 `deveco/deepseek-v4.1-flash`。
- 同一模型的多个来源可以再建一个聚合 alias（如 `muse-ember-1.1-free`），但不强制。

公共名会出现在客户端、日志与评测清单里，改动成本高；在提问时给出建议并让用户确认。

## 盘点报告

在 `$TMP/inventory.html` 生成单文件 HTML，至少包含：

- 生成时间、数据快照时间、目录 `fetched_at` / `expires_at`；
- 每个来源一节：来源、账号是否可用、目录状态、免费模型表（上游 ID、建议公共名、现有部署、价格依据、
  上下文/最大输出、工具/推理/视觉、alias 归属、建议动作、证据）；
- 汇总表：删除候选、新增候选、待确认项、引用悬空；
- 「证据」列写清是目录 0 价、ID `:free` 标记还是本地部署，不写猜测。

报告只放事实和建议；用户选择后，把最终选择写入变更记录。

## 变更执行

### 1. 备份

```sh
BK="$TMP/backup"
mkdir -p "$BK"
cp "$TMP/inventory.json" "$TMP/model-info.json" "$BK/"
python3 - "$TMP/inventory.json" "$BK/alias-before.json" <<'PY'
import json, sys
src, dst = sys.argv[1], sys.argv[2]
data = json.load(open(src))
json.dump(data.get("alias_map", {}), open(dst, "w"), ensure_ascii=False, indent=2)
PY
```

从 `model-info.json` 里抽出待删除部署的完整行（`model_name`、`litellm_params`、`model_info`），保存为
`$BK/deleted-rows.json`；这是回滚时重建部署的原始材料。

### 2. 新增部署

每个模型一个 JSON 文件，经 stdin 发送，不落容器：

```json
{
  "model_name": "opencode-go/beam-contributor",
  "litellm_params": {
    "model": "beam-contributor",
    "custom_llm_provider": "opencode-go"
  },
  "model_info": {
    "key": "beam-contributor",
    "litellm_provider": "opencode-go",
    "max_input_tokens": 1048576,
    "max_output_tokens": 131072,
    "supports_function_calling": true,
    "supports_reasoning": true,
    "supports_vision": false
  }
}
```

```sh
ssh <host> 'docker exec -i <container> sh -c "curl -sS -H \"Authorization: Bearer \$LITELLM_MASTER_KEY\" -H \"Content-Type: application/json\" -d @- http://localhost:4000/model/new"' \
  < "$TMP/new-opencode-go-beam-contributor.json"
```

规则：

- `litellm_params` 只写 `model` 与 `custom_llm_provider`；订阅来源的凭据由账号运行时解析，不写进部署。
- 免费模型不写 `input_cost_per_token` / `output_cost_per_token`。写 0 会被计费视为「未定价」，反而让
  上游价进不来；留空让上游目录的 0 价接管。
- `model_info` 的上下文、最大输出和能力从目录条目抄；`key` 用上游 ID，`litellm_provider` 用来源。
  `id` 与 `db_model` 由 `/model/new` 自动补，不需要手写。需要固定推理档位时，参考同来源现有部署的
  `override_reasoning_effort` / `disabled_reasoning_effort`，不要凭感觉加。
- 一次只提交一个模型；响应里拿 `model_id` 记进变更记录。

### 3. 更新 alias

`router_settings.model_group_alias` 是整表替换，不是 patch。先读当前整表，只改需要改的条目，再整体写回：

```json
{
  "router_settings": {
    "model_group_alias": {
      "free": {
        "recurse": false,
        "allocation": "balanced",
        "targets": [
          "subq-savant-1.4-free",
          "local",
          "deveco/deepseek-v4.1-flash",
          "opencode-go/beam-contributor"
        ]
      }
    }
  }
}
```

```sh
ssh <host> 'docker exec -i <container> sh -c "curl -sS -H \"Authorization: Bearer \$LITELLM_MASTER_KEY\" -H \"Content-Type: application/json\" -d @- http://localhost:4000/config/update"' \
  < "$TMP/alias-update.json"
```

要求：

- 保留其他 alias（包括 `names`、时段、`hidden`、`recurse`、`allocation`）原样。
- 新增目标必须已经部署成功；目标不存在会被引用守卫以 400 拒绝。
- 删除过期目标后再删部署；否则删除守卫会以 409 拦住。
- 删除 `free` 目标后，`free` 仍应至少保留一个可用目标；为空时先问用户。

### 4. 删除部署

```json
{ "id": "<model_id>" }
```

```sh
ssh <host> 'docker exec -i <container> sh -c "curl -sS -H \"Authorization: Bearer \$LITELLM_MASTER_KEY\" -H \"Content-Type: application/json\" -d @- http://localhost:4000/model/delete"' \
  < "$TMP/delete.json"
```

409 表示还有 alias、fallback、密钥/团队/权限白名单或内置能力引用这个名字。按响应里的清单先清引用；
不要用 `force` 掩盖悬空。多部署同名的组只删用户确认的那个 `model_id`，不要按名字批量删。

### 5. 验证

```sh
# 模型列表与模型组信息
ssh <host> 'docker exec <container> sh -c "curl -sS -H \"Authorization: Bearer \$LITELLM_MASTER_KEY\" http://localhost:4000/v1/models"'
ssh <host> 'docker exec <container> sh -c "curl -sS -H \"Authorization: Bearer \$LITELLM_MASTER_KEY\" http://localhost:4000/model_group/info"'

# 每个新增模型一次非流式、一次流式请求
ssh <host> 'docker exec -i <container> sh -c "curl -sS -D - -H \"Authorization: Bearer \$LITELLM_MASTER_KEY\" -H \"Content-Type: application/json\" -d @- http://localhost:4000/v1/chat/completions"' \
  < "$TMP/probe.json"
```

`probe.json` 形如：

```json
{ "model": "opencode-go/beam-contributor", "messages": [{ "role": "user", "content": "只回复 OK" }], "max_tokens": 16, "stream": false }
```

检查：HTTP 200、响应 `model`、`usage.total_tokens > 0`、响应头里的请求 ID；流式再把 `"stream": true`
发一次，确认收到 `data:` 帧与 `[DONE]`（或对应协议的终止事件）。

费用核验（等几秒结算后）。响应头里的请求 ID（通常是 `x-litellm-call-id`，以实际响应为准）与
`LiteLLM_SpendLogs.request_id` 对应；用参数化查询，不拼 SQL：

```sh
REQUEST_ID='<REQUEST_ID>'
ssh <host> "docker exec -i -e REQUEST_ID='$REQUEST_ID' -w /app <container> node -" <<'JS'
const { Client } = require("pg");
async function main() {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const rows = await client.query(
      'select model, model_group, upstream_model, spend, total_tokens from "LiteLLM_SpendLogs" where request_id = $1',
      [process.env.REQUEST_ID],
    );
    console.log(JSON.stringify(rows.rows));
  } finally {
    await client.end();
  }
}
main().catch((error) => { console.error(error.message); process.exit(1); });
JS
```

费用行应 `spend = 0`，且 `upstream_model` 与预期一致；没有行时先确认结算延迟和请求 ID 是否取对。

再发一次 `free` alias 请求，确认仍能返回 200；`GET /model/references/audit` 中不应出现本次引入的悬空。
最后核对 alias 表与部署表，把变更前后差异写入变更记录。

## 回滚

- 恢复 alias：用 `$BK/alias-before.json` 重新构造 `{"router_settings":{"model_group_alias": ...}}` 并
  `POST /config/update`。
- 删除新增部署：按新增响应里的 `model_id` 逐个 `POST /model/delete`。
- 重建被删部署：用 `$BK/deleted-rows.json` 里的 `model_name` / `litellm_params` / `model_info` 逐个
  `POST /model/new`。
- 顺序与正向相反：先恢复 alias 里被删的目标（需要部署已存在），再删新增部署，再重建旧部署。每一步
  都重新查 alias 表，避免把并发修改覆盖掉。

## 安全边界

- 不在命令输出、日志摘要、补丁或回复里展示 `LITELLM_MASTER_KEY`、`DATABASE_URL`、API key 或认证头。
- 不直接写数据库；模型与 alias 只走 HTTP 接口，保留引用守卫和缓存失效。
- 不删付费部署、不删公共名仍在被客户端使用的模型组；不确定时只列候选，让用户决定。
- 不修改 `benchmarks/`、私有答案、评分器或历史 run。
