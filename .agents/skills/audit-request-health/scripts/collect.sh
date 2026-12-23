#!/usr/bin/env bash
# collect.sh — 采集 LiteLLM TS 一个时间窗口内请求健康聚合（只读），JSON 输出到 stdout。
#
# 用法:
#   bash collect.sh --since 2026-12-22T06:30:00Z --until 2026-12-23T06:30:00Z
#   bash collect.sh                       # 默认最近 24 小时
#
# 环境变量（通常不用改）:
#   JL3_HOST        生产主机 SSH 入口，默认按仓库约定
#   PG_CONTAINER    Postgres 容器，默认 litellm-postgres
#   LITELLM_DB      数据库，默认 litellm
#
# 只读保证：psql 会话以 default_transaction_read_only=on 启动，脚本只执行 SELECT。
# 失败时以非零退出并只向 stderr 写原因，stdout 不输出半截 JSON。

set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() {
	cat <<'EOF'
用法: collect.sh [--since <UTC ISO>] [--until <UTC ISO>]

  --since  窗口起点（UTC ISO-8601，含 Z），缺省为 24 小时前
  --until  窗口终点（UTC ISO-8601，含 Z），缺省为当前时刻
EOF
}

since=""
until=""
while [ $# -gt 0 ]; do
	case "$1" in
		--since)
			since="${2:-}"
			shift 2
			;;
		--until)
			until="${2:-}"
			shift 2
			;;
		-h | --help)
			usage
			exit 0
			;;
		*)
			echo "collect.sh: 未知参数 $1" >&2
			usage >&2
			exit 2
			;;
	esac
done

valid_ts() { [[ "$1" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$ ]]; }

[ -n "$since" ] || since="$(date -u -v-24H +%Y-%m-%dT%H:%M:%SZ)"
[ -n "$until" ] || until="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
valid_ts "$since" || {
	echo "collect.sh: --since 必须是 UTC ISO-8601（例如 2026-12-22T06:30:00Z）" >&2
	exit 2
}
valid_ts "$until" || {
	echo "collect.sh: --until 必须是 UTC ISO-8601（例如 2026-12-23T06:30:00Z）" >&2
	exit 2
}

host="${JL3_HOST:-root@js3.liasece.com}"
pg_container="${PG_CONTAINER:-litellm-postgres}"
db="${LITELLM_DB:-litellm}"

# PGOPTIONS 让 psql 以只读事务和 UTC 会话启动；-f - 从 stdin 读 collect.sql。
if ! out="$(ssh -o BatchMode=yes -o ConnectTimeout=10 "$host" \
	"docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on -c timezone=UTC' $pg_container psql -U litellm -d $db -X -q -A -t -v since=$since -v until=$until -f -" \
	<"$here/collect.sql")"; then
	echo "collect.sh: 采集失败（SSH 或 psql 返回非零）" >&2
	exit 1
fi

if command -v jq >/dev/null 2>&1; then
	if ! printf '%s' "$out" | jq -e . >/dev/null 2>&1; then
		echo "collect.sh: 采集输出不是合法 JSON" >&2
		exit 1
	fi
fi
printf '%s\n' "$out"
