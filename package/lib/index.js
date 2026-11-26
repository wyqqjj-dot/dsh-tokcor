import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

/**
 * dsh-tokcor — host half.
 *
 * 三件事：
 *  1. 把每个会话的 tokenUsage 投影增量折叠成「按模型分桶」的日/累计账本（schema v2）；
 *  2. 读 pricing-sync.mjs 抓下来的官方价目表（$DSH_HOME/tokcor-pricing.json），
 *     按会话实际使用的模型与该时刻的高峰/空闲时段算出人民币花费；
 *  3. 把 DeepSeek 账户余额与「余额实测降幅」一并暴露给角标，用来校准估算值。
 *
 * 只注册一个 loopback-only 的 GET 路由，绝不对外。
 */

/** Stable Cordis plugin name. */
const name = "dsh-tokcor";

/** Services required before this plugin activates. */
const inject = ["webServer", "credentials", "sessions", "sessionProjections"];

const STATS_PATH = "/api/tokcor/stats";

const DSH_HOME = process.env.DSH_HOME || join(homedir(), ".dsh");
const LEDGER_FILE = join(DSH_HOME, "tokcor-ledger.json");
const PRICING_FILE = join(DSH_HOME, "tokcor-pricing.json");
const BALANCE_FILE = join(DSH_HOME, "tokcor-balance.json");

