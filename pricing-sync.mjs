#!/usr/bin/env node
/**
 * tokcor pricing-sync — 从 DeepSeek 官方文档实时抓取计价，落盘成角标可消费的价目表。
 *
 * 为什么要它：
 *   角标的价格原本写死在 client.js 里，DeepSeek 一改价就全错。2026-10-02 实测：
 *   官方人民币价 flash 缓存命中 ¥0.02，插件里写的是 ¥0.05（虚高 2.5 倍）；
 *   缓存未命中 ¥1.0 vs ¥1.5（虚高 1.5 倍）。本脚本把这一步自动化。
 *
 * 为什么以**人民币页**为准：
 *   账户余额接口返回的就是人民币（实测 ¥53.70），DeepSeek 对国内账户按中文页的
 *   「元/百万 tokens」计价。用美元页再乘一个猜来的汇率，等于引入第二重误差。
 *   所以 displayCurrency 固定取 CNY，美元价仅作参考一并存下来。
 *
 * 安全策略：
 *   任何一步解析不完整 → **绝不覆盖**已有价目表（宁可显示略旧的真实价格，也不写错价）。
 *   成功时把上一版存为 tokcor-pricing.prev.json，可回滚。
 *
 * 输出：$DSH_HOME/tokcor-pricing.json
 * 用法：node pricing-sync.mjs [--dry-run] [--verbose]
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const DSH_HOME = process.env.DSH_HOME || join(homedir(), ".dsh");
const OUT_PATH = join(DSH_HOME, "tokcor-pricing.json");
const PREV_PATH = join(DSH_HOME, "tokcor-pricing.prev.json");

const SOURCE_ZH = "https://api-docs.deepseek.com/zh-cn/quick_start/pricing/";
const SOURCE_EN = "https://api-docs.deepseek.com/quick_start/pricing/";
const RATE_URL = "https://open.er-api.com/v6/latest/USD";
/** 可选代理：直连抓不到官方文档时设置（例如 TOKCOR_PROXY=http://127.0.0.1:7897）。 */
const PROXY = process.env.TOKCOR_PROXY || null;

/** 兜底汇率：只在取不到实时汇率时用于「美元参考价 → 人民币」的展示，绝不用于计价。 */
const FALLBACK_USD_CNY = 7.1;

const argv = new Set(process.argv.slice(2));
const DRY_RUN = argv.has("--dry-run");
const VERBOSE = argv.has("--verbose");

function log(...args) {
	if (VERBOSE || DRY_RUN) console.log("[pricing-sync]", ...args);
}

/**
 * 取一个 URL 的正文。先直连 fetch，失败再退化到 curl（含本机代理）。
 * @param {string} url
 * @returns {Promise<string>}
 */
async function getText(url) {
	try {
		const response = await fetch(url, {
			headers: {
				"user-agent":
					"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36",
				accept: "text/html,application/json;q=0.9,*/*;q=0.8",
			},
			signal: AbortSignal.timeout(20000),
		});
		if (response.ok) return await response.text();
		log(`fetch ${url} → HTTP ${response.status}，转用 curl`);
	} catch (error) {
		log(`fetch ${url} 失败 (${error.message})，转用 curl`);
	}

	// 直连不行再走代理（只有显式配置了 TOKCOR_PROXY 才试），避免把别人机器的代理配置硬塞进来。
	const attempts = [["-sS", "-m", "25", "-L", url]];
	if (PROXY) attempts.push(["-sS", "-m", "25", "-L", "-x", PROXY, url]);

	let lastError;
	for (const args of attempts) {
		try {
			const { stdout } = await execFileAsync("curl", args, { maxBuffer: 32 * 1024 * 1024 });
			if (stdout && stdout.trim()) return stdout;
		} catch (error) {
			lastError = error;
		}
	}
	throw new Error(`取 ${url} 失败：${lastError?.message || "无响应"}`);
}

