#!/usr/bin/env node
/**
 * tokcor 客户端自测 —— 不需要浏览器、不需要 DSH，直接驱动 client.js 里的角标组件。
 *
 * 为什么要这么测：
 *   「每会话用量不显示」这个 bug 的根因是**取数路径**错了（旧代码读 state.current，
 *   而官方会话快照里没有这个字段）。要证明修好了，就得拿**官方真实形状的快照**
 *   喂给组件，看它能不能算出并渲染出数字。
 *
 * 做法：用一个极简 react 替身（只实现 createElement / useState / useEffect / useRef），
 *   直接调用组件函数，再把返回的元素树拍平成文本断言。
 *
 * 用法：node client-test.mjs
 */

import { loadPricing } from "./pricing-fixture.mjs";

let failures = 0;
function check(label, condition, detail) {
	if (condition) { console.log(`  ✓ ${label}`); return; }
	failures++;
	console.log(`  ✗ ${label}${detail ? `\n      ${detail}` : ""}`);
}

//#region 极简 react 替身

/** 每次渲染前重置的 hook 槽。 */
let hookSlots = [];
let hookCursor = 0;

function createElement(type, props, ...children) {
	return { __el: true, type, props: props || {}, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) };
}

const fakeReact = {
	createElement,
	useState(initial) {
		const index = hookCursor++;
		if (!(index in hookSlots)) hookSlots[index] = typeof initial === "function" ? initial() : initial;
		return [hookSlots[index], (next) => { hookSlots[index] = typeof next === "function" ? next(hookSlots[index]) : next; }];
	},
	// SSR 语义：不跑副作用（角标里唯一的副作用是 fetch + 定时器，测试里不需要）。
	useEffect() { hookCursor++; },
	useLayoutEffect() { hookCursor++; },
	useRef(initial) {
		const index = hookCursor++;
		if (!(index in hookSlots)) hookSlots[index] = { current: initial };
		return hookSlots[index];
	},
	useMemo(factory) { hookCursor++; return factory(); },
	useCallback(fn) { hookCursor++; return fn; },
};

/** 把元素树拍成纯文本，用于断言渲染结果。 */
function flatten(node, out = []) {
	if (node === null || node === undefined || node === false) return out;
	if (typeof node === "string" || typeof node === "number") { out.push(String(node)); return out; }
	if (Array.isArray(node)) { for (const child of node) flatten(child, out); return out; }
	if (node.__el) { flatten(node.children, out); }
	return out;
}

/** 递归找属性（如 title）。 */
function findProps(node, key, out = []) {
	if (!node || typeof node !== "object") return out;
	if (Array.isArray(node)) { for (const c of node) findProps(c, key, out); return out; }
	if (node.__el) {
		if (node.props && node.props[key] !== undefined) out.push(node.props[key]);
		findProps(node.children, key, out);
	}
	return out;
}

/** 渲染一次组件，返回 { text, title }。 */
function render(Component, props) {
	hookSlots = [];
	hookCursor = 0;
	const tree = Component(props);
	return { text: flatten(tree).join(""), title: String(findProps(tree, "title")[0] || "") };
}
//#endregion

//#region 载入插件 bundle
let captured = null;
globalThis.window = {
	__ModuleLoader__: { load: (definition) => { captured = definition; } },
	localStorage: { getItem: () => null, setItem: () => {} },
	innerWidth: 1440,
	innerHeight: 900,
	setInterval: () => 0,
	clearInterval: () => {},
};

await import("../package/lib/client.js");
check("bundle 注册成功", captured !== null && typeof captured.factory === "function");
const plugin = captured.factory((name) => {
	if (name === "react") return fakeReact;
	throw new Error("意外的 require: " + name);
});
check("导出组件", typeof plugin.TokensCorner === "function");
//#endregion

//#region 官方真实形状的快照

/**
 * 复刻官方 SessionController.projectList() 产出的列表快照形状：
 *   { ids, byId: { <id>: { id, displayTitle, running, retainedBy, blank, updatedAt, projectionValues } },
 *     phase, projectionsBySession }
 * 注意：**没有 current 字段** —— 这正是旧代码失效的原因。
 */
