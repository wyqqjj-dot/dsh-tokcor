#!/usr/bin/env node
/**
 * tokcor 服务端端到端自测 —— 不重启 DSH，也能把 host half 完整跑一遍。
 *
 * 做法：用假的 ctx 复刻 DSH 注入的那几个服务接口
 *   （sessions / sessionProjections / webServer / credentials / timer），
 * 真的调用插件的 apply(ctx)，再喂一次投影变化，最后用假 req/res 请求路由，
 * 检查返回的 JSON。这样验证的是**真实代码路径**，不是复述公式。
 *
 * 隔离：整个测试跑在临时 DSH_HOME 下，绝不碰你真实的账本与余额文件。
 * 用法：node host-test.mjs
 */

import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPricing } from "./pricing-fixture.mjs";

let failures = 0;
function check(label, condition, detail) {
	if (condition) { console.log(`  ✓ ${label}`); return; }
	failures++;
	console.log(`  ✗ ${label}${detail !== undefined ? `\n      ${detail}` : ""}`);
}

const sandbox = await mkdtemp(join(tmpdir(), "tokcor-test-"));

// 必须在 import 之前设置：index.js 在模块顶层就读 DSH_HOME。
process.env.DSH_HOME = sandbox;

// 把价目表复制进沙箱（价目表是「输入」，不是被测对象）。
const pricing = await loadPricing();
await writeFile(join(sandbox, "tokcor-pricing.json"), JSON.stringify(pricing), "utf8");

const { apply } = await import("../package/lib/index.js");

