#!/usr/bin/env bash
# snapshot 和 verify 只读。sync 仅用于已授权且通过门禁的发布，不启动或替换容器。
set -euo pipefail

fail() { printf '%s\n' "$*" >&2; exit 1; }
root="$HOME/src/liasece/litellm-ts"
host=root@js3.liasece.com
remote=/root/var/src/liasece/litellm-ts
[[ "$(pwd -P)" == "$root" && "$(git rev-parse --show-toplevel)" == "$root" ]] ||
    fail "请在本机唯一源码目录 $root 执行，不能用临时副本发布。"

# 直接遍历构建输入，包含未跟踪文件。两侧分别枚举，才能发现远端多出的旧文件。
fingerprint() {
    export LC_ALL=C
    find src drizzle scripts tests .agents/skills AGENTS.md Makefile .jl3-sync-ignore \
        package.json package-lock.json tsconfig.json Dockerfile.runtime Dockerfile.runtime.dockerignore \
        ui/litellm-dashboard/{src,public,scripts,package.json,package-lock.json,tsconfig.json,env.d.ts,index.html,vite.config.ts} \
        -type f ! -name .DS_Store ! -name '*.log' ! -path '*/__pycache__/*' -print0 |
        sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1
}

case "${1:-}" in
    snapshot) fingerprint; exit ;;
    verify|sync) ;;
    *) fail "用法：bash worktree.sh snapshot | verify <门禁前指纹> | sync <门禁前指纹>" ;;
esac
expected="${2:-}"
[[ "$expected" =~ ^[a-f0-9]{64}$ ]] || fail "缺少有效的门禁前指纹。"
[[ "$(fingerprint)" == "$expected" ]] || fail "本机发布输入已变化，请先核对差异并复验。"
if [[ "$1" == sync ]]; then
    [[ "${JL3_HOST:-$host}" == "$host" && "${JL3_SRC_ROOT:-/root/var/src}/liasece/litellm-ts" == "$remote" ]] ||
        fail "同步目标与已确认的 JL3 副本不符。"
    "$HOME/bin/jl3-sync" "$root"
fi
# 远端只读计算摘要，不传文件内容或凭据。
actual=$(ssh -o BatchMode=yes -o ConnectTimeout=10 "$host" "cd '$remote' && bash -se -o pipefail" <<EOF
$(declare -f fingerprint)
fingerprint
EOF
)
[[ "$actual" == "$expected" ]] || fail "JL3 发布输入与门禁前指纹不符，禁止继续发布。"
[[ "$(fingerprint)" == "$expected" ]] || fail "核对期间本机输入发生变化，请重新核验。"
printf '本机与 JL3 发布输入一致 %s\n' "$expected"
