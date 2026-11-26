#!/usr/bin/env node
/**
 * tokcor 自测 —— 不依赖运行中的 DSH，直接验证「按官方价目表计价」这套数学。
 *
 * 覆盖：
 *  1. 价目表能读到、两个语言页交叉校验一致；
 *  2. 模型别名收敛（deepseek-v4-flash → deepseek-flash）；
 *  3. 高峰/空闲时段判定（对齐官方「北京时间周一至周五 9-12、14-18」）；
 *  4. 计价金额与手算一致；
 *  5. 与旧插件写死的价格做对比，量化「校准」到底改了多少。
 *
 * 用法：node selftest.mjs
 */

import { bandsFor, canonicalModel, isPeakAt, priceBuckets } from "../package/lib/index.js";
import { loadPricing } from "./pricing-fixture.mjs";

let failures = 0;
function check(label, actual, expected) {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures++;
	console.log(`${ok ? "  ✓" : "  ✗"} ${label}${ok ? "" : `\n      期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`}`);
}

function approx(actual, expected, tolerance = 1e-9) {
	const ok = typeof actual === "number" && Math.abs(actual - expected) <= tolerance;
	if (!ok) failures++;
	console.log(`${ok ? "  ✓" : "  ✗"} 金额${ok ? "" : `\n      期望 ${expected}，实际 ${actual}`}`);
}

/** 把北京时间某一天某时刻转成 epoch ms。 */
function beijing(year, month, day, hour, minute = 0) {
	return Date.UTC(year, month - 1, day, hour - 8, minute);
}

const pricing = await loadPricing();

console.log("\n== 1. 价目表结构 ==");
check("交叉校验两个语言页一致", pricing.crossCheck, "ok");
check("计价币种为人民币", pricing.displayCurrency, "CNY");
check("高峰时区为北京时间", pricing.peak.timezone, "Asia/Shanghai");
check("高峰窗口", pricing.peak.windows, [["09:00", "12:00"], ["14:00", "18:00"]]);
check("高峰星期（周一至周五）", pricing.peak.days, [1, 2, 3, 4, 5]);
check("排除法定节假日", pricing.peak.excludesChineseHolidays, true);
check("官方 flash 人民币价", pricing.models["deepseek-flash"].cny, {
	offPeak: { cacheRead: 0.02, input: 1, output: 4 },
	peak: { cacheRead: 0.04, input: 2, output: 8 },
});

console.log("\n== 2. 模型别名收敛 ==");
check("deepseek-v4-flash 是 flash 的别名", canonicalModel(pricing, "deepseek-v4-flash"), "deepseek-flash");
check("deepseek-v4-flash-vision-exp 同为别名", canonicalModel(pricing, "deepseek-v4-flash-vision-exp"), "deepseek-flash");
check("deepseek-flash 本身", canonicalModel(pricing, "deepseek-flash"), "deepseek-flash");
check("deepseek-v4-pro 本身", canonicalModel(pricing, "deepseek-v4-pro"), "deepseek-v4-pro");
check("未知模型不瞎猜", canonicalModel(pricing, "gpt-9"), null);
check("默认取人民币档（与余额同币种）", Boolean(bandsFor(pricing.models["deepseek-flash"], "CNY")), true);
check("人民币档就是官方中文页的价", bandsFor(pricing.models["deepseek-flash"], "CNY").offPeak.input, 1);
check("美元档是官方英文页的价", bandsFor(pricing.models["deepseek-flash"], "USD").offPeak.input, 0.15);

