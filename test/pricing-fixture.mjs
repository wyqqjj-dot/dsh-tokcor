import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 测试用的价目表来源。
 *
 * 优先级：TOKCOR_PRICING（显式路径）> 本机 $DSH_HOME/tokcor-pricing.json（真实同步结果）
 *        > test/fixtures/pricing.json（仓库内置快照）。
 *
 * 这样本地开发时测的是「真实官方价」，而 clone 下来没有 DSH 的人也能跑通全部测试。
 */
const HERE = dirname(fileURLToPath(import.meta.url));

export const FIXTURE_FILE = join(HERE, "fixtures", "pricing.json");

export function pricingFile() {
	const explicit = process.env.TOKCOR_PRICING;
	if (explicit) return explicit;
	const live = join(process.env.DSH_HOME || join(homedir(), ".dsh"), "tokcor-pricing.json");
	return existsSync(live) ? live : FIXTURE_FILE;
}

/** @returns {Promise<object>} 价目表 */
export async function loadPricing() {
	return JSON.parse(await readFile(pricingFile(), "utf8"));
}