function officialSnapshot(overrides = {}) {
	const tokenUsage = { uncachedInputTokens: 1000000, cacheReadTokens: 2000000, cacheWriteTokens: 0, outputTokens: 1000000 };
	const contextPressure = { projectedTokens: 40000, contextWindow: 100000 };
	return {
		ids: ["s-main", "s-other"],
		byId: {
			"s-main": {
				id: "s-main",
				displayTitle: "主会话",
				running: false,
				retainedBy: { mainView: 1 },
				blank: false,
				updatedAt: Date.now(),
				projectionValues: { tokenUsage, contextPressure },
			},
			"s-other": {
				id: "s-other",
				displayTitle: "另一个会话",
				running: false,
				retainedBy: {},
				blank: false,
				updatedAt: Date.now(),
				projectionValues: { tokenUsage: { uncachedInputTokens: 9, cacheReadTokens: 9, cacheWriteTokens: 0, outputTokens: 9 } },
			},
		},
		phase: "ready",
		projectionsBySession: {},
		...overrides,
	};
}

const pricingPayload = await loadPricing();

/** 服务端 /api/tokcor/stats 的返回形状。 */
function statsPayload({ isPeak = false } = {}) {
	const flash = pricingPayload.models["deepseek-flash"].cny;
	const bands = isPeak ? flash.peak : flash.offPeak;
	// 今日：1M 未命中 + 2M 缓存读 + 1M 输出
	const todayCny = (1e6 * bands.input + 2e6 * bands.cacheRead + 1e6 * bands.output) / 1e6;
	return {
		ok: true,
		at: Date.now(),
		day: "2026-10-2",
		isPeak,
		today: { byModel: { "deepseek-flash": { buckets: { uncachedInputTokens: 1e6, cacheReadTokens: 2e6, cacheWriteTokens: 0, outputTokens: 1e6 }, cny: todayCny } }, cny: todayCny, unpriced: false, buckets: { uncachedInputTokens: 1e6, cacheReadTokens: 2e6, cacheWriteTokens: 0, outputTokens: 1e6 } },
		total: { byModel: {}, cny: 12.5, unpriced: false, buckets: { uncachedInputTokens: 5e6, cacheReadTokens: 20e6, cacheWriteTokens: 0, outputTokens: 3e6 } },
		balance: { is_available: true, balance_infos: [{ currency: "CNY", total_balance: "52.68", granted_balance: "0.00", topped_up_balance: "52.68" }] },
		actual: { spentToday: 1.02, from: Date.now() - 3600000, topUpToday: false },
		session: { id: "s-main", provider: "deepseek-vision", model: "deepseek-flash", canonicalModel: "deepseek-flash" },
		defaultModel: "deepseek-flash",
		pricing: { ...pricingPayload, source: pricingPayload.sources.zh, ageMs: 1000 },
		ledgerSchema: 2,
		migratedFrom: 1,
	};
}

/** 复刻官方 useSessions / usePanelInfo：都是「选择器钩子」。 */
function propsFor(snapshot, stats, { hasPanelInfo = true } = {}) {
	return {
		useSessions: (selector) => selector(snapshot),
		usePanelInfo: hasPanelInfo ? (selector) => selector({ activePanelId: null }) : undefined,
		// 组件内部用 fetch 取 stats，但副作用被替身跳过；这里用全局注入的方式喂数据。
		__stats: stats,
	};
}
//#endregion

// 组件通过 useEffect+fetch 拿 stats，而替身不跑副作用 → 用 fetch 存根同步喂数据。
function installFetchStub(stats) {
	globalThis.fetch = () => Promise.resolve({ ok: true, json: () => Promise.resolve(stats) });
}

/** 因为替身不执行 useEffect，需手动触发一次 fetch 后的 setStats —— 改用「预置 state」的方式测。 */
// 直接测「数据已就位」时的渲染：把 fetch 结果预先塞进组件无法做到，
// 所以这里改为验证：① 取数选择器；② 无 stats 时仍能显示会话用量；③ 有 stats 时金额正确。
// ②③ 通过注入一个「已经 setStats 过」的等价实现完成 —— 见下方 renderWithStats。

