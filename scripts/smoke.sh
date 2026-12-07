#!/bin/bash
# 部署后 smoke：确认新实例真的在服务，而不是「容器起来了」。
#
# 三个检查对应三种失败：
#   1. /healthz        进程还在，且返回的版本/提交号与预期一致（防止旧镜像占着端口）
#   2. /health/readiness  数据库连得上、至少有一个部署（防止起来但不可用）
#   3. GET /v1/models  带鉴权的真实业务路径（防止鉴权或路由被改坏）
#
# 用法：
#   scripts/smoke.sh [base_url]
# 环境变量：
#   LITELLM_BASE_URL   基础地址，默认 http://127.0.0.1:4000
#   LITELLM_API_KEY    调用 /v1/models 的密钥（主密钥或虚拟密钥）；缺省时跳过第 3 项并说明
#   LITELLM_EXPECT_VERSION / LITELLM_EXPECT_COMMIT  期望的版本与提交号；设置后不一致即失败
#
# 任一检查失败都以非零退出，部署脚本据此停止并保留旧版本。
set -euo pipefail

BASE_URL="${1:-${LITELLM_BASE_URL:-http://127.0.0.1:4000}}"
BASE_URL="${BASE_URL%/}"
CURL=(curl -fsS --max-time 10)

fail() {
	echo "smoke FAILED: $*" >&2
	exit 1
}

echo "1/3 存活与版本  $BASE_URL/healthz"
HEALTHZ=$("${CURL[@]}" "$BASE_URL/healthz") || fail "/healthz 不可达"
echo "    $HEALTHZ"
VERSION=$(printf '%s' "$HEALTHZ" | sed -n 's/.*"version":"\([^"]*\)".*/\1/p')
COMMIT=$(printf '%s' "$HEALTHZ" | sed -n 's/.*"commit":"\([^"]*\)".*/\1/p')
if [ -n "${LITELLM_EXPECT_VERSION:-}" ] && [ "$VERSION" != "$LITELLM_EXPECT_VERSION" ]; then
	fail "版本不匹配：期望 $LITELLM_EXPECT_VERSION，实际 ${VERSION:-缺失}"
fi
if [ -n "${LITELLM_EXPECT_COMMIT:-}" ] && [ "$COMMIT" != "$LITELLM_EXPECT_COMMIT" ]; then
	fail "提交号不匹配：期望 $LITELLM_EXPECT_COMMIT，实际 ${COMMIT:-缺失}"
fi

echo "2/3 就绪        $BASE_URL/health/readiness"
READINESS=$("${CURL[@]}" "$BASE_URL/health/readiness") || fail "/health/readiness 不可达（数据库或部署未就绪）"
echo "    $READINESS"

if [ -z "${LITELLM_API_KEY:-}" ]; then
	echo "3/3 跳过：未设置 LITELLM_API_KEY，无法验证带鉴权的业务路径"
else
	echo "3/3 业务路径    $BASE_URL/v1/models"
	MODELS=$("${CURL[@]}" -H "Authorization: Bearer $LITELLM_API_KEY" "$BASE_URL/v1/models") || fail "GET /v1/models 失败（鉴权或路由异常）"
	COUNT=$(printf '%s' "$MODELS" | grep -o '"id"' | wc -l | tr -d ' ')
	[ "$COUNT" -gt 0 ] || fail "/v1/models 返回为空，路由没有可用部署"
	echo "    返回 $COUNT 个模型"
fi

echo "smoke OK"