/** 去标签 + 反转义 + 压空白，得到可读纯文本。 */
function plainText(html) {
	return html
		.replace(/<script[\s\S]*?<\/script>/gi, " ")
		.replace(/<style[\s\S]*?<\/style>/gi, " ")
		.replace(/<[^>]+>/g, " ")
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#x27;|&#39;/g, "'")
		.replace(/\s+/g, " ")
		.trim();
}

/** 把 HTML 解析成二维表格行数组（只取定价表所在的那张表）。 */
function parseTableRows(html) {
	const rows = [];
	for (const tr of html.match(/<tr[^>]*>[\s\S]*?<\/tr>/gi) || []) {
		const cells = (tr.match(/<t[dh][^>]*>[\s\S]*?<\/t[dh]>/gi) || []).map(plainText);
		if (cells.length) rows.push(cells);
	}
	return rows;
}

/** 从 "$0.003" / "0.02元" / "1元" 这类文本里取数字。 */
function money(text) {
	if (typeof text !== "string") return null;
	const match = text.replace(/,/g, "").match(/(\d+(?:\.\d+)?)/);
	if (!match) return null;
	const value = Number(match[1]);
	return Number.isFinite(value) ? value : null;
}

/** 模型列名去掉脚注编号：`deepseek-flash(1)` → `deepseek-flash`。 */
function modelId(text) {
	return String(text || "")
		.replace(/[(（]\d+[)）]/g, "")
		.replace(/\s+/g, "")
		.trim();
}

/** 指标行标签 → 计价桶名（中英文都要认）。 */
function classifyMetric(label) {
	const text = String(label || "");
	if (/CACHE\s*HIT|缓存命中/i.test(text)) return "cacheRead";
	if (/CACHE\s*MISS|缓存未命中/i.test(text)) return "input";
	if (/OUTPUT|输出/i.test(text)) return "output";
	return null;
}

const DAY_INDEX = {
	sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
	周日: 0, 周天: 0, 周一: 1, 周二: 2, 周三: 3, 周四: 4, 周五: 5, 周六: 6,
};

/**
 * 从纯文本里解析高峰时段。中英文两套措辞，产出统一结构（含时区）。
 * @returns {{timezone:string, windows:string[][], days:number[], excludesChineseHolidays:boolean, note:string}}
 */
function parsePeak(text) {
	let note = "";
	let timezone = "UTC";
	let windows = [];
	let days = [1, 2, 3, 4, 5];
	let excludesChineseHolidays = false;

	// 英文脚注：Peak hours are 01:00 - 04:00 and 06:00 - 10:00 UTC, Monday through Friday, excluding Chinese public holidays.
	const en = text.match(/Peak hours are[^.]*\./i);
	if (en) {
		note = en[0];
		windows = [...note.matchAll(/(\d{1,2}:\d{2})\s*[-–~至]\s*(\d{1,2}:\d{2})/g)].map((m) => [pad(m[1]), pad(m[2])]);
		const range = note.match(/Monday\s+through\s+Friday/i);
		if (range) days = [1, 2, 3, 4, 5];
		if (/UTC/i.test(note)) timezone = "UTC";
		excludesChineseHolidays = /chinese public holidays/i.test(note);
	}

	// 中文脚注：北京时间周一至周五（不含中国法定节假日）9:00 - 12:00、14:00 - 18:00 为高峰时段
	const zh = text.match(/北京时间[^。]*为高峰时段[^。]*。/);
	if (zh) {
		const zhNote = zh[0];
		const zhWindows = [...zhNote.matchAll(/(\d{1,2}:\d{2})\s*[-–~至]\s*(\d{1,2}:\d{2})/g)].map((m) => [pad(m[1]), pad(m[2])]);
		// 中文页给的是北京时间，是这套计价的权威口径；英文页只是同一窗口的 UTC 表述。
		if (zhWindows.length) {
			windows = zhWindows;
			timezone = "Asia/Shanghai";
			note = zhNote;
		}
		if (/周一至周五|星期一至星期五/.test(zhNote)) days = [1, 2, 3, 4, 5];
		excludesChineseHolidays = /法定节假日/.test(zhNote);
	}

	return { timezone, windows, days, excludesChineseHolidays, note };
}

