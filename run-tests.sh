#!/usr/bin/env bash
# 一键自测：语法 → 计价数学 → 客户端取数 → 服务端全链路。
# 默认全离线（用 test/fixtures/pricing.json 或本机已同步的价目表），
# 加 --with-network 会先联网跑一次官方定价同步。
#
# 用法：./run-tests.sh [--with-network]
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"

WITH_NETWORK=0
[[ "${1:-}" == "--with-network" ]] && WITH_NETWORK=1

fail=0
run() {
  echo
  echo "════════ $1 ════════"
  shift
  if "$@"; then :; else fail=1; fi
}

echo "════════ 语法自检 ════════"
for f in package/lib/index.js package/lib/client.js pricing-sync.mjs test/selftest.mjs test/client-test.mjs test/host-test.mjs; do
  if node --check "$f" 2>/dev/null; then echo "  ✓ $f"; else echo "  ✗ $f"; fail=1; fi
done

if [[ $WITH_NETWORK -eq 1 ]]; then
  run "官方定价同步（联网）" node pricing-sync.mjs
fi
run "计价数学与高峰时段" node test/selftest.mjs
run "客户端取数与渲染" node test/client-test.mjs
run "服务端全链路" node test/host-test.mjs

echo
if [[ $fail -eq 0 ]]; then
  echo "✅ 全部测试通过"
else
  echo "❌ 有测试失败，先别重启 DSH"
fi
exit $fail
