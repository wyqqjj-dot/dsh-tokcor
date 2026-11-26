/**
 * dsh-tokcor — browser half.
 *
 * 右下角可拖动角标：当前会话 token 用量与花费、DeepSeek 账户余额、日/累计账本，
 * 以及「余额实测降幅」用于校准估算。
 *
 * 2026-10-02 随官方 Harness 迁移做的两处关键修正：
 *  1. **当前会话**：旧代码读 `useSessions(s => s).current`，而官方会话快照里根本没有
 *     `current` 这个字段（只有 ids / byId / phase / projectionsBySession），导致
 *     每会话用量整块不显示。现在改用官方自己在用的判别式：
 *     `Object.values(state.byId).find(row => (row.retainedBy.mainView ?? 0) > 0)?.id`。
 *  2. **计价**：旧代码把价格写死在文件里，且永远只取 deepseek-v4-flash。现在价格来自
 *     服务端读到的官方价目表（pricing-sync.mjs 每日同步），按会话真实模型与
 *     高峰/空闲时段计价，并以人民币为准（与账户余额同币种，无汇率二次误差）。
 *
 * 数据来自服务端 loopback-only 接口，同源 fetch，60 秒刷新一次。
 */
window.__ModuleLoader__.load({
	id: "dsh-tokcor",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		let react = require("react");

		//#region helpers
		/** 角标位置（相对右下角的偏移）在 localStorage 里的键。改键名 = 重置用户拖过的位置。 */
		const POS_KEY = "dsh-tokcor:badge-pos:v1";
		/** 最近一次成功的价目表快照，服务端短暂不可用时仍能离线计价。 */
		const PRICING_KEY = "dsh-tokcor:pricing:v2";
		const DEFAULT_POS = { right: 16, bottom: 14 };
		const REFRESH_MS = 60000;

		/** Group thousands. */
		function fmt(n) {
			if (n === null || n === undefined) return "-";
			return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
		}

		/**
		 * 人民币金额，不用科学计数法：定点展开后去掉尾随零。
		 * 极小值（如 0.0000042）显示成 "¥0.0000042"，绝不显示 "4.2e-6"。
		 */
		function fmtMoney(value) {
			if (value === null || value === undefined) return "-";
			const numeric = Number(value);
			if (!Number.isFinite(numeric)) return "-";
			const sign = numeric < 0 ? "-" : "";
			const abs = Math.abs(numeric);
			if (abs >= 1000) return sign + "¥" + abs.toLocaleString(undefined, { maximumFractionDigits: 2 });
			if (abs >= 1) return sign + "¥" + abs.toFixed(3);
			if (abs === 0) return "¥0";
			let s = abs.toFixed(8).replace(/0+$/, "").replace(/\.$/, "");
			return sign + "¥" + s;
		}

		/** 大数简写：1.23M / 4.56B，角标一行放得下。 */
		function fmtCompact(n) {
			if (n === null || n === undefined) return "-";
			const abs = Math.abs(n);
			if (abs >= 1e9) return (n / 1e9).toFixed(2) + "B";
			if (abs >= 1e6) return (n / 1e6).toFixed(2) + "M";
			if (abs >= 1e4) return (n / 1e3).toFixed(1) + "K";
			return fmt(n);
		}

		/** 四桶求和。 */
		function totalTokensOf(b) {
			if (!b) return 0;
			return (b.uncachedInputTokens || 0) + (b.outputTokens || 0)
				+ (b.cacheReadTokens || 0) + (b.cacheWriteTokens || 0);
		}

		/** 读回上次拖到的位置；坏数据 / 隐私模式一律回落默认，绝不抛。 */
		function loadPos() {
			try {
				const raw = window.localStorage.getItem(POS_KEY);
				if (!raw) return DEFAULT_POS;
				const parsed = JSON.parse(raw);
				if (parsed && Number.isFinite(parsed.right) && Number.isFinite(parsed.bottom)) {
					return { right: parsed.right, bottom: parsed.bottom };
				}
			} catch (err) { /* 坏数据 / localStorage 不可用：静默回落 */ }
			return DEFAULT_POS;
		}

		/** 把位置夹在视口内（留 4px 边距），免得拖出屏幕再也抓不回来。 */
		function clampPos(right, bottom, size) {
			const vw = window.innerWidth || 0;
			const vh = window.innerHeight || 0;
			const w = size && size.width ? size.width : 0;
			const h = size && size.height ? size.height : 0;
			return {
				right: Math.min(Math.max(4, vw - w - 4), Math.max(4, right)),
				bottom: Math.min(Math.max(4, vh - h - 4), Math.max(4, bottom)),
			};
		}

		/**
		 * 从会话快照里取出某个 projection 的视图值。
		 * 两条官方路径都认：列表行的 projectionValues，以及 projectionsBySession。
		 */
		function pickProjection(state, id, key) {
			if (!state || !id) return null;
			const row = state.byId && state.byId[id];
			const fromRow = row && row.projectionValues && row.projectionValues[key];
			if (fromRow !== undefined && fromRow !== null) return fromRow;
			const bucket = state.projectionsBySession && state.projectionsBySession[id];
			const fromBucket = bucket && bucket.values && bucket.values[key];
			return fromBucket === undefined ? null : fromBucket;
		}

		/**
		 * 官方判别「屏幕上这个会话」的写法（Harness 内部多处使用）：
		 * 被 mainView 持有的那一行就是当前打开的会话。
		 */
		function pickCurrentSessionId(state) {
			if (!state || !state.byId) return undefined;
			const rows = state.byId;
			for (const id of Object.keys(rows)) {
				const row = rows[id];
				if (row && ((row.retainedBy && row.retainedBy.mainView) || 0) > 0) return id;
			}
			return undefined;
		}

		/**
		 * 按官方价目表给一组桶定价；缺价目表就返回 null（绝不编造数字）。
		 * @param {object} buckets 四个 token 桶
		 * @param {object} bands 币种档位对象 { offPeak:{...}, peak:{...} }
		 * @param {boolean} isPeak 是否高峰
		 */
		function priceBuckets(buckets, bands, isPeak) {
			if (!buckets || !bands) return null;
			const band = (isPeak ? bands.peak : bands.offPeak) || bands.offPeak;
			if (!band) return null;
			const read = buckets.cacheReadTokens || 0;
			const write = buckets.cacheWriteTokens || 0;
			const input = (buckets.uncachedInputTokens || 0) + write;
			const output = buckets.outputTokens || 0;
			return (read * band.cacheRead + input * band.input + output * band.output) / 1e6;
		}

		/**
		 * 从价目表模型条目里挑出与账户余额同币种的档位（服务端 displayCurrency 决定），
		 * 这样角标上的「花费」和「余额」永远是同一个币种，不需要任何汇率换算。
		 */
		function bandsFor(entry, currency) {
			if (!entry) return null;
			if (currency === "USD") return entry.usd || entry.cny || null;
			return entry.cny || entry.usd || null;
		}

		function hitRateOf(b) {
			if (!b) return null;
			const cr = b.cacheReadTokens || 0;
			const prompt = cr + (b.cacheWriteTokens || 0) + (b.uncachedInputTokens || 0);
			return prompt > 0 ? Math.round((cr / prompt) * 100) : null;
		}
		//#endregion

		//#region TokensCorner
		/** 空快照：props 里没给 useSessions 时用它兜底，保证 hook 调用顺序恒定。 */
		const EMPTY_SESSIONS = { ids: [], byId: {}, phase: "pending", projectionsBySession: {} };

		/**
		 * Bottom-right fixed badge. Props come from the shell.overlay slot standard share.
		 */
		function TokensCorner(props) {
			// 把可能缺位的标准 props 收敛成恒定数量的调用，避免 hook 顺序随 props 变化。
			const useSessions = typeof props.useSessions === "function"
				? props.useSessions
				: (selector) => selector(EMPTY_SESSIONS);
			const usePanelInfo = typeof props.usePanelInfo === "function"
				? props.usePanelInfo
				: (selector) => selector({ activePanelId: null });

			// ① 当前会话：官方 idiom，替代已不存在的 state.current。
			const currentId = useSessions(pickCurrentSessionId);
			// 全局面板（设置/插件管理…）顶掉会话视图时为 false，仅供提示用。
			const conversationVisible = usePanelInfo((info) => !info || info.activePanelId === null);

			// ② 本会话用量：只选原始值，避免返回新对象引用导致无谓重渲染。
			const uncached = useSessions((s) => {
				const u = pickProjection(s, currentId, "tokenUsage");
				return u ? (u.uncachedInputTokens || 0) : 0;
			});
			const cacheRead = useSessions((s) => {
				const u = pickProjection(s, currentId, "tokenUsage");
				return u ? (u.cacheReadTokens || 0) : 0;
			});
			const cacheWrite = useSessions((s) => {
				const u = pickProjection(s, currentId, "tokenUsage");
				return u ? (u.cacheWriteTokens || 0) : 0;
			});
			const output = useSessions((s) => {
				const u = pickProjection(s, currentId, "tokenUsage");
				return u ? (u.outputTokens || 0) : 0;
			});
			const hasUsage = useSessions((s) => pickProjection(s, currentId, "tokenUsage") !== null);
			const projectedTokens = useSessions((s) => {
				const p = pickProjection(s, currentId, "contextPressure");
				return p && typeof p.projectedTokens === "number" ? p.projectedTokens : 0;
			});
			const contextWindow = useSessions((s) => {
				const p = pickProjection(s, currentId, "contextPressure");
				return p && typeof p.contextWindow === "number" ? p.contextWindow : 0;
			});

			const [stats, setStats] = react.useState(null);
			const [fetchError, setFetchError] = react.useState(null);
			/** 离线兜底价目表：服务端短暂不可用时仍按最近一次官方价显示。 */
			const [cachedPricing, setCachedPricing] = react.useState(() => {
				try {
					const raw = window.localStorage.getItem(PRICING_KEY);
					return raw ? JSON.parse(raw) : null;
				} catch (err) { return null; }
			});

			react.useEffect(() => {
				let cancelled = false;
				const refresh = () => {
					// 带上会话 id，服务端才能告诉我们这个会话实际用的什么模型。
					const query = currentId ? "?session=" + encodeURIComponent(currentId) : "";
					fetch("/api/tokcor/stats" + query, { headers: { accept: "application/json" } })
						.then((response) => response.ok ? response.json() : Promise.reject(new Error("HTTP " + response.status)))
						.then((payload) => {
							if (cancelled) return;
							setStats(payload);
							setFetchError(null);
							if (payload && payload.pricing) {
								const snapshot = { pricing: payload.pricing, isPeak: payload.isPeak, at: payload.at };
								setCachedPricing(snapshot);
								try { window.localStorage.setItem(PRICING_KEY, JSON.stringify(snapshot)); } catch (err) { /* 隐私模式 */ }
							}
						})
						.catch((error) => {
							if (!cancelled) setFetchError(String(error && error.message ? error.message : error));
						});
				};
				refresh();
				const timer = window.setInterval(refresh, REFRESH_MS);
				return () => {
					cancelled = true;
					window.clearInterval(timer);
				};
			}, [currentId]);

			// ── 拖动：按住角标任意处拖，位置（相对右下角）记进 localStorage ──
			const badgeRef = react.useRef(null);
			const [pos, setPos] = react.useState(loadPos);
			const [dragging, setDragging] = react.useState(false);
			const dragState = react.useRef(null);

			const onPointerDown = (event) => {
				if (event.button !== 0 && event.pointerType === "mouse") return;
				const el = badgeRef.current;
				if (!el) return;
				dragState.current = {
					pointerId: event.pointerId,
					startX: event.clientX,
					startY: event.clientY,
					right: pos.right,
					bottom: pos.bottom,
					moved: false,
					last: null,
				};
				try { el.setPointerCapture(event.pointerId); } catch (err) { /* 不支持就算了 */ }
				setDragging(true);
			};

			const onPointerMove = (event) => {
				const drag = dragState.current;
				const el = badgeRef.current;
				if (!drag || !el || drag.pointerId !== event.pointerId) return;
				const dx = event.clientX - drag.startX;
				const dy = event.clientY - drag.startY;
				if (!drag.moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
				drag.moved = true;
				const next = clampPos(drag.right - dx, drag.bottom - dy, el.getBoundingClientRect());
				drag.last = next;
				setPos(next);
			};

			const endDrag = () => {
				const drag = dragState.current;
				if (!drag) return;
				const el = badgeRef.current;
				if (el) {
					try { el.releasePointerCapture(drag.pointerId); } catch (err) { /* noop */ }
				}
				dragState.current = null;
				setDragging(false);
				if (drag.moved && drag.last) {
					try { window.localStorage.setItem(POS_KEY, JSON.stringify(drag.last)); } catch (err) { /* 隐私模式 */ }
				}
			};

			// ── 计价 ──
			const livePricing = stats && stats.ok && stats.pricing ? { pricing: stats.pricing, isPeak: stats.isPeak } : null;
			const pricingSource = livePricing || cachedPricing;
			const pricingIsLive = Boolean(livePricing);
			const pricingAge = pricingSource && pricingSource.pricing && pricingSource.pricing.fetchedAt
				? Date.now() - pricingSource.pricing.fetchedAt
				: null;

			const modelId = (stats && stats.session && stats.session.canonicalModel)
				|| (stats && stats.defaultModel)
				|| null;
			const activePricing = pricingSource && pricingSource.pricing ? pricingSource.pricing : null;
			const currency = (activePricing && activePricing.displayCurrency) || "CNY";
			const modelEntry = activePricing && activePricing.models ? activePricing.models[modelId] : null;
			const modelBands = bandsFor(modelEntry, currency);
			const isPeak = Boolean(pricingSource && pricingSource.isPeak);

			const sessionBuckets = { uncachedInputTokens: uncached, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite };
			const sessionTokens = totalTokensOf(sessionBuckets);
			const sessionCost = hasUsage ? priceBuckets(sessionBuckets, modelBands, isPeak) : null;

			let occupancy = null;
			if (projectedTokens && contextWindow) occupancy = Math.round((projectedTokens / contextWindow) * 100);

			// ── 服务端已经按官方价目表算好的日/累计（含模型维度） ──
			const today = stats && stats.ok && stats.today ? stats.today : null;
			const totalAcc = stats && stats.ok && stats.total ? stats.total : null;
			const todayTokens = today ? totalTokensOf(today.buckets) : null;
			const totalTokens = totalAcc ? totalTokensOf(totalAcc.buckets) : null;
			const todayCost = today ? today.cny : null;
			const totalCost = totalAcc ? totalAcc.cny : null;
			const todayHit = today ? (today.buckets.cacheReadTokens || 0) : null;
			const totalHit = totalAcc ? (totalAcc.buckets.cacheReadTokens || 0) : null;
			const todayHitRate = today ? hitRateOf(today.buckets) : null;
			const totalHitRate = totalAcc ? hitRateOf(totalAcc.buckets) : null;

			/** 各模型用量拆分，用于 tooltip —— 这是「按官方单价 × 各模型用量」的证据。 */
			const modelBreakdown = (() => {
				if (!today || !today.byModel) return "";
				const lines = [];
				for (const [model, entry] of Object.entries(today.byModel)) {
					const t = totalTokensOf(entry.buckets);
					if (t <= 0) continue;
					lines.push(`    ${model}：${fmt(t)} tok ≈ ${fmtMoney(entry.cny)}`);
				}
				return lines.length ? "\n  今日按模型拆分：\n" + lines.join("\n") : "";
			})();

			// ── 余额 ──
			let balanceText = null;
			let balanceTitle = null;
			const infos = stats && stats.ok && stats.balance ? stats.balance.balance_infos : null;
			if (Array.isArray(infos) && infos.length > 0) {
				const info = infos[0];
				const cur = info.currency || "CNY";
				const symbol = cur === "USD" ? "$" : "¥";
				balanceText = symbol + String(info.total_balance);
				balanceTitle = "账户余额（官方 /user/balance 实时）"
					+ "\n  总 " + symbol + info.total_balance
					+ " · 赠送 " + symbol + info.granted_balance
					+ " · 充值 " + symbol + info.topped_up_balance
					+ " · " + (stats.balance.is_available ? "可用" : "不可用");
			} else if (stats && !stats.ok) {
				balanceText = "余额—";
				balanceTitle = "余额不可用: " + String(stats.error);
			}

			// ── tooltip ──
			let title = "Tokens usage";
			if (hasUsage) {
				title = "本会话 输入 " + fmt(uncached) + " · 缓存读 " + fmt(cacheRead)
					+ " · 缓存写 " + fmt(cacheWrite) + " · 输出 " + fmt(output);
				if (projectedTokens) title += "  ·  预计上下文 " + fmt(projectedTokens);
				title += "\n本会话花费 ≈ " + fmtMoney(sessionCost)
					+ (modelId ? "  （" + modelId + " · " + (isPeak ? "高峰价" : "空闲价") + "）" : "  （模型未知，无法计价）");
			} else if (currentId) {
				title = "当前会话还没有 token 用量记录。";
			} else {
				title = "当前没有选中会话。";
			}
			if (stats && stats.ok) {
				title += "\n今日用量 " + fmt(todayTokens) + " tok ≈ " + fmtMoney(todayCost);
				title += "\n累计用量 " + fmt(totalTokens) + " tok ≈ " + fmtMoney(totalCost);
				if (todayHitRate !== null) title += "\n今日缓存命中 " + fmt(todayHit) + " tok · 命中率 " + todayHitRate + "%";
				if (totalHitRate !== null) title += "\n累计缓存命中 " + fmt(totalHit) + " tok · 命中率 " + totalHitRate + "%";
				title += modelBreakdown;
				if (stats.actual && stats.actual.spentToday !== null && stats.actual.spentToday !== undefined) {
					title += "\n今日余额实测降幅 " + fmtMoney(stats.actual.spentToday)
						+ (stats.actual.topUpToday ? "（当日有充值，仅作参考）" : "");
				}
			}
			if (balanceTitle) title += "\n" + balanceTitle;
			if (pricingSource && pricingSource.pricing) {
				const p = pricingSource.pricing;
				const hours = pricingAge === null ? null : Math.round(pricingAge / 3600000);
				title += "\n价目表：" + (p.fetchedAtISO || "未知")
					+ " · " + (pricingIsLive ? "在线" : "离线缓存")
					+ (hours !== null ? " · " + (hours < 1 ? "<1" : hours) + " 小时前" : "")
					+ "\n  来源 " + (p.source || "");
				if (p.peak && p.peak.windows) {
					title += "\n  高峰 " + (p.peak.timezone || "") + " " + p.peak.windows.map((w) => w[0] + "-" + w[1]).join("、")
						+ " 周" + (p.peak.days || []).join("")
						+ (p.peak.excludesChineseHolidays ? "（法定节假日除外）" : "");
				}
			}
			if (fetchError) title += "\n接口错误: " + fetchError;
			title += "\n（按住可拖动，位置自动记住）";

			// ── 渲染 ──
			const badgeStyle = {
				position: "fixed",
				zIndex: 9999,
				padding: "5px 11px",
				fontSize: "11.5px",
				lineHeight: "1.5",
				textAlign: "right",
				fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
				background: "rgba(15, 15, 20, 0.86)",
				color: "rgba(235, 235, 245, 0.92)",
				border: "1px solid rgba(255, 255, 255, 0.12)",
				borderRadius: "10px",
				boxShadow: "0 2px 10px rgba(0, 0, 0, 0.25)",
				backdropFilter: "blur(4px)",
				WebkitBackdropFilter: "blur(4px)",
				cursor: "default",
				userSelect: "none",
			};
			const dotStyle = { color: "rgba(120, 220, 160, 0.9)", marginRight: "6px" };
			const sepStyle = { margin: "0 5px", color: "rgba(255, 255, 255, 0.3)" };
			const dimStyle = { color: "rgba(200, 200, 210, 0.75)" };
			const moneyStyle = { color: "rgba(240, 190, 120, 0.95)" };
			const balanceStyle = { color: "rgba(120, 200, 240, 0.95)" };
			const warnStyle = { color: "rgba(240, 150, 150, 0.95)" };

			const line1 = react.createElement("div", { key: "l1" },
				react.createElement("span", { style: dotStyle }, "●"),
				hasUsage ? fmtCompact(sessionTokens) + " tok" + (occupancy !== null ? " · " + occupancy + "%" : "") : "—",
				hasUsage && sessionCost !== null ? react.createElement("span", null,
					react.createElement("span", { style: sepStyle }, "|"),
					react.createElement("span", { style: moneyStyle }, "≈" + fmtMoney(sessionCost))) : null,
				balanceText ? react.createElement("span", null,
					react.createElement("span", { style: sepStyle }, "|"),
					react.createElement("span", { style: balanceStyle }, balanceText)) : null,
			);

			const line2 = react.createElement("div", { key: "l2", style: dimStyle },
				todayTokens !== null ? "今日 " + fmtCompact(todayTokens) + " · " + fmtMoney(todayCost) : "今日 —",
				react.createElement("span", { style: sepStyle }, "|"),
				totalTokens !== null ? "累计 " + fmtCompact(totalTokens) + " · " + fmtMoney(totalCost) : "累计 —",
			);

			const line3 = react.createElement("div", { key: "l3", style: dimStyle },
				modelId ? react.createElement("span", null, modelId, " · ", isPeak ? "高峰" : "空闲") : "模型 —",
				react.createElement("span", { style: sepStyle }, "|"),
				stats && stats.ok && stats.actual && stats.actual.spentToday !== null && stats.actual.spentToday !== undefined
					? "实测扣费 " + fmtMoney(stats.actual.spentToday)
					: "实测 —",
				pricingSource && !pricingIsLive ? react.createElement("span", { style: warnStyle }, " · 离线价") : null,
			);

			const mergedStyle = Object.assign({}, badgeStyle, {
				right: pos.right + "px",
				bottom: pos.bottom + "px",
				cursor: dragging ? "grabbing" : "grab",
				touchAction: "none",
				opacity: conversationVisible === false ? 0.72 : 1,
			});

			return react.createElement("div", {
				ref: badgeRef,
				style: mergedStyle,
				title: title,
				onPointerDown: onPointerDown,
				onPointerMove: onPointerMove,
				onPointerUp: endDrag,
				onPointerCancel: endDrag,
			}, [line1, line2, line3]);
		}
		//#endregion

		//#region plugin body
		/** Services required by the client plugin body. */
		const inject = ["slots"];

		/**
		 * Client plugin body: register the bottom-right corner badge.
		 * @param ctx - client root context.
		 */
		function apply(ctx) {
			ctx.slots.inject("shell.overlay", () => ctx.slots.register({
				name: "shell.overlay",
				id: "tokens-corner",
			}, TokensCorner));
		}
		//#endregion

		exports.apply = apply;
		exports.inject = inject;
		exports.TokensCorner = TokensCorner;
		exports.fmtMoney = fmtMoney;
		return module.exports;
	}
});