const ZERO = { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
const LEDGER_SCHEMA = 2;
/** v1 账本只有裸桶、没有模型维度；历史上这台机器只跑过 deepseek-flash，据此归属并留痕。 */
const LEGACY_MODEL = "deepseek-flash";
/** 余额采样保留上限，防止文件无限增长。 */
const BALANCE_SAMPLES_MAX = 720;
/** 余额接口缓存时长，避免角标每分钟都去打一次官方接口。 */
const BALANCE_TTL_MS = 30000;

function addBuckets(a, b) {
	return {
		uncachedInputTokens: a.uncachedInputTokens + (b.uncachedInputTokens || 0),
		outputTokens: a.outputTokens + (b.outputTokens || 0),
		cacheReadTokens: a.cacheReadTokens + (b.cacheReadTokens || 0),
		cacheWriteTokens: a.cacheWriteTokens + (b.cacheWriteTokens || 0),
	};
}

function sumBuckets(x) {
	const v = readBuckets(x);
	return v.uncachedInputTokens + v.outputTokens + v.cacheReadTokens + v.cacheWriteTokens;
}

function readBuckets(v) {
	return {
		uncachedInputTokens: (v && v.uncachedInputTokens) || 0,
		outputTokens: (v && v.outputTokens) || 0,
		cacheReadTokens: (v && v.cacheReadTokens) || 0,
		cacheWriteTokens: (v && v.cacheWriteTokens) || 0,
	};
}

function dayKey(at = Date.now()) {
	const d = new Date(at);
	return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

//#region 价目表

/** 价目表模块级缓存，按 mtime 失效重读（pricing-sync 每日更新后角标自动跟上）。 */
const pricingCache = { value: null, mtimeMs: 0, loadedAt: 0 };

/**
 * 读取官方价目表；文件不存在或损坏时返回 null，调用方必须能容忍。
 * @returns {Promise<object|null>}
 */
async function loadPricing() {
	try {
		const info = await stat(PRICING_FILE);
		if (pricingCache.value && pricingCache.mtimeMs === info.mtimeMs) return pricingCache.value;
		const parsed = JSON.parse(await readFile(PRICING_FILE, "utf8"));
		if (!parsed || typeof parsed.models !== "object") return pricingCache.value;
		pricingCache.value = parsed;
		pricingCache.mtimeMs = info.mtimeMs;
		pricingCache.loadedAt = Date.now();
		return parsed;
	} catch {
		return pricingCache.value;
	}
}

/**
 * 把模型别名收敛到价目表里的规范模型 ID。
 * 例：deepseek-v4-flash（已退役）→ deepseek-flash，官方说明两者同价。
 * @param {object|null} pricing
 * @param {string|undefined} model
 */
function canonicalModel(pricing, model) {
	if (!model) return null;
	const models = pricing?.models || {};
	if (models[model]) return model;
	for (const [id, entry] of Object.entries(models)) {
		if (Array.isArray(entry.aliases) && entry.aliases.includes(model)) return id;
	}
	return null;
}

function toMinutes(hhmm) {
	const [h, m] = String(hhmm).split(":");
	return Number(h) * 60 + Number(m);
}

/**
 * 判断某一时刻是否处于高峰时段（高峰价 = 空闲价的 2 倍）。
 * 时区/窗口/星期全部来自价目表，只有法定节假日需要外部清单。
 * @param {object|null} pricing
 * @param {number} atMs
 */
function isPeakAt(pricing, atMs) {
	const peak = pricing?.peak;
	if (!peak || !Array.isArray(peak.windows) || peak.windows.length === 0) return false;

	const offsetHours = peak.timezone === "Asia/Shanghai" ? 8 : 0;
	const local = new Date(atMs + offsetHours * 3600000);
	const days = Array.isArray(peak.days) && peak.days.length ? peak.days : [1, 2, 3, 4, 5];
	if (!days.includes(local.getUTCDay())) return false;

	// 法定节假日清单（可选）：形如 ["2026-10-01", ...]，按北京时间日期比对。
	if (Array.isArray(peak.holidays) && peak.holidays.length) {
		const y = local.getUTCFullYear();
		const mo = String(local.getUTCMonth() + 1).padStart(2, "0");
		const d = String(local.getUTCDate()).padStart(2, "0");
		if (peak.holidays.includes(`${y}-${mo}-${d}`)) return false;
	}

	const minutes = local.getUTCHours() * 60 + local.getUTCMinutes();
	return peak.windows.some(([from, to]) => minutes >= toMinutes(from) && minutes < toMinutes(to));
}

/**
 * 用官方价目表给一组 token 桶定价。
 * cacheRead 走缓存命中价；未命中输入与缓存写都按输入价；输出单独计价。
 *
 * 签名与客户端里的同名函数保持一致：(buckets, bands, isPeak)，便于自测直接对照。
 * @param {object} buckets 四个 token 桶
 * @param {object|null} bands 价目表里的**币种档位对象**，形如 { offPeak:{cacheRead,input,output}, peak:{...} }
 * @param {boolean} isPeak 是否处于高峰时段
 * @returns {number|null} 该币种金额；无价目表时返回 null（绝不编造）
 */
function priceBuckets(buckets, bands, isPeak) {
	if (!bands) return null;
	const band = (isPeak ? bands.peak : bands.offPeak) || bands.offPeak;
	if (!band) return null;
	const b = readBuckets(buckets);
	return (
		(b.cacheReadTokens * band.cacheRead) / 1e6 +
		((b.uncachedInputTokens + b.cacheWriteTokens) * band.input) / 1e6 +
		(b.outputTokens * band.output) / 1e6
	);
}

/**
 * 从价目表的模型条目里挑出与账户余额同币种的那一档，避免二次汇率误差。
 * @param {object|null} entry 形如 { cny:{...}, usd:{...} }
 * @param {string} currency 期望币种
 */
function bandsFor(entry, currency = "CNY") {
	if (!entry) return null;
	if (currency === "USD") return entry.usd || entry.cny || null;
	return entry.cny || entry.usd || null;
}

/**
 * 给「按模型分桶」的账本整体定价。
 * @returns {{cny:number|null, byModel:Record<string,{buckets:object,cny:number|null}>}}
 */
function priceLedger(byModel, pricing, atMs) {
	const out = {};
	let totalCny = 0;
	let pricedAny = false;
	let unpriced = false;
	const peak = isPeakAt(pricing, atMs);
	const currency = pricing?.displayCurrency || "CNY";
	for (const [model, buckets] of Object.entries(byModel || {})) {
		const entry = pricing?.models?.[canonicalModel(pricing, model) || model] || null;
		const cny = priceBuckets(buckets, bandsFor(entry, currency), peak);
		out[model] = { buckets: readBuckets(buckets), cny };
		if (cny === null) unpriced = true;
		else { totalCny += cny; pricedAny = true; }
	}
	return { cny: pricedAny ? totalCny : null, byModel: out, unpriced };
}

function emptyByModel() {
	return {};
}

function mergeBuckets(byModel, model, delta) {
	const key = model || "unknown";
	byModel[key] = addBuckets(byModel[key] || { ...ZERO }, delta);
	return byModel;
}
//#endregion

//#region 账本

const ledger = {
	daily: {},
	total: {},
	perSession: new Map(),
	persistTimer: null,
	migratedFrom: null,
};

function ledgerPayload() {
	return { v: LEDGER_SCHEMA, daily: ledger.daily, total: ledger.total, migratedFrom: ledger.migratedFrom };
}

/** v1（裸桶）→ v2（按模型分桶）；只在首次读到时迁移一次。 */
function migrateLedger(parsed) {
	if (!parsed) return;
	if (parsed.v >= LEDGER_SCHEMA) {
		if (parsed.daily && typeof parsed.daily === "object") ledger.daily = parsed.daily;
		if (parsed.total && typeof parsed.total === "object") ledger.total = parsed.total;
		ledger.migratedFrom = parsed.migratedFrom || null;
		return;
	}
	// v1：daily[day] 是裸桶，total 是裸桶。归属到 LEGACY_MODEL 并留痕。
	const legacyDaily = parsed.daily && typeof parsed.daily === "object" ? parsed.daily : {};
	for (const [day, buckets] of Object.entries(legacyDaily)) {
		if (buckets && typeof buckets === "object" && !buckets.uncachedInputTokens && !buckets.outputTokens) continue;
		ledger.daily[day] = { [LEGACY_MODEL]: readBuckets(buckets) };
	}
	ledger.total = parsed.total ? { [LEGACY_MODEL]: readBuckets(parsed.total) } : {};
	ledger.migratedFrom = 1;
}
//#endregion

//#region HTTP 工具

function isLoopbackAddress(address) {
	if (typeof address !== "string") return false;
	const a = address.toLowerCase();
	if (a === "::1") return true;
	const ipv4 = a.startsWith("::ffff:") ? a.slice(7) : a;
	const octets = ipv4.split(".");
	return octets.length === 4 && octets[0] === "127"
		&& octets.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

function hostNameOf(value) {
	if (typeof value !== "string") return null;
	const host = value.trim().toLowerCase();
	const end = host.indexOf(":");
	return (end === -1 ? host : host.slice(0, end)).replace(/^\[|\]$/g, "");
}

function isLoopbackHostHeader(req) {
	const host = hostNameOf(req.headers?.host);
	return host === "localhost" || isLoopbackAddress(host);
}

function json(res, status, value) {
	const body = JSON.stringify(value);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"cache-control": "no-cache",
	});
	res.end(body);
}

/** Refuse non-loopback callers and non-GET methods before any work. */
function rejectForeignCaller(req, res) {
	if (req.method !== "GET") {
		json(res, 405, { ok: false, error: "method-not-allowed" });
		return true;
	}
	const peer = req.socket?.remoteAddress;
	if (isLoopbackAddress(peer) && isLoopbackHostHeader(req)) return false;
	json(res, 403, { ok: false, error: "forbidden" });
	return true;
}
//#endregion

//#region 余额与校准

const balanceCache = { value: null, at: 0 };
const balanceLog = { samples: [], loaded: false };

async function loadBalanceLog() {
	if (balanceLog.loaded) return;
	balanceLog.loaded = true;
	try {
		const parsed = JSON.parse(await readFile(BALANCE_FILE, "utf8"));
		if (Array.isArray(parsed?.samples)) balanceLog.samples = parsed.samples.slice(-BALANCE_SAMPLES_MAX);
	} catch {
		// 首次运行没有文件，正常。
	}
}

function persistBalanceLog() {
	const payload = JSON.stringify({ samples: balanceLog.samples.slice(-BALANCE_SAMPLES_MAX) });
	writeFile(BALANCE_FILE, payload, "utf8").catch(() => {});
}

/**
 * 记录一次余额采样。余额下降即真实扣费；上涨说明充值，重置当日基线。
 */
function recordBalance(value, currency, at) {
	if (typeof value !== "number" || !Number.isFinite(value)) return;
	const last = balanceLog.samples[balanceLog.samples.length - 1];
	if (last && last.v === value && last.cur === currency) return;
	balanceLog.samples.push({ t: at, v: value, cur: currency });
	if (balanceLog.samples.length > BALANCE_SAMPLES_MAX) {
		balanceLog.samples = balanceLog.samples.slice(-BALANCE_SAMPLES_MAX);
	}
	persistBalanceLog();
}

/**
 * 当日真实扣费 = 当日首次采样余额 − 当前余额（负数视为充值，报 0 并标记）。
 * @returns {{spentToday:number|null, from:number|null, topUpToday:boolean}}
 */
function actualSpendToday() {
	const samples = balanceLog.samples;
	if (samples.length === 0) return { spentToday: null, from: null, topUpToday: false };
	const startOfDay = new Date();
	startOfDay.setHours(0, 0, 0, 0);
	let today = samples.filter((s) => s.t >= startOfDay.getTime());
	// 跨零点后还没来得及采样时，退回到「最近一次采样」作为基线。
	if (today.length === 0) today = samples.slice(-1);
	const first = today[0];
	const last = today[today.length - 1];
	const delta = first.v - last.v;
	return {
		spentToday: delta > 0 ? delta : 0,
		from: first.t,
		topUpToday: delta < 0,
	};
}

/** 读 DeepSeek 账户余额；带 30s 缓存。 */
async function readBalance(ctx, at) {
	if (balanceCache.value && at - balanceCache.at < BALANCE_TTL_MS) return balanceCache.value;
	try {
		const hit = await ctx.credentials.resolve("DEEPSEEK_API_KEY");
		if (hit === undefined) return null;
		const response = await fetch("https://api.deepseek.com/user/balance", {
			headers: { authorization: `Bearer ${hit.value}`, accept: "application/json" },
			signal: AbortSignal.timeout(15000),
		});
		if (!response.ok) return null;
		const parsed = JSON.parse(await response.text());
		const info = parsed?.balance_infos?.[0];
		if (info) {
			const value = Number(info.total_balance);
			if (Number.isFinite(value)) recordBalance(value, info.currency || "CNY", at);
		}
		balanceCache.value = parsed;
		balanceCache.at = at;
		return parsed;
	} catch {
		return balanceCache.value;
	}
}
//#endregion

/** 取会话当前使用的 provider/model（官方 Session API，随模型切换自动更新）。 */
function sessionModelOf(ctx, sessionId) {
	if (!sessionId) return null;
	try {
		for (const session of ctx.sessions.list()) {
			if (String(session.id) !== String(sessionId)) continue;
			const rc = typeof session.requestContext === "function" ? session.requestContext() : undefined;
			if (rc && rc.model) return { id: String(session.id), provider: rc.provider || null, model: rc.model };
			return { id: String(session.id), provider: null, model: null };
		}
	} catch {
		// sessions 服务不可用：角标退回「按默认模型估算」。
	}
	return null;
}

async function apply(ctx) {
	let initialized = false;

	const timer = ctx.get("timer");
	if (timer) {
		ledger.persistTimer = timer.throttle(() => {
			writeFile(LEDGER_FILE, JSON.stringify(ledgerPayload()), "utf8").catch(() => {});
		}, 3000);
	}

	async function init() {
		if (initialized) return;
		initialized = true;
		try {
			await mkdir(dirname(LEDGER_FILE), { recursive: true });
			migrateLedger(JSON.parse(await readFile(LEDGER_FILE, "utf8")));
		} catch {
			// 没有账本 → 全新开始。
		}
		if (ledger.migratedFrom) ledger.persistTimer?.();
		await loadBalanceLog();
		await loadPricing();
		// 给所有已存在会话打基线，避免把历史用量重复计入。
		try {
			for (const s of ctx.sessions.list()) {
				const st = ctx.sessionProjections.stateOf(s, "tokenUsage");
				if (st && st.totals) ledger.perSession.set(String(s.id), readBuckets(st.totals));
			}
		} catch {
			// 读不到就退化为「从首次观测开始计增量」。
		}
	}
	init().catch(() => {});

	ctx.effect(() => ctx.sessionProjections.onChanged((session, key, value) => {
		if (key !== "tokenUsage") return;
		const id = String(session.id);
		const cur = readBuckets(value);
		const prev = ledger.perSession.get(id) || { ...ZERO };
		ledger.perSession.set(id, cur);
		const delta = {
			uncachedInputTokens: cur.uncachedInputTokens - prev.uncachedInputTokens,
			outputTokens: cur.outputTokens - prev.outputTokens,
			cacheReadTokens: cur.cacheReadTokens - prev.cacheReadTokens,
			cacheWriteTokens: cur.cacheWriteTokens - prev.cacheWriteTokens,
		};
		if (sumBuckets(delta) <= 0) return;

		// 归属到该会话此刻使用的模型，这样「按官方单价 × 各模型实际用量」才成立。
		const model = sessionModelOf(ctx, id)?.model || null;
		const k = dayKey();
		ledger.daily[k] = mergeBuckets(ledger.daily[k] || {}, model, delta);
		ledger.total = mergeBuckets(ledger.total, model, delta);
		if (ledger.persistTimer) ledger.persistTimer();
	}), "dsh-tokcor: ledger fold");

	ctx.effect(() => ctx.webServer.register({
		kind: "exact",
		path: STATS_PATH,
		handler: (req, res) => handleStats(ctx, req, res),
	}), "dsh-tokcor: stats route");
}

async function handleStats(ctx, req, res) {
	if (rejectForeignCaller(req, res)) return;

	const at = Date.now();
	const pricing = await loadPricing();
	const k = dayKey(at);

	// 支持 ?session=<id>：角标据此拿到「当前会话用的什么模型」。
	let requestedSession = null;
	try {
		const url = new URL(req.url || STATS_PATH, "http://localhost");
		requestedSession = url.searchParams.get("session");
	} catch {
		// 解析失败就当作没带参数。
	}

	const todayPriced = priceLedger(ledger.daily[k] || {}, pricing, at);
	const totalPriced = priceLedger(ledger.total, pricing, at);
	const balance = await readBalance(ctx, at);
	const actual = actualSpendToday();
	const session = sessionModelOf(ctx, requestedSession);
	const defaultModel = canonicalModel(pricing, session?.model) || canonicalModel(pricing, "deepseek-flash");

	json(res, 200, {
		ok: true,
		at,
		day: k,
		isPeak: isPeakAt(pricing, at),
		today: {
			byModel: todayPriced.byModel,
			cny: todayPriced.cny,
			unpriced: todayPriced.unpriced,
			buckets: Object.values(ledger.daily[k] || {}).reduce((acc, b) => addBuckets(acc, b), { ...ZERO }),
		},
		total: {
			byModel: totalPriced.byModel,
			cny: totalPriced.cny,
			unpriced: totalPriced.unpriced,
			buckets: Object.values(ledger.total || {}).reduce((acc, b) => addBuckets(acc, b), { ...ZERO }),
		},
		balance,
		actual,
		session: session ? { ...session, canonicalModel: canonicalModel(pricing, session.model) } : null,
		defaultModel,
		pricing: pricing
			? {
				fetchedAt: pricing.fetchedAt,
				fetchedAtISO: pricing.fetchedAtISO,
				displayCurrency: pricing.displayCurrency || "CNY",
				usdCny: pricing.usdCny,
				rateStale: pricing.rateStale,
				peak: pricing.peak,
				models: pricing.models,
				source: pricing.sources?.zh || pricing.source || null,
				ageMs: at - (pricing.fetchedAt || 0),
			}
			: null,
		ledgerSchema: LEDGER_SCHEMA,
		migratedFrom: ledger.migratedFrom,
	});
}

// 纯函数一并导出：便于 selftest.mjs 与外部核对计价数学（无副作用）。
export { apply, inject, name, priceBuckets, bandsFor, isPeakAt, canonicalModel, LEDGER_SCHEMA };
