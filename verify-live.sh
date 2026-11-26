#!/usr/bin/env bash
# 重启 DSH 之后再跑这个，确认新代码真的在运行（而不是只躺在磁盘上）。
#
# 判据有两条，缺一不可：
#   ① 接口返回新形状（出现 "pricing" / "byModel" 字段）；
#   ② 账本文件升级到 schema v2（出现 "v": 2 与按模型分桶）—— 这是磁盘级证据，
#      防的是「接口对了但记账仍是旧逻辑」这种半吊子状态。
#
# 用法：./verify-live.sh
set -uo pipefail

# 每个 DSH 实例端口不同：TOKCOR_PORT=58061 ./verify-live.sh（端口见 GUI 地址栏）。
PORT="${TOKCOR_PORT:?请设置 TOKCOR_PORT，例如 TOKCOR_PORT=58061 ./verify-live.sh}"
URL="http://127.0.0.1:${PORT}/api/tokcor/stats"
LEDGER="${DSH_HOME:-$HOME/.dsh}/tokcor-ledger.json"
PRICING="${DSH_HOME:-$HOME/.dsh}/tokcor-pricing.json"
fail=0

echo "== ① 接口形状（${URL}） =="
body="$(curl -s -m 25 "$URL")"
if [[ -z "$body" ]]; then
  echo "  ✗ 接口无响应"; fail=1
elif grep -q '"pricing"' <<<"$body" && grep -q '"byModel"' <<<"$body"; then
  echo "  ✓ 新代码已在运行"
  python3 - <<PY
import json
d = json.loads('''$body''')
print("     今日花费 ¥%s · 累计 ¥%s" % (d.get("today",{}).get("cny"), d.get("total",{}).get("cny")))
print("     当前模型 %s · %s" % ((d.get("session") or {}).get("canonicalModel"), "高峰价" if d.get("isPeak") else "空闲价"))
print("     余额 %s" % (d.get("balance",{}).get("balance_infos") or [{}])[0].get("total_balance"))
print("     价目表 %s" % (d.get("pricing") or {}).get("fetchedAtISO"))
print("     按模型分桶 %s" % list((d.get("today") or {}).get("byModel", {}).keys()))
PY
else
  echo "  ✗ 仍是旧代码（没有 pricing / byModel 字段）—— Host 还没重启"
  echo "      实际返回：${body:0:120}"
  fail=1
fi

echo
echo "== ② 账本 schema =="
if [[ -f "$LEDGER" ]]; then
  if python3 -c "import json,sys; d=json.load(open('$LEDGER')); sys.exit(0 if d.get('v')==2 else 1)"; then
    echo "  ✓ 账本已是 v2（按模型分桶）"
    python3 -c "import json; d=json.load(open('$LEDGER')); print('     模型维度：', list(d.get('total',{}).keys()))"
  else
    echo "  ⏳ 账本还是旧格式 v1（新代码首次记账后会自动迁移，通常几秒内）"; fail=1
  fi
else
  echo "  ✗ 账本文件不存在"; fail=1
fi

echo
echo "== ③ 价目表新鲜度 =="
if [[ -f "$PRICING" ]]; then
  python3 - <<PY
import json, time
d = json.load(open("$PRICING"))
age_h = (time.time()*1000 - d.get("fetchedAt", 0)) / 3600000
print(f"  ✓ 抓取于 {d.get('fetchedAtISO')}（{age_h:.1f} 小时前）· 交叉校验 {d.get('crossCheck')} · {'已过期(>24h)' if age_h > 24 else '新鲜'}")
PY
else
  echo "  ✗ 价目表不存在，请跑 node pricing-sync.mjs"; fail=1
fi

echo
if [[ $fail -eq 0 ]]; then echo "✅ 上线验收通过"; else echo "❌ 还没生效，见上面逐条原因"; fi
exit $fail
