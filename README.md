# dsh-tokcor

> 一个挂在 DeepSeek Harness 右下角的 token 计价角标：当前会话用了多少、今天花了多少、累计花了多少、账户余额还剩多少 —— 金额来自**官方价目表自动同步**，不是写死的常量。

[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![node](https://img.shields.io/badge/node-%E2%89%A520-brightgreen.svg)](https://nodejs.org)

```text
● 4.00M tok · 37% | ≈¥5.040 | ¥52.68
今日 1.2M · ¥1.83 | 累计 8.9M · ¥13.42
deepseek-flash · 空闲 | 实测扣费 ¥1.02
```

第一行：本会话 token 数 / 上下文占用 / 本会话估算花费 / 账户余额。
第二行：今日与累计。第三行：当前模型、高峰或空闲价、余额实测降幅。

## 它解决什么问题

市面上（包括本插件的第一版）的 token 角标通常把价格写死在代码里。DeepSeek 一改价、一上新模型，显示的金额就是错的 —— 而且错得没有知觉：

| 错法 | 后果 |
|---|---|
| 价格写死 | 官方调价后全错，没有任何提示 |
| 永远按一个模型算 | 真跑贵的模型时严重低估 |
| 美元价 × 猜的汇率 | 与人民币余额对不上，多一层误差 |
| 不分高低峰 | 官方高峰价是空闲价的 2 倍，误差 100% |

这个插件的做法是：**每天抓官方定价页 → 落盘成价目表 → 按「会话实际模型 × 该时刻的真实时段」计价 → 再用账户余额的真实降幅给估算值做校准**。

拿本机一份真实账本做对照（全按 flash 谷时价）：

| | 金额 |
|---|---|
| 写死价格的旧版 | ≈ ¥588.78 |
| 官方 flash 谷时价 | ≈ **¥306.57** |
| 官方 flash 峰时价 | ≈ ¥613.13 |

同一份用量，旧版虚高约 1.92 倍。

## 组成

```
浏览器 side                          Node side                       磁盘
┌────────────────────┐   GET     ┌──────────────────────┐      ┌───────────────────────┐
│ 角标（可拖动）      │ ────────▶ │ /api/tokcor/stats    │      │ tokcor-ledger.json    │
│ 会话用量 / 花费     │ ◀──────── │ · 折叠 tokenUsage 增量│ ───▶ │ 按模型分桶的日/累计    │
│ 余额 / 实测扣费     │  loopback │ · 按价目表计价        │      │ tokcor-pricing.json   │
└────────────────────┘  only     │ · 读账户余额          │      │ tokcor-balance.json   │
                                  └──────────────────────┘      └───────────────────────┘
                                             ▲
                                  pricing-sync.mjs（每天 2 次）
                                             │
                                  官方定价页（中文页为准）
```

- **服务端**（`package/lib/index.js`）：订阅 `sessionProjections` 的 `tokenUsage` 投影变化，把**增量**折叠进按模型分桶的账本（schema v2）；只注册一个 **loopback-only 的 GET 路由**。
- **客户端**（`package/lib/client.js`）：挂在 `shell.overlay` 槽位的角标，60 秒刷新一次，可拖动，位置记在 localStorage。
- **价目表同步**（`pricing-sync.mjs`）：抓官方中文页（人民币）与英文页（美元）做交叉校验；任何一步解析不完整就**拒绝覆盖**旧表，宁可显示略旧的真价，也不写错价。
- **账本**（`~/.dsh/tokcor-ledger.json`）：按模型分桶，所以「今日花费 = Σ 各模型官方单价 × 该模型实际用量」成立。

## 安装

前置：已安装 DeepSeek Harness、Node.js ≥ 20。

```bash
git clone https://github.com/wyqqjj-dot/dsh-tokcor.git
cd dsh-tokcor

node pricing-sync.mjs     # 抓一次官方价目表（写 ~/.dsh/tokcor-pricing.json）
./install.sh              # 装进 desktop / web 两个 profile，并注册依赖与 bundle
./install-launchd.sh      # 可选：每天 09:05 / 21:05 自动同步官方定价（macOS）
```

然后**重启 DSH**（客户端 bundle 会随页面刷新，但 Host 半边的模块有 ESM 缓存，必须重启进程）。

角标出现在右下角，按住即可拖动。

### 只装一个 profile

```bash
PROFILES=web ./install.sh
```

### 卸载

```bash
./install-launchd.sh --uninstall
# 从 profile 的 package.json 里删掉 dsh-tokcor 依赖与 bundles 条目，然后重启 DSH
```

## 配置

| 环境变量 | 默认 | 作用 |
|---|---|---|
| `DSH_HOME` | `~/.dsh` | 账本 / 价目表 / 余额采样的存放根目录 |
| `PROFILES` | `desktop web` | `install.sh` 要装进哪些 profile |
| `TOKCOR_BACKUP_ROOT` | `$DSH_HOME/tokcor-backups` | 覆盖安装前的备份目录 |
| `TOKCOR_PROXY` | 无 | 直连抓不到官方文档时才需要，例如 `http://127.0.0.1:7897` |
| `TOKCOR_PORT` | 无（必填） | `verify-live.sh` 验收用：DSH Web 的端口 |
| `TOKCOR_PRICING` | 无 | 测试用的价目表路径（默认用本机真实价目表，没有则用内置快照） |

**法定节假日需要你自己填**：官方只给规则、不给日历，所以请在 `~/.dsh/tokcor-pricing.json` 的 `peak.holidays` 里补 `["2026-10-01", ...]` —— 同步时不会覆盖这个字段。不填的话，节假日当天会按高峰价算（高估 1 倍）。

## 数据与隐私

| 文件 | 内容 |
|---|---|
| `$DSH_HOME/tokcor-ledger.json` | 日/累计 token 账本，按模型分桶 |
| `$DSH_HOME/tokcor-pricing.json` | 官方价目表（`.prev.json` 为上一版，可回滚） |
| `$DSH_HOME/tokcor-balance.json` | 余额采样，最多 720 条，用于「实测扣费」 |

- 接口只接受 **本机 loopback** 调用：非 GET 返回 405，非本机返回 403。
- API Key 不落盘、不回传：服务端通过 DSH 的 `credentials` 服务在内存里取，只用于请求官方 `/user/balance`。
- 没有遥测、没有外发请求（除了两处官方地址：定价页与余额接口）。

## 测试

```bash
./run-tests.sh                # 离线全套：计价数学 / 客户端取数 / 服务端全链路
./run-tests.sh --with-network # 先联网同步一次官方定价，再跑
TOKCOR_PORT=58061 ./verify-live.sh   # 重启后验收「新代码真的在跑」
```

三个测试各自独立，全部离线可跑（用 `test/fixtures/pricing.json` 兜底）：

- `test/selftest.mjs` —— 计价数学、模型别名收敛、高峰时段边界（左闭右开）。
- `test/client-test.mjs` —— 用极简 React 替身跑真实组件，断言官方会话快照形状下能算出数字。
- `test/host-test.mjs` —— 用假 `ctx` 复刻 `sessions/sessionProjections/webServer/credentials`，真跑 `apply()` 与路由，含越权与降级用例。

## 已知取舍

- **依赖 DSH 内部接口**（`sessionProjections`、`webServer`、`credentials`、`slots`）。DSH 升级后可能失效，需要跟着改。
- **同一会话中途换模型**：账本按「记账那一刻的模型」归属增量。整段只用同一个模型时无误差；中途切换时，切换前的增量会记到新模型上。
- **实测扣费只是校准**：余额还可能被其他客户端消耗，或当天有充值（会标注）。
- **节假日清单**：见上面的配置一节。

## 目录结构

```
dsh-tokcor/
├── package/                  ← npm 包本体（服务端 + 客户端 + 类型）
├── pricing-sync.mjs          ← 官方定价同步（联网）
├── install.sh                ← 装进 profile（备份 + 一致性校验 + 注册 bundle）
├── install-launchd.sh        ← 每天自动同步定价（macOS）
├── verify-live.sh            ← 重启后验收
├── run-tests.sh              ← 一键自测
├── launchd/                  ← LaunchAgent 模板
└── test/                     ← 三个测试 + 价目表快照
```

## License

MIT
