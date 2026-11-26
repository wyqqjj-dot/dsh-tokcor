#!/usr/bin/env bash
# 把 canonical 源码装到 DSH 的两个 profile（packages/ 与 node_modules/ 各一份，必须逐字节一致）。
#
# 为什么要有这个脚本：
#   dsh-tokcor 用 `file:` 依赖装在 profile 里，node_modules 下是**副本不是软链**，
#   所以手工改一处很容易两边不一致 —— 那样桌面版和网页版会跑不同代码，极难排查。
#   本脚本保证「一次改、两 profile、四份副本」全部同步，并在同步前自动备份。
#
# 用法：./install.sh [--no-backup]
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$HERE/package"
PROFILES_ROOT="${DSH_HOME:-$HOME/.dsh}/profiles"
# 默认装到 desktop + web 两个 profile；只用一个就 PROFILES=web ./install.sh
read -r -a PROFILES <<<"${PROFILES:-desktop web}"
BACKUP_ROOT="${TOKCOR_BACKUP_ROOT:-${DSH_HOME:-$HOME/.dsh}/tokcor-backups}"
STAMP="$(date +%Y%m%d-%H%M%S)"
DO_BACKUP=1
[[ "${1:-}" == "--no-backup" ]] && DO_BACKUP=0

echo "== 1/4 语法自检 =="
node --check "$SRC/lib/index.js"
node --check "$SRC/lib/client.js"
echo "   lib/index.js · lib/client.js 通过"

echo "== 2/4 同步到 profile =="
for profile in "${PROFILES[@]}"; do
  pkg="$PROFILES_ROOT/${profile}/packages/dsh-tokcor"
  mod="$PROFILES_ROOT/${profile}/node_modules/dsh-tokcor"
  [[ -d "$PROFILES_ROOT/${profile}" ]] || { echo "   跳过 ${profile}（profile 不存在）"; continue; }

  if [[ $DO_BACKUP -eq 1 && -d "$pkg" ]]; then
    mkdir -p "$BACKUP_ROOT/${profile}-$STAMP"
    cp -R "$pkg/." "$BACKUP_ROOT/${profile}-$STAMP/"
    echo "   已备份 ${profile} → $BACKUP_ROOT/${profile}-$STAMP"
  fi

  mkdir -p "$pkg" "$mod"
  # 只同步代码与清单，保留 node_modules 里可能存在的其它文件（依赖等）。
  for target in "$pkg" "$mod"; do
    mkdir -p "$target/lib"
    cp "$SRC/package.json" "$target/package.json"
    cp "$SRC/cordis.patch.yml" "$target/cordis.patch.yml"
    cp "$SRC/lib/index.js" "$target/lib/index.js"
    cp "$SRC/lib/client.js" "$target/lib/client.js"
    [[ -d "$SRC/lib/types" ]] && cp -R "$SRC/lib/types" "$target/lib/"
  done
  echo "   已写入 ${profile}：packages/ 与 node_modules/"

  # 让 profile 真正「认识」这个插件：依赖项（file:）+ bundles 列表各补一条（幂等）。
  node - "$PROFILES_ROOT/$profile/package.json" "$pkg" <<'NODE'
const fs = require("node:fs");
const [file, pkgPath] = process.argv.slice(2);
let raw;
try { raw = fs.readFileSync(file, "utf8"); } catch { process.exit(0); }
const cfg = JSON.parse(raw);
const want = "file:" + pkgPath;
cfg.dependencies = cfg.dependencies || {};
cfg.dsh = cfg.dsh || {};
cfg.dsh.profile = cfg.dsh.profile || {};
const bundles = (cfg.dsh.profile.bundles = cfg.dsh.profile.bundles || []);
let changed = false;
if (cfg.dependencies["dsh-tokcor"] !== want) { cfg.dependencies["dsh-tokcor"] = want; changed = true; }
if (!bundles.includes("dsh-tokcor")) { bundles.push("dsh-tokcor"); changed = true; }
if (changed) {
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
  console.log("   已在 " + file + " 注册依赖与 bundle");
}
NODE
done

echo "== 3/4 一致性校验 =="
fail=0
for profile in "${PROFILES[@]}"; do
  pkg="$PROFILES_ROOT/${profile}/packages/dsh-tokcor"
  mod="$PROFILES_ROOT/${profile}/node_modules/dsh-tokcor"
  [[ -d "$PROFILES_ROOT/${profile}" ]] || continue
  if diff -rq "$pkg/lib" "$mod/lib" >/dev/null && diff -q "$pkg/package.json" "$mod/package.json" >/dev/null; then
    echo "   ${profile}：packages/ ≡ node_modules/ ✓"
  else
    echo "   ${profile}：两份副本不一致 ✗"; fail=1
  fi
done
[[ $fail -eq 0 ]] || { echo "存在不一致，请检查"; exit 1; }

echo "== 4/4 价目表 =="
if [[ -f "${DSH_HOME:-$HOME/.dsh}/tokcor-pricing.json" ]]; then
  python3 - <<PY
import json,datetime
d=json.load(open("${DSH_HOME:-$HOME/.dsh}/tokcor-pricing.json"))
print("   ", d.get("fetchedAtISO"), "·", d.get("crossCheck"))
for k,v in d.get("models",{}).items():
    c=v["cny"]
    print(f"    {k} ¥/1M 命中 {c['offPeak']['cacheRead']}/{c['peak']['cacheRead']} · 未命中 {c['offPeak']['input']}/{c['peak']['input']} · 输出 {c['offPeak']['output']}/{c['peak']['output']}")
PY
else
  echo "   ⚠️ 还没有价目表，先跑：node pricing-sync.mjs"
fi

echo
echo "✅ 安装完成。角标刷新需要重启 DSH 或热重载客户端插件。"
