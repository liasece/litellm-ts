#!/usr/bin/env bash
# 用独立的 headless DSH 会话评测一个网关模型组。
#
# ai-bench 记录的主会话模型就是受测模型，所以不能让当前会话（用户正在用的模型）
# 充当受测对象。这里生成一份临时 profile 覆盖，把默认模型指向目标模型组，再从
# ai-bench 仓库启动一个只做裁判的 headless 会话；子智能体继承该路由。
#
# 用法：
#   benchmark-free-model.sh <model-group> <context-window> [benchmarks] [label]
#
# 环境变量：
#   AIBENCH_DIR        ai-bench 仓库路径（默认 /Users/jansen/src/liasece/ai-bench）
#   LITELLM_BASE_URL   网关地址（必填，例如 http://192.168.1.220:4000）
#   JL_LITELLM_API_KEY 网关虚拟密钥；未设置时从 ~/.dsh/.credentials.yaml 的 refs 读取
#   DSH_BIN            dsh 可执行文件（默认 dsh）
#
# 这是长任务，调用方应放到后台作业里并收集输出；不要把密钥打印到终端。
set -euo pipefail

MODEL=${1:?用法: benchmark-free-model.sh <model-group> <context-window> [benchmarks] [label]}
CONTEXT=${2:?缺少 context-window（从上游目录读取）}
BENCHMARKS=${3:-aime-2025,gpqa-diamond,humaneval,ifeval}
LABEL=${4:-"free model benchmark: ${MODEL}"}

AIBENCH_DIR=${AIBENCH_DIR:-/Users/jansen/src/liasece/ai-bench}
BASE_URL=${LITELLM_BASE_URL:?缺少 LITELLM_BASE_URL（网关地址）}
BASE_URL=${BASE_URL%/}
DSH_BIN=${DSH_BIN:-dsh}
MAX_TOKENS=${MAX_TOKENS:-65536}

case "$MODEL" in
	*"'"* | *'"'* | *$'\n'* | *" "*)
		echo "模型名含引号、空白或换行，拒绝拼进临时 profile：$MODEL" >&2
		exit 2
		;;
esac
case "$BASE_URL" in
	*"'"* | *'"'* | *$'\n'* | *" "*)
		echo "LITELLM_BASE_URL 含引号、空白或换行，拒绝拼进临时 profile" >&2
		exit 2
		;;
esac
case "$BENCHMARKS" in
	*[!a-z0-9,-]*)
		echo "benchmarks 只能是由小写字母、数字、连字符和逗号组成的 slug 列表：$BENCHMARKS" >&2
		exit 2
		;;
esac
case "$CONTEXT" in
	'' | *[!0-9]*)
		echo "context-window 必须是整数：$CONTEXT" >&2
		exit 2
		;;
esac
case "$MAX_TOKENS" in
	'' | *[!0-9]*)
		echo "MAX_TOKENS 必须是整数：$MAX_TOKENS" >&2
		exit 2
		;;
esac
if [ "$CONTEXT" -le 0 ] || [ "$MAX_TOKENS" -le 0 ]; then
	echo "context-window 与 MAX_TOKENS 必须大于 0" >&2
	exit 2
fi
[ -d "$AIBENCH_DIR/benchmarks" ] || {
	echo "找不到 ai-bench 仓库：$AIBENCH_DIR" >&2
	exit 2
}
if [ "$MAX_TOKENS" -gt "$CONTEXT" ]; then
	MAX_TOKENS=$CONTEXT
fi

PATCH_DIR=$(mktemp -d)
trap 'rm -rf "$PATCH_DIR"' EXIT

KEY=${JL_LITELLM_API_KEY:-}
if [ -z "$KEY" ]; then
	KEY=$(awk '/JL_LITELLM_API_KEY/{print $2}' "$HOME/.dsh/.credentials.yaml" 2>/dev/null | tr -d '"' | head -1)
fi
[ -n "$KEY" ] || {
	echo "缺少 JL_LITELLM_API_KEY（环境变量或 ~/.dsh/.credentials.yaml）" >&2
	exit 1
}

# 先真实请求一次目标模型组：网关不可达、密钥无效、模型不存在都在这里暴露，
# 而不是等裁判建好 run 之后才发现。
PROBE_PAYLOAD=$(printf '{"model":"%s","messages":[{"role":"user","content":"只回复 OK"}],"max_tokens":16,"stream":false}' "$MODEL")
PROBE_CODE=$(curl -sS --max-time 60 -o "$PATCH_DIR/probe.json" -w '%{http_code}' \
	-H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
	-d "$PROBE_PAYLOAD" "$BASE_URL/v1/chat/completions" || true)
if [ "$PROBE_CODE" != "200" ]; then
	echo "目标模型探测失败：HTTP ${PROBE_CODE}（${MODEL}）" >&2
	head -c 500 "$PATCH_DIR/probe.json" >&2 || true
	echo >&2
	exit 1
fi

# label 会进入单引号包裹的命令行；去掉会破坏引用的字符，保留中文和空格。
LABEL=${LABEL//\'/}
LABEL=${LABEL//$'\n'/ }

RUN_ID="$(date +%Y-%m-%dT%H-%M-%S%z)-free-$(printf '%s' "$MODEL" | tr -c 'A-Za-z0-9._-' '-')"

cat > "$PATCH_DIR/patch.yml" <<YAML
- id: agent-default-model
  config:
    provider: jl-litellm
    model: '${MODEL}'
- id: llm-pi-ai
  config:
    providers:
      jl-litellm:
        displayName: JL-Litellm
        apiKeyEnv: JL_LITELLM_API_KEY
        api: openai-responses
        baseURL: '${BASE_URL}'
        models:
          - id: '${MODEL}'
            name: '${MODEL}'
            contextWindow: ${CONTEXT}
            maxTokens: ${MAX_TOKENS}
            input:
              - text
YAML

TASK=$(cat <<EOF
用户已明确授权本轮 AI 能力评测。你是主会话裁判，不是受测者。
先完整读取本仓库的 AGENTS.md 与 .agents/skills/start-benchmark/SKILL.md，严格按其中流程执行。
本轮受测模型固定为网关模型组 ${MODEL}（provider 为 jl-litellm，当前会话就是该路由）。
只运行这些测试项目：${BENCHMARKS}。本轮 label：${LABEL}。
建 run 时执行：
python3 tools/new_run.py --run-id '${RUN_ID}' --label '${LABEL}' --benchmarks '${BENCHMARKS}' --model '${MODEL}' --provider jl-litellm
本轮是独立的新 run，run-id 已给出；不要接续、归档或修改其他 run，也不要因为仓库里已有未完成 run 而停下来询问。
派题时不要给子智能体指定 provider/model，让它们继承当前会话模型；不要修改 benchmarks/ 下的题目、答案或评分器。
收齐后依次执行 audit_run.py、score_run.py、report.py、brief.py，最后输出：run 目录、每个项目的成绩或作品链接、审计结论、报告路径。
基础设施故障按 skill 的重试规则处理；答错不是故障，不重试、不补提示。
EOF
)

echo "model=${MODEL} context=${CONTEXT} benchmarks=${BENCHMARKS} run_id=${RUN_ID}"
echo "ai-bench=${AIBENCH_DIR}"

cd "$AIBENCH_DIR"
JL_LITELLM_API_KEY="$KEY" "$DSH_BIN" --profile headless --patch "$PATCH_DIR/patch.yml" "$TASK"