console.log("\n== 3. 高峰时段判定（北京时间） ==");
// 2026-10-02 是周五。
check("周五 10:00 北京 = 高峰", isPeakAt(pricing, beijing(2026, 10, 2, 10)), true);
check("周五 13:00 北京 = 空闲（午休）", isPeakAt(pricing, beijing(2026, 10, 2, 13)), false);
check("周五 15:00 北京 = 高峰", isPeakAt(pricing, beijing(2026, 10, 2, 15)), true);
check("周五 19:00 北京 = 空闲", isPeakAt(pricing, beijing(2026, 10, 2, 19)), false);
check("周五 08:59 北京 = 空闲", isPeakAt(pricing, beijing(2026, 10, 2, 8, 59)), false);
check("周五 09:00 北京 = 高峰（左闭）", isPeakAt(pricing, beijing(2026, 10, 2, 9)), true);
check("周五 12:00 北京 = 空闲（右开）", isPeakAt(pricing, beijing(2026, 10, 2, 12)), false);
// 2026-10-03 是周六。
check("周六 10:00 北京 = 空闲", isPeakAt(pricing, beijing(2026, 10, 3, 10)), false);

console.log("\n== 4. 计价金额（与手算对照） ==");
const buckets = {
	uncachedInputTokens: 1_000_000,
	cacheReadTokens: 2_000_000,
	cacheWriteTokens: 0,
	outputTokens: 1_000_000,
};
// 谷时：2M×0.02 + 1M×1 + 1M×4 = 0.04 + 1 + 4 = 5.04 元
approx(priceBuckets(buckets, pricing.models["deepseek-flash"].cny, false), 0.04 + 1 + 4);
// 峰时：2M×0.04 + 1M×2 + 1M×8 = 0.08 + 2 + 8 = 10.08 元（峰值恰为谷时两倍）
approx(priceBuckets(buckets, pricing.models["deepseek-flash"].cny, true), 0.08 + 2 + 8);
approx(priceBuckets(buckets, pricing.models["deepseek-v4-pro"].cny, false), 2 * 0.15 + 1 * 4.5 + 1 * 13.5);
check("没有价目表时不编造数字", priceBuckets(buckets, null, false), null);
check("缓存写按输入价计", priceBuckets({ ...buckets, cacheWriteTokens: 1_000_000 }, pricing.models["deepseek-flash"].cny, false), 0.04 + 2 + 4);

console.log("\n== 5. 与旧插件写死价格的对比（校准量） ==");
// 旧代码常量（人民币/1M）：hit [0.05,0.10], miss [1.5,3.0], out [4.5,9.0]，且永远按 flash 算。
const legacy = { hit: [0.05, 0.10], miss: [1.5, 3.0], out: [4.5, 9.0] };
const legacyCost = (b, peak) => {
	const i = peak ? 1 : 0;
	return ((b.cacheReadTokens || 0) * legacy.hit[i]
		+ ((b.uncachedInputTokens || 0) + (b.cacheWriteTokens || 0)) * legacy.miss[i]
		+ (b.outputTokens || 0) * legacy.out[i]) / 1e6;
};
const real = { uncachedInputTokens: 78_879_108, cacheReadTokens: 7_793_387_904, cacheWriteTokens: 0, outputTokens: 17_954_759 };
const oldOff = legacyCost(real, false);
const newOff = priceBuckets(real, pricing.models["deepseek-flash"].cny, false);
const newPeak = priceBuckets(real, pricing.models["deepseek-flash"].cny, true);
console.log(`   账本累计用量（含迁移的历史）：${real.uncachedInputTokens.toLocaleString()} 未命中 / ${real.cacheReadTokens.toLocaleString()} 缓存读 / ${real.outputTokens.toLocaleString()} 输出`);
console.log(`   旧插件（全按 flash 谷时）：≈ ¥${oldOff.toFixed(2)}`);
console.log(`   新插件（官方 flash 谷时）：≈ ¥${newOff.toFixed(2)}   ← 旧值虚高 ${(oldOff / newOff).toFixed(2)} 倍`);
console.log(`   新插件（官方 flash 峰时）：≈ ¥${newPeak.toFixed(2)}`);
if (!(newOff < oldOff)) { failures++; console.log("  ✗ 新的谷时价应当低于旧的虚高值"); }
else console.log("  ✓ 校准方向正确：旧表把 flash 价报高了");

console.log(`\n${failures === 0 ? "✅ 全部通过" : `❌ ${failures} 项失败`}\n`);
process.exitCode = failures === 0 ? 0 : 1;
