# 免费模型能力评测

评测调用 [ai-bench](../../../../../../liasece/ai-bench)（本机路径以用户当前环境为准）。ai-bench 的硬规则：
只有用户明确要求「开始评测」才能启动；主会话只做裁判，受测智能体只拿到清单里的派题原文；不修改题库、
私有答案或评分器；答错不重试，基础设施故障才重试。

## 先确认范围和授权

用 `ask_user_question` 问清：

1. 评测哪些新增免费模型（可以多选）。
2. 跑哪些项目：
   - **快速筛查（推荐先跑）**：`aime-2025,gpqa-diamond,humaneval,ifeval`，200 条样本，约几十分钟/模型；
   - **客观题全量**：`aime-2025,gpqa-diamond,mmlu-pro,humaneval,mbpp,ifeval,simpleqa,bfcl-simple,game-tech-review`，480 条；
   - **全量含作品**：再加 `pelican,pelican-journey,js-landscape,pen-spin`，484 条，生成类项目耗时更长；
   - 自定义逗号分隔的 slug。
3. 是否现在执行。长任务会占用网关和本机资源；不要在用户只说「参考 ai-bench」时自动启动。

一次 run 只测一个模型组，避免 manifest 的 subject 与实际执行模型混淆。
受测对象必须是单个模型组；不要直接评测 `free`、`cheap` 这类多目标 alias，否则一次 run 会落到不同
模型上，成绩无法归因。

## 为什么用独立 headless 会话

ai-bench 用「当前会话的模型」作为受测模型，并让子智能体继承该路由。直接在当前会话跑会把用户正在用的
模型当成受测对象；切换用户会话的模型又会打断用户。做法是生成一份临时 DSH profile 覆盖，把
`agent-default-model` 指向目标模型组，在 ai-bench 仓库里启动一个只做裁判的 headless 会话：

- 根会话与子智能体都用目标模型组，manifest 的 subject 与实际执行一致；
- 不碰用户当前 GUI 会话；
- 评测结束进程退出，临时文件删除。

前提：目标模型组已存在于网关，且 `JL_LITELLM_API_KEY` 能访问它。先做一次最小对话探测，再建 run。

## 启动

```sh
cd /Users/jansen/src/liasece/litellm-ts
LITELLM_BASE_URL='http://<gateway>:4000' \
  .agents/skills/manage-free-models/scripts/benchmark-free-model.sh \
  'opencode-go/beam-contributor' 1048576 \
  'aime-2025,gpqa-diamond,humaneval,ifeval' \
  'beam-contributor 免费模型能力筛查'
```

参数依次是模型组、上下文窗口（从上游目录抄，必须是整数）、测试项目、label。长任务放到后台作业：

```sh
... benchmark-free-model.sh ... > /tmp/bench-beam.log 2>&1 &
```

脚本会：

1. 从 `~/.dsh/.credentials.yaml` 的 `JL_LITELLM_API_KEY` 取密钥（已设置环境变量则直接用），不打印；
2. 在临时目录生成 profile 覆盖，只声明目标模型和 `jl-litellm` provider；
3. 生成 `run_id`，在 ai-bench 仓库启动 `dsh --profile headless`；
4. 要求裁判读取 ai-bench 的 `AGENTS.md` 与 `.agents/skills/start-benchmark/SKILL.md`，建 run、并发派题、
   收卷、审计、判分、生成报告。

没有 `LITELLM_BASE_URL` 时脚本直接拒绝；不要把它写死进仓库。

## 监控与收卷

1. 脚本输出第一行有 `run_id`；run 目录是 `ai-bench/runs/<run_id>/`。
2. 检查 `manifest.json` 的 `subject.model` 是否为目标模型组，`benchmarks` 是否只包含本轮项目，每条
   都有 `prompt` 与指纹。
3. 检查 `runs/<run_id>/<slug>/answers.jsonl` 或作品目录是否出现；长时间无进展时看日志里裁判是否在等
   子智能体、是否被限流。
4. 结束后按顺序核对：
   - `audit.json`：`clean` / `suspicious` / `violation` / `missing`，以及每个 benchmark 的实际
     `model`；实际模型不符时该成绩不能算目标模型。
   - `summary.json`：各项目分数、缺卷数、样本数；`missing` 与答错分开。
   - `reports/index.html`、`reports/<slug>.html`、`reports/comparison.csv`。
5. 基础设施故障才重试：用 ai-bench 的 `retry_run.py`，先 `--archive` 上次尝试，再原样转发同一个
   manifest 条目的 `prompt`；最多 3 次。答错、空答案、超时都按缺卷处理，不补提示。

裁判模型就是受测模型，能力弱时可能派题不全。发现漏派、重复、子智能体读题外材料时，保留现场，
不要修改答案或补跑伪装成一次完整 run；向用户报告失败原因，必要时换一个测试项目组合重跑。

## 生成总览能力报告

ai-bench 已给每个 run 生成 HTML 明细。再生成一份跨模型总览，放在临时目录：

```
$(mktemp -d)/free-models-benchmark-<timestamp>/index.html
```

内容：

- 表头：生成时间、评测范围、题量、每个 run 的目录与 ai-bench 报告链接；
- 主表：模型组 | provider | run_id | 各客观项目分数 | 缺卷 | 审计结论 | 备注；
- 作品区：每个生成类项目的文件链接与一句说明；自动检查不是质量分，不替用户评分；
- 说明：不同题面、不同 run 的题集不可直接排名；`missing` 不等于 0 分；审计 `violation` 的成绩作废；
- 费用与耗时：从 manifest / usage 汇总，标注限流或重试。

数据从 `summary.json`、`audit.json`、`reports/comparison.csv` 读，不手抄分数。表格里保留原始 run 链接，
读者能回到每题记录。

## 失败与回滚

- 网关不可达、密钥失效、目标模型不存在：不建 run；先修网关或换模型。
- 子智能体全部因限流失败：停止本轮，报告为基础设施失败；不要用其他模型代跑后记成目标模型。
- 审计发现实际模型不符：在报告中明示，不计入目标模型成绩；需要时换正确路由重跑。
- 评测不改生产模型配置；如果需要为了评测临时改 alias，先按盘点流程取得授权，评测后恢复并记录。