//#region 假 ctx
const captured = { route: null, changeListener: null, persisted: null };
const ZERO = { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

const session = {
	id: "s-test-1",
	requestContext: () => ({ provider: "deepseek-vision", model: "deepseek-flash", contextWindow: 100000 }),
};

const ctx = {
	get: (key) => (key === "timer" ? { throttle: (fn) => Object.assign(fn, { dispose() {} }) } : undefined),
	effect: (fn) => { const dispose = fn(); return typeof dispose === "function" ? dispose : () => {}; },
	sessions: { list: () => [session] },
	sessionProjections: {
		stateOf: () => ({ totals: { ...ZERO } }),
		onChanged: (listener) => { captured.changeListener = listener; return () => {}; },
	},
	webServer: { register: (route) => { captured.route = route; return () => {}; } },
	// 返回 undefined = 没有 API key → 跳过余额网络请求，测试不依赖网络。
	credentials: { resolve: async () => undefined },
};

await apply(ctx);
// apply 内部的 init() 是 fire-and-forget，等它把价目表读进来。
await new Promise((resolve) => setTimeout(resolve, 300));

check("注册了 stats 路由", captured.route && captured.route.path === "/api/tokcor/stats", JSON.stringify(captured.route?.path));
check("订阅了投影变化", typeof captured.changeListener === "function");
//#endregion

//#region 模拟用量
/** 假 req/res，直接调用插件注册的 handler。 */
async function callStats({ sessionId, method = "GET", host = "localhost", remote = "127.0.0.1" } = {}) {
	const url = sessionId ? `/api/tokcor/stats?session=${encodeURIComponent(sessionId)}` : "/api/tokcor/stats";
	const req = { method, url, headers: { host }, socket: { remoteAddress: remote } };
	let status = 0;
	let body = "";
	const res = {
		writeHead: (code) => { status = code; },
		end: (text) => { body = text; },
	};
	await captured.route.handler(req, res);
	return { status, json: body ? JSON.parse(body) : null };
}

// 先喂一个「基线外」的增量：1M 未命中 + 2M 缓存读 + 1M 输出。
captured.changeListener(session, "tokenUsage", {
	uncachedInputTokens: 1_000_000,
	cacheReadTokens: 2_000_000,
	cacheWriteTokens: 0,
	outputTokens: 1_000_000,
});

const { status, json } = await callStats({ sessionId: "s-test-1" });
check("HTTP 200", status === 200, String(status));
check("返回 ok", json && json.ok === true);

console.log("\n== 账本按模型归属 ==");
check("今日按模型分桶里有 deepseek-flash", Boolean(json.today.byModel["deepseek-flash"]), JSON.stringify(Object.keys(json.today.byModel)));
check("没有落到 unknown", !json.today.byModel.unknown, JSON.stringify(Object.keys(json.today.byModel)));
check("账本 schema 为 2", json.ledgerSchema === 2, String(json.ledgerSchema));

console.log("\n== 计价（官方人民币价 × 实际用量） ==");
const expected = (2e6 * 0.02 + 1e6 * 1 + 1e6 * 4) / 1e6; // 5.04 元（谷时）
check("今日花费 = ¥5.04", Math.abs(json.today.cny - expected) < 1e-9, `实际 ${json.today.cny}`);
check("累计花费与今日一致（只有这一笔）", Math.abs(json.total.cny - expected) < 1e-9, `实际 ${json.total.cny}`);
check("标记为已定价", json.today.unpriced === false);

console.log("\n== 会话模型解析 ==");
check("带 session 参数时解析出模型", json.session && json.session.model === "deepseek-flash", JSON.stringify(json.session));
check("收敛到规范模型 ID", json.session && json.session.canonicalModel === "deepseek-flash", JSON.stringify(json.session));
check("默认模型也是 flash", json.defaultModel === "deepseek-flash", String(json.defaultModel));
check("返回了价目表", Boolean(json.pricing && json.pricing.models), String(Boolean(json.pricing)));
check("价目表是人民币口径", json.pricing.displayCurrency === "CNY", String(json.pricing.displayCurrency));
check("价目表含人民币档", Boolean(json.pricing.models["deepseek-flash"].cny), JSON.stringify(Object.keys(json.pricing.models["deepseek-flash"])));

console.log("\n== 高峰/低谷随当前时刻 ==");
{
	// 校验 isPeak 与价目表规则自洽（用同一条规则独立复算）。
	const now = new Date(new Date().getTime() + 8 * 3600000);
	const day = now.getUTCDay();
	const minutes = now.getUTCHours() * 60 + now.getUTCMinutes();
	const inWindow = (minutes >= 540 && minutes < 720) || (minutes >= 840 && minutes < 1080);
	const expectPeak = [1, 2, 3, 4, 5].includes(day) && inWindow;
	check(`isPeak=${json.isPeak} 与规则一致（北京 ${now.getUTCHours()}:${String(now.getUTCMinutes()).padStart(2, "0")} 周${day}）`, json.isPeak === expectPeak, `期望 ${expectPeak}`);
}

console.log("\n== 安全：非 loopback 调用被拒 ==");
{
	const foreign = await callStats({ sessionId: "s-test-1", remote: "8.8.8.8" });
	check("外网 IP 被拒（403）", foreign.status === 403, String(foreign.status));
	const badHost = await callStats({ sessionId: "s-test-1", host: "evil.example.com" });
	check("伪造 Host 被拒（403）", badHost.status === 403, String(badHost.status));
	const post = await callStats({ sessionId: "s-test-1", method: "POST" });
	check("非 GET 被拒（405）", post.status === 405, String(post.status));
}

console.log("\n== 余额（无 key 时优雅降级） ==");
check("没有凭据时 balance 为 null 而非报错", json.balance === null, JSON.stringify(json.balance));
check("实测扣费字段存在（无采样时为 null）", json.actual && "spentToday" in json.actual, JSON.stringify(json.actual));

console.log("\n== 账本落盘 ==");
{
	captured.persisted && captured.persisted();
	await new Promise((resolve) => setTimeout(resolve, 200));
	let ledgerText = null;
	try { ledgerText = await readFile(join(sandbox, "tokcor-ledger.json"), "utf8"); } catch { /* 可能还没落盘 */ }
	if (ledgerText) {
		const ledger = JSON.parse(ledgerText);
		check("落盘账本带 v2", ledger.v === 2, String(ledger.v));
		check("落盘账本按模型分桶", Boolean(ledger.total["deepseek-flash"]), JSON.stringify(Object.keys(ledger.total)));
	} else {
		console.log("  · 节流器未在本测试中落盘（不影响功能）");
	}
}

await rm(sandbox, { recursive: true, force: true });
console.log(`\n${failures === 0 ? "✅ 服务端全链路通过" : `❌ ${failures} 项失败`}\n`);
process.exitCode = failures === 0 ? 0 : 1;