/** "9:00" → "09:00"。 */
function pad(hhmm) {
	const [h, m] = String(hhmm).split(":");
	return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/**
 * 解析一个语言的定价页，产出 {models:{id:{offPeak,peak}}, versions:{id:string}}。
 * @param {string} html
 * @param {string} lang 'zh' | 'en'
 */
function parsePricing(html, lang) {
	const rows = parseTableRows(html);
	if (rows.length === 0) throw new Error("定价页结构变了：表格为空");

	const headerRow = rows.find((cells) => /^(MODEL|模型)$/i.test((cells[0] || "").trim()));
	if (!headerRow) throw new Error("定价页结构变了：没找到 MODEL/模型 表头行");
	const order = headerRow.slice(1).map(modelId).filter(Boolean);
	if (order.length === 0) throw new Error("定价页结构变了：模型列为空");

	const models = {};
	for (const id of order) models[id] = { offPeak: {}, peak: {} };

	const versionRow = rows.find((cells) => /^(MODEL VERSION|模型版本)$/i.test((cells[0] || "").trim()));
	const versions = {};
	if (versionRow) order.forEach((id, i) => { if (versionRow[i + 1]) versions[id] = versionRow[i + 1]; });

	let metric = null;
	for (const cells of rows) {
		const head = (cells[0] || "").trim();

		// 「高峰时段」行：只有标签 + 各模型价格（英文 PEAK / 中文 高峰时段）
		if (/^(PEAK|高峰时段)$/i.test(head)) {
			if (!metric) continue;
			const values = cells.slice(1);
			order.forEach((id, i) => {
				const value = money(values[i]);
				if (value !== null) models[id].peak[metric] = value;
			});
			continue;
		}

		// 指标行：可能是 ['价格(2)','百万tokens输入（缓存命中）','空闲时段',v1,v2] 或英文 ['PRICING(2)',...]
		const label = /^(PRICING|价格)/i.test(head) ? cells[1] : head;
		const bucket = classifyMetric(label);
		if (!bucket) continue;
		const offIndex = cells.findIndex((cell) => /(OFF-?PEAK|空闲时段)/i.test(cell));
		if (offIndex < 0) continue;
		metric = bucket;
		const values = cells.slice(offIndex + 1);
		order.forEach((id, i) => {
			const value = money(values[i]);
			if (value !== null) models[id].offPeak[bucket] = value;
		});
	}

	// 完整性校验：任一桶缺失就整体失败，绝不写半张价目表。
	for (const id of order) {
		for (const band of ["offPeak", "peak"]) {
			for (const bucket of ["cacheRead", "input", "output"]) {
				const value = models[id][band][bucket];
				if (typeof value !== "number" || !(value >= 0)) {
					throw new Error(`[${lang}] 解析不完整：${id}.${band}.${bucket} 缺失`);
				}
			}
		}
	}

	return { models, versions, order };
}

/** 取实时 USD→CNY 汇率；失败用兜底值并标记 stale。 */
async function fetchRate() {
	try {
		const data = JSON.parse(await getText(RATE_URL));
		const rate = Number(data?.rates?.CNY);
		if (Number.isFinite(rate) && rate > 1 && rate < 20) {
			return { usdCny: rate, rateSource: RATE_URL, rateStale: false };
		}
	} catch (error) {
		log(`汇率获取失败：${error.message}`);
	}
	return { usdCny: FALLBACK_USD_CNY, rateSource: "fallback", rateStale: true };
}

/** 官方文档说明：退役的旧模型名由 V4.1-Flash 提供服务并按 Flash 价计费。 */
const EXTRA_ALIASES = {
	"deepseek-flash": ["deepseek-v4-flash", "deepseek-v4-flash-vision-exp", "deepseek-chat", "deepseek-vision"],
	"deepseek-v4-pro": ["deepseek-pro", "deepseek-reasoner"],
};

async function readJson(path) {
	try {
		return JSON.parse(await readFile(path, "utf8"));
	} catch {
		return null;
	}
}

function fmtPrice(p) {
	return `${p.offPeak.cacheRead}/${p.peak.cacheRead} 命中 · ${p.offPeak.input}/${p.peak.input} 未命中 · ${p.offPeak.output}/${p.peak.output} 输出`;
}

async function main() {
	const [htmlZh, htmlEn] = await Promise.all([getText(SOURCE_ZH), getText(SOURCE_EN)]);

	const zh = parsePricing(htmlZh, "zh");
	const en = parsePricing(htmlEn, "en");

	// 交叉校验：两个语言页必须给出同一组模型，否则说明有一边改版了，值得人工看一眼。
	const sameModelSet = zh.order.join(",") === en.order.join(",");
	const peakZh = parsePeak(plainText(htmlZh));
	const peakEn = parsePeak(plainText(htmlEn));
	if (!peakZh.windows.length && peakEn.windows.length) {
		peakZh.windows = peakEn.windows;
		peakZh.timezone = peakEn.timezone;
		peakZh.note = peakEn.note;
	}

	const rate = await fetchRate();
	const previous = await readJson(OUT_PATH);

	// 法定节假日清单：官方页只给了规则、没给日历，所以由外部维护。
	// 若上一版价目表里已有人工补好的清单，原样带过去，绝不被同步覆盖掉。
	const carriedHolidays = Array.isArray(previous?.peak?.holidays) ? previous.peak.holidays : null;
	if (carriedHolidays) peakZh.holidays = carriedHolidays;

	const models = {};
	for (const id of zh.order) {
		models[id] = {
			version: zh.versions[id] || en.versions[id] || null,
			aliases: EXTRA_ALIASES[id] || [],
			cny: zh.models[id],
			usd: en.models[id] || null,
		};
	}

	const payload = {
		schema: 2,
		fetchedAt: Date.now(),
		fetchedAtISO: new Date().toISOString(),
		/** 计价币种：与 /user/balance 返回的币种一致，避免二次汇率误差。 */
		displayCurrency: "CNY",
		sources: { zh: SOURCE_ZH, en: SOURCE_EN },
		usdCny: rate.usdCny,
		rateSource: rate.rateSource,
		rateStale: rate.rateStale,
		peak: peakZh,
		peakUtc: peakEn.windows.length ? { timezone: peakEn.timezone, windows: peakEn.windows, days: peakEn.days } : null,
		models,
		crossCheck: sameModelSet ? "ok" : `model-set-mismatch: zh=${zh.order.join(",")} en=${en.order.join(",")}`,
	};

	if (DRY_RUN) {
		console.log(JSON.stringify(payload, null, 2));
		return;
	}

	await mkdir(dirname(OUT_PATH), { recursive: true });
	if (previous) await writeFile(PREV_PATH, `${JSON.stringify(previous, null, 2)}\n`, "utf8");
	const tmp = `${OUT_PATH}.tmp`;
	await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
	await rename(tmp, OUT_PATH);

	console.log(`[pricing-sync] 已更新 ${OUT_PATH}`);
	console.log(`  ${payload.fetchedAtISO} · 参考汇率 1 USD = ${payload.usdCny} CNY (${rate.rateStale ? "兜底" : "实时"})`);
	console.log(`  高峰（${payload.peak.timezone}）${JSON.stringify(payload.peak.windows)} 周${payload.peak.days.join("")}${payload.peak.excludesChineseHolidays ? " · 排除中国法定节假日" : ""}`);
	for (const [id, entry] of Object.entries(models)) {
		console.log(`  ${id} ¥/1M：${fmtPrice(entry.cny)}`);
	}
	console.log(`  交叉校验：${payload.crossCheck}`);
	if (previous?.models) {
		const changed = JSON.stringify(previous.models) !== JSON.stringify(models);
		console.log(`  与上一版相比：${changed ? "⚠️ 价格有变动（已备份上一版）" : "无变化"}`);
	}
}

main().catch((error) => {
	// 关键：失败时保持旧价目表不动，只报错退出，让 LaunchAgent 日志留痕。
	console.error(`[pricing-sync] 失败，已保留现有价目表不覆盖：${error.message}`);
	process.exitCode = 1;
});
