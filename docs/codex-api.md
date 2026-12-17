# Codex API 兼容入口

`/codex-api/v1` 是给 Codex 客户端的自定义 model provider 使用的入口。Codex 旧会话与默认配置保存的是它自己的模型 slug（例如 `gpt-6.3-astra`），这些名字通常不等于本网关的模型组。这个入口把 Codex 默认 slug 当成「公开别名」解析到网关里的模型组，同时提供 Codex 需要的 `{models: [...]}` 目录；客户端仍然只改一次 `base_url`。

它不是第二套路由系统：`POST /responses` 仍交给 `/v1/responses` 的处理器，模型解析后照常经过 Router 的部署选择、fallback、健康检查、预算与记账。它也不替代全局 `model_group_alias`：Codex 默认 slug 是客户端兼容名，不占用普通模型组命名空间，也不需要把几十个名字逐个写进虚拟密钥白名单。

## 端点

| 方法     | 路径                                       | 说明                                                                 |
| -------- | ------------------------------------------ | -------------------------------------------------------------------- |
| `GET`    | `/codex-api/v1/models`                     | Codex 目录，响应为 `{models: [...]}`；忽略 `client_version` 查询参数 |
| `POST`   | `/codex-api/v1/responses`                  | 与 `/v1/responses` 同请求体；先把 Codex slug 解析到目标模型组         |
| `POST`   | `/codex-api/v1/responses/input_tokens`     | 同 `/v1/responses/input_tokens` 的 token 估算                        |
| `GET`    | `/codex-api/v1/responses/:id`              | 与现有 Responses 端点一致，返回 501（未实现持久化读取）              |
| `DELETE` | `/codex-api/v1/responses/:id`              | 同上                                                                 |

不提供 WebSocket：当前 WebSocket 路径只服务订阅 Provider，任意路由模型没有对应的会话协议。Codex 的普通 Responses 请求仍会走 HTTP/SSE。

### 目录与授权

目录只列出满足下面三点的 Codex 默认 slug：

1. 已配置逐 slug 目标、默认目标，或存在同名且可路由的模型组；
2. 当前虚拟密钥按公开 slug 有权限访问；
3. 目标至少有一个部署。

目录项的 `display_name`、`description`、`visibility`、`priority` 来自随包冻结的 Codex 默认目录；`context_window`、`max_output_tokens`、`input_modalities`、`supports_reasoning` 与思考档位来自实际承接请求的部署。这样客户端不会按 Codex 官方目录承诺本网关没有的能力。

授权单元是**公开的 Codex slug**，不是解析后的目标模型组。也就是说，`gpt-6.3-astra` 可以在密钥 A 的白名单里、目标 `deepseek-v4` 不必出现在 A 的模型权限里；这跟 `model_group_alias` 的授权方式一致。解析后的目标仅用于能力判断、路由、fallback 与费用归因。

### 模型解析顺序

对请求体里的 `model`：

1. 不是 Codex 默认 slug：原样透传，允许在同一个入口直接使用普通模型组；
2. 命中 `aliases[slug]`：使用该目标；
3. 否则使用 `default_model`；
4. 否则使用同名且 `Router.hasModel(slug)` 为真的模型组；
5. 都没有：返回 400，错误说明该 Codex 模型未配置目标。

目标必须是写入时 `Router.hasModel` 可解析的模型组或公开别名。保存时校验，运行时再次检查；如果目标在保存后被删除，目录会跳过该 slug，请求则给出明确的配置错误。

## 配置

推荐在 Dashboard 的 `Models → Codex API` 页面（`/ui/models/codex-api`）维护。配置写入 `general_settings.codex_api`：

```yaml
general_settings:
  codex_api:
    default_model: deepseek-v4
    aliases:
      gpt-6.3-astra: solar-pro
      gpt-6.2-sol: deepseek-v4
```

`default_model` 是未单独配置 slug 的兜底目标；`aliases` 用于逐 slug 覆盖。页面会把全部 Codex 默认 slug 列出，并分别显示“继承默认目标”“单独指定”“未启用”。

写入接口：

- `GET /codex-api/config`：返回 `config`、`codex_version` 与每个 slug 的 `target` / `explicit_target`；
- `POST /codex-api/config`：严格校验后保存；空配置会删除 `general_settings.codex_api`。

模型改名会经 `ModelReferences` 同步重写这两个配置面；删除模型和 `/config/update` 也会把它们纳入悬空引用检查。

## Codex 客户端配置

```toml
model = "gpt-6.3-astra"
model_provider = "litellm-codex-api"

[features]
api_key_model_discovery = true

[model_providers.litellm-codex-api]
name = "LiteLLM Codex API"
base_url = "https://<gateway>/codex-api/v1"
model_catalog_url = "https://<gateway>/codex-api/v1/models"
wire_api = "responses"
env_key = "LITELLM_API_KEY"
```

`model_catalog_url` 必须和 `base_url` 同 scheme、host、port；如果省略，Codex 会从 `base_url` 推导目录地址。`env_key` 的值是虚拟密钥的变量名，实际请求以 `Authorization: Bearer <key>` 发出。

Codex 只有在 API-key model discovery 开启时才会采用这个远端目录。请在顶层 `[features]` 中显式设置 `api_key_model_discovery = true`；关闭时，即使 `model_catalog_url` 正确且网关能返回目录，客户端也会忽略它（模型列表为空或只剩内置模型）。修改配置后请完全重启 Codex 客户端。

## 维护默认模型快照

`src/data/codex_default_models.json` 是随包发布的 Codex 默认 slug 快照（当前 `codex_version: 0.178.0`）。升级 Codex 或官方模型目录变化时：

1. 从目标 Codex 版本的 bundled catalog 与 `models-manager` 数据取 slug、显示名、描述、可见性与优先级；
2. 合并仍需要兼容的旧 slug，保留已下线模型名，避免旧会话突然解析失败；
3. 更新 `codex_version`，跑目录与配置测试；
4. 在 Dashboard 的 Codex API 页面检查新 slug 的目标是否合理。

目录能力字段不写进快照，运行时从映射目标部署计算，避免「Codex 官方说支持某档推理、网关实际不支持」的误导。