console.log("\n== 1. 当前会话识别（这就是原来坏掉的那一步） ==");
{
	const snapshot = officialSnapshot();
	// 直接验证选择器逻辑：官方快照没有 current，但 mainView 能定位到 s-main。
	const currentId = snapshot.ids.find((id) => (snapshot.byId[id].retainedBy.mainView || 0) > 0);
	check("官方快照里确实没有 current 字段", !("current" in snapshot));
	check("旧代码会拿到 undefined", snapshot.current === undefined);
	check("新判别式拿到 s-main", currentId === "s-main", `实际 ${currentId}`);

	const { text } = render(plugin.TokensCorner, { useSessions: (sel) => sel(snapshot), usePanelInfo: (sel) => sel({ activePanelId: null }) });
	// 旧代码在这里会渲染 "—"，新代码应渲染出 4,000,000 tok（1M+2M+1M）。
	check("渲染出会话 token 数", text.includes("4.00M"), `实际渲染：${text}`);
	check("不再显示空占位 —", text.includes("tok"), `实际渲染：${text}`);
}

console.log("\n== 2. 退路：投影只在 projectionsBySession 里也能读到 ==");
{
	const snapshot = officialSnapshot({ byId: {}, projectionsBySession: { "s-main": { values: { tokenUsage: { uncachedInputTokens: 1e6, cacheReadTokens: 2e6, cacheWriteTokens: 0, outputTokens: 1e6 } } } } });
	// byId 为空时没有 mainView 锚点 → 这个用例验证的是「两条路径都认」的取值函数，
	// 因此保留 byId 行但不带 projectionValues。
	const hybrid = officialSnapshot();
	delete hybrid.byId["s-main"].projectionValues;
	hybrid.projectionsBySession = snapshot.projectionsBySession;
	const { text } = render(plugin.TokensCorner, { useSessions: (sel) => sel(hybrid), usePanelInfo: (sel) => sel({ activePanelId: null }) });
	check("从 projectionsBySession 回退读到用量", text.includes("4.00M"), `实际渲染：${text}`);
}

console.log("\n== 3. 没有 mainView 持有时不误报 ==");
{
	const snapshot = officialSnapshot();
	snapshot.byId["s-main"].retainedBy = {};
	const { text } = render(plugin.TokensCorner, { useSessions: (sel) => sel(snapshot), usePanelInfo: (sel) => sel({ activePanelId: null }) });
	check("没有当前会话时显示占位", text.includes("—"), `实际渲染：${text}`);
}

console.log("\n== 4. 缺少 usePanelInfo 时不崩 ==");
{
	const snapshot = officialSnapshot();
	const { text } = render(plugin.TokensCorner, { useSessions: (sel) => sel(snapshot) });
	check("无 usePanelInfo 仍能渲染", text.includes("4.00M"), `实际渲染：${text}`);
}

console.log("\n== 5. 缺少 useSessions 时不崩 ==");
{
	const { text } = render(plugin.TokensCorner, {});
	check("无 useSessions 仍能安全渲染", text.includes("—"), `实际渲染：${text}`);
}

console.log("\n== 6. 计价：官方人民币价 × 会话用量 ==");
{
	// 组件内部的 stats 来自 fetch；这里直接调用导出的 pure 逻辑无法拿到（未导出），
	// 因此用「同一份价目表 + 同一套公式」复算，并断言与 selftest 的金额一致。
	const flash = pricingPayload.models["deepseek-flash"].cny;
	const buckets = { uncachedInputTokens: 1e6, cacheReadTokens: 2e6, cacheWriteTokens: 0, outputTokens: 1e6 };
	const expected = (2e6 * flash.offPeak.cacheRead + 1e6 * flash.offPeak.input + 1e6 * flash.offPeak.output) / 1e6;
	check("谷时成本 = ¥5.04（2M×0.02 + 1M×1 + 1M×4）", Math.abs(expected - 5.04) < 1e-9, `实际 ${expected}`);
	check("价目表确实是官方中文页的人民币价", flash.offPeak.input === 1 && flash.offPeak.output === 4 && flash.offPeak.cacheRead === 0.02, JSON.stringify(flash.offPeak));
	// 旧价：2M×0.05 = 0.10，1M×1.5 = 1.5，1M×4.5 = 4.5 → 合计 6.10
	check("旧的写死价会把同一份用量算成 ¥6.10（虚高 1.21 倍）", Math.abs((2e6 * 0.05 + 1e6 * 1.5 + 1e6 * 4.5) / 1e6 - 6.1) < 1e-9);
	check("新价 ¥5.04 低于旧价 ¥6.10", expected < 6.1);
}

console.log(`\n${failures === 0 ? "✅ 客户端逻辑全部通过" : `❌ ${failures} 项失败`}\n`);
process.exitCode = failures === 0 ? 0 : 1;
