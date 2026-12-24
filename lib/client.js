// dsh-deepseek-usage — browser half.
//
// 侧边栏底部用量卡片（注册进 `sidebar.footer.action` 槽位，独占一行，位于
// Cordis 面板按钮下方）。每 30 秒心跳一次：重算悬浮说明里的剩余时间并重新拉取
// 宿主路由 `/api/deepseek-usage`（见 lib/index.js），因此余额、档单价与峰谷指示灯
// 都随心跳更新，跨过峰谷切换点后最多滞后一次心跳；点击卡片任意位置可立即刷新；
// 还没拿到余额（宿主刚重启/接口刚起来）时按 QUICK_RETRY_MS 阶梯快速补几次请求，
// 卡片几秒内收敛。
// 两种形态：
//   · 侧边栏展开——完整卡片：余额（放大显示，符号随币种）或订阅制的横向进度条阵列
//     （5 小时 / 周 / 月各占一行：行首周期缩写 + 横条 + 剩余百分比；横条灰底是
//     已用量、绿色填充是剩余量，剩余量在已用 ≥ 80% 时变红），加当前模型档单价（输入/输入缓存/输出，
//     图标 + 数字，位于卡片右下角）+ 计费区间指示灯（右上角，只有颜色；悬浮说明
//     给出距下次切换的剩余时间）。指示灯只在宿主给出计费区间时出现：DeepSeek 的
//     峰谷、其它 provider 的高峰/优惠时段；全天一价的模型只有单价行。
//   · 侧边栏折叠——36px 图标栏里只有计费区间指示灯（见下方 `if (!wide)` 分支）。
//
// 设计约束（用户只关心"我还能花多少、这会儿什么价"）：
//   · 插件的内部信息——取价路径、模型改名、放假日期来源——一律不出现在 UI 上
//     （历史上圆点的 title 里塞过这些，已删除）。
//   · 唯一的交互是「点击卡片刷新」；没有可切换的提示态。
//   · 只有余额类错误（未配置 Key / 余额接口或网络失败）才置空卡片说明原因。
//   · 档单价来自宿主的取价结果：宿主按 provider + 模型查 PRICE_TABLES（DeepSeek 只是
//     其中一条，见 lib/pricing.js）；表里没有的模型 known=false，单价行与指示灯整组
//     隐藏，卡片只留余额。
//   · 没有数据时不编数字：余额与单价显示「—」，而不是 0.00 / 0。
// 另外在设置面板注册一项「DeepSeek 用量」（`settings.section`）：provider 映射编辑器 +
// 其下方的 OAuth 令牌填写区，本来放在插件详情页/行配置页，现在统一收到设置页里。
// 样式仅使用 `--dsw-*` 主题变量（含兜底值），跟随明暗主题。
window.__ModuleLoader__.load({
	id: "@dougen/dsh-deepseek-usage",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		const { useState, useEffect, useCallback, useRef, useMemo, useSyncExternalStore } = react;
		const h = react.createElement;

		// ---- constants -------------------------------------------------
		// 卡片心跳：每 30 秒重算一次倒计时并重新取一次数（余额 + 当前档单价）。
		// 峰谷切换也因此不需要额外的检测逻辑——每次心跳都重新取数，切换后最多 30 秒翻正。
		const POLL_MS = 30 * 1000;
		const USAGE_PATH = "/api/deepseek-usage";
		const ALL_PATH = "/api/deepseek-usage/all";
		// 放假日期：宿主路由（见 lib/index.js），浏览器启动时读一次，覆盖内置镜像表；
		// 读不到就继续用内置表（两边都是同一份国务院办公厅日期表）。
		const HOLIDAYS_PATH = "/api/deepseek-usage/holidays";
		// 常态卡片高度：上下 padding 8+12 + 金额行 minHeight 28 + 边框 2 = 50。
		// 无头 Chromium 实测常态卡片 50px，异常态用同一个 minHeight 兜住，侧边栏不跳动。
		const CARD_MIN_HEIGHT = 50;
		// 卡片还没拿到余额时的快速重试节奏（宿主刚重启、接口刚起来、或本次请求失败）：
		// 让空卡片在几秒内收敛，而不必等满下一次心跳。
		const QUICK_RETRY_MS = [4000, 8000, 15000, 30000];
		// 宿主错误文案的长度上限：上游异常文本可能很长，卡片高度不应被它撑开。
		const ERROR_MAX_CHARS = 120;

		// ---- i18n（DSH locale 服务；zh 用中文词典，其它语言一律英文）----
		// 注意：卡片上的文字只在两处悬浮说明里——单价行（单位「每百万 token 价格」+ 三个
		// 档位 + 计费币种）与倒计时/指示灯（离贵/便宜的那档价还有多久）。指示灯本身没有
		// 可见文字、只有颜色；倒计时统一用英文单位（d/h/m）且不带前缀，中英界面完全一致
		// ——插件内部的取价路径等一概不进 UI。
		const NS = "dsh-deepseek-usage";
		const ZH = {
			"price.input": "输入",
			"price.cache": "输入缓存",
			"price.output": "输出",
			"price.perMillion": "每百万 token 价格",
			"currency.CNY": "元",
			"currency.USD": "美元",
			"hint.peak": "距离峰价还剩",
			"hint.idle": "距离谷价还剩",
			"hint.switching": "即将切换价格",
			"status.peak": "高峰时段",
			"status.idle": "空闲时段",
			"status.error": "余额读取失败",
			"status.expired": "已过期",
			"status.retrying": "刷新中…",
			"status.clickRetry": "点击重新读取",
			"status.unavailable": "该提供商不支持查询",
			"status.mapAction": "去映射",
			"card.label": "账户用量，点击展开全部额度",
			"sidebar.label": "账户用量",
			"error.refresh": "刷新失败，请稍后重试",
			"all.title": "全部额度",
			"all.refresh": "刷新全部",
			"all.loading": "读取中…",
			"all.empty": "暂无可显示的额度",
			"all.error": "全部额度读取失败",
			"all.unlimited": "无限",
			"accounts.window.5h": "5 小时",
			"accounts.window.7d": "7 天",
			"accounts.window.7d-opus": "Opus 7 天",
			"accounts.window.30d": "30 天",
			"accounts.window.mcp": "MCP / 工具（月）",
			"accounts.window.cycle": "当前周期",
			"local.credits": "积分",
			"local.today": "今日",
			"local.week": "7 天",
			"local.used": "已用",
			"local.updated": "更新于",
			"local.source.doubao": "豆包驿站",
			"local.source.workbuddy": "WorkBuddy 桥",
			"unlimited.label": "无限额度",
			"unlimited.hint": "本地模型 · 不消耗任何账户额度",
			"capability.unlimited": "无限额度",
			"alias.unlimitedHint": "无限额度：不查接口、不读凭据，侧边栏只显示 ∞。",
			"settings.nav": "DeepSeek 用量",
			"settings.title": "DeepSeek 用量",
			"settings.intro": "在这里把第三方插件注册的 provider id 映射到本插件支持的提供商，并填写 Claude Code / OpenAI Codex 的订阅令牌。",
			"alias.title": "提供商映射",
			"alias.intro": "把第三方插件注册的 provider id 映射到本插件支持的提供商。映射只决定本插件用哪个账户口径查询，不改变 DSH 的模型路由。",
			"alias.empty": "还没有添加映射。只有能力表里的提供商可查。",
			"alias.provider": "provider id",
			"alias.providerPlaceholder": "例如 dsh-opencode-go",
			"alias.capability": "映射到",
			"alias.capabilityPlaceholder": "选择提供商",
			"alias.refs": "凭据引用（可选）",
			"alias.refsHint": "多个引用用逗号分隔。留空时先试该 provider 的派生引用，再试目标提供商的默认引用。",
			"alias.oauthHint": "保存映射后，下方会出现「订阅令牌」填写区；这里不需要凭据引用。",
			"alias.localHint": "本地读数：数字来自对方插件写在磁盘上的状态，不需要凭据引用。",
			"alias.add": "添加映射",
			"alias.remove": "删除",
			"alias.save": "保存",
			"alias.saved": "已保存",
			"alias.saveFailed": "保存失败，已刷新，请重试",
			"alias.detected": "检测到但未识别",
			"alias.detectedHint": "这些路由没有内置的账户查询接口；选择要映射到的提供商后保存。",
			"alias.providerRequired": "provider id 不能为空",
			"alias.duplicate": "provider id 重复",
			"alias.builtin": "该 id 已被内置支持，映射不会生效",
			"alias.capabilityRequired": "请选择要映射到的提供商",
			"alias.loading": "读取配置中…",
			"alias.readonly": "当前配置只读。",
			"alias.unavailable": "当前宿主不提供配置表单。",
			"alias.yamlHint": "可以在 profile 的 cordis.patch.yml 里手动配置 providerAliases；格式见 README。",
			"token.title": "订阅令牌",
			"token.intro": "粘贴 Claude Code / Codex 的 OAuth 令牌后，侧边栏卡片即可显示订阅余量。令牌只保存在本机凭据里，不会离开这台机器。",
			"token.unavailable": "无法读取 OAuth 提供商列表。",
			"token.placeholder": "粘贴 OAuth 令牌",
			"token.accountPlaceholder": "账号 ID（可选，Codex 的 ChatGPT-Account-Id）",
			"token.save": "保存",
			"token.clear": "清除",
			"token.configured": "已填写",
			"token.missing": "未填写",
			"token.saved": "已保存",
			"token.cleared": "已清除",
			"token.failed": "保存失败",
			"token.source.claude": "在装有 Claude Code 的机器上运行 claude setup-token 之外的登录流程：从 ~/.claude/.credentials.json 的 claudeAiOauth.accessToken 复制（macOS 在钥匙串 Claude Code-credentials 里）。setup-token 产的令牌只能读 5 小时与 7 天两个窗口。",
			"token.source.codex": "从 ~/.codex/auth.json 的 tokens.access_token 复制，并把 tokens.account_id 填进账号 ID 一栏。",
		};
		const EN = {
			"price.input": "Input",
			"price.cache": "Input cache",
			"price.output": "Output",
			"price.perMillion": "Price per 1M tokens",
			"currency.CNY": "CNY",
			"currency.USD": "USD",
			"hint.peak": "Peak pricing in",
			"hint.idle": "Off-peak pricing in",
			"hint.switching": "Price change imminent",
			"status.peak": "Peak hours",
			"status.idle": "Off-peak hours",
			"status.error": "Balance unavailable",
			"status.expired": "Expired",
			"status.retrying": "Refreshing…",
			"status.clickRetry": "Click to refresh",
			"status.unavailable": "This provider has no query API",
			"status.mapAction": "Set up mapping",
			"card.label": "Account usage, click to view all quotas",
			"sidebar.label": "Account usage",
			"error.refresh": "Refresh failed, please try again.",
			"all.title": "All quotas",
			"all.refresh": "Refresh all",
			"all.loading": "Loading…",
			"all.empty": "No quotas available",
			"all.error": "Could not load all quotas",
			"all.unlimited": "Unlimited",
			"accounts.window.5h": "5-hour",
			"accounts.window.7d": "7-day",
			"accounts.window.7d-opus": "Opus 7-day",
			"accounts.window.30d": "30-day",
			"accounts.window.mcp": "MCP / tools (monthly)",
			"accounts.window.cycle": "Current cycle",
			"local.credits": "credits",
			"local.today": "today",
			"local.week": "7d",
			"local.used": "used",
			"local.updated": "updated",
			"local.source.doubao": "Doubao Dock",
			"local.source.workbuddy": "WorkBuddy bridge",
			"unlimited.label": "Unlimited",
			"unlimited.hint": "Local model · no account quota is consumed",
			"capability.unlimited": "Unlimited",
			"alias.unlimitedHint": "Unlimited quota: nothing is queried and no credentials are read; the sidebar shows ∞.",
			"settings.nav": "DeepSeek Usage",
			"settings.title": "DeepSeek Usage",
			"settings.intro": "Map provider ids registered by third-party plugins to the providers this plugin supports, and paste Claude Code / OpenAI Codex subscription tokens here.",
			"alias.title": "Provider mappings",
			"alias.intro": "Map a provider id registered by a third-party plugin to a provider this plugin supports. A mapping only decides which account is queried; it does not change DSH's model routing.",
			"alias.empty": "No mappings yet. Only the built-in providers are queryable.",
			"alias.provider": "Provider id",
			"alias.providerPlaceholder": "e.g. dsh-opencode-go",
			"alias.capability": "Maps to",
			"alias.capabilityPlaceholder": "Choose a provider",
			"alias.refs": "Credential refs (optional)",
			"alias.refsHint": "Separate refs with commas. When empty, the route's derived ref is tried first, then the target provider's default refs.",
			"alias.oauthHint": "Save the mapping and a token field appears in the Subscription token section below; no credential refs here.",
			"alias.localHint": "Local reading: the numbers come from the other plugin's on-disk state, so no credential refs are needed.",
			"alias.add": "Add mapping",
			"alias.remove": "Remove",
			"alias.save": "Save",
			"alias.saved": "Saved",
			"alias.saveFailed": "Could not save; reloaded, please retry",
			"alias.detected": "Detected, unrecognized",
			"alias.detectedHint": "These routes have no built-in account API. Choose a provider to map them to, then save.",
			"alias.providerRequired": "Provider id is required",
			"alias.duplicate": "Duplicate provider id",
			"alias.builtin": "This id is already supported natively; the mapping would not apply",
			"alias.capabilityRequired": "Choose a provider to map to",
			"alias.loading": "Reading configuration…",
			"alias.readonly": "This configuration is read-only.",
			"alias.unavailable": "This host does not provide a configuration form.",
			"alias.yamlHint": "You can configure providerAliases by hand in the profile's cordis.patch.yml; see the README for the format.",
			"token.title": "Subscription token",
			"token.intro": "Paste a Claude Code or Codex OAuth token and the sidebar card starts reporting subscription quota. The token stays in this machine's credential store and never leaves it.",
			"token.unavailable": "The OAuth provider list could not be read.",
			"token.placeholder": "Paste the OAuth token",
			"token.accountPlaceholder": "Account ID (optional, Codex's ChatGPT-Account-Id)",
			"token.save": "Save",
			"token.clear": "Clear",
			"token.configured": "Saved",
			"token.missing": "Not saved",
			"token.saved": "Saved",
			"token.cleared": "Cleared",
			"token.failed": "Could not save",
			"token.source.claude": "On a machine signed in to Claude Code, copy claudeAiOauth.accessToken from ~/.claude/.credentials.json (on macOS: the Claude Code-credentials keychain item). A claude setup-token token reads the 5-hour and 7-day windows only.",
			"token.source.codex": "Copy tokens.access_token from ~/.codex/auth.json and put tokens.account_id in the account ID field.",
		};

		/**
		 * DSH 语言设置 → 本插件使用的语言：中文（zh、zh-CN、zh-Hans…）用中文，
		 * 其它任何语言一律英文。
		 */
		function uiLang(active) {
			return typeof active === "string" && active.trim().toLowerCase().startsWith("zh") ? "zh" : "en";
		}

		/** 没有 DSH locale 服务时的兜底：按浏览器语言走同一规则，取不到就是英文。 */
		function browserLang() {
			try {
				return uiLang(String(navigator.language || ""));
			} catch (e) {
				return "en";
			}
		}

		/** 指定语言的词典文案（词典里没有就原样返回 key）。 */
		function textOf(key, lang) {
			return (lang === "zh" ? ZH : EN)[key] || key;
		}

		/** 当前语言：优先读 DSH locale 快照，读不到用浏览器语言。 */
		function currentLang(ctx) {
			try {
				const locale = ctx && ctx.locale;
				if (locale && typeof locale.getSnapshot === "function") {
					return uiLang(locale.getSnapshot().active);
				}
			} catch (e) { /* locale 服务不可用，走浏览器语言 */ }
			return browserLang();
		}

		// locale 服务缺失时的回退快照：必须是同一个对象，否则 useSyncExternalStore
		// 会把每次渲染都当成快照变化，触发无限重渲染。
		const FALLBACK_LOCALE_SNAPSHOT = { active: browserLang(), locales: [], revision: 0 };

		// ---- 峰谷规则（必须与 lib/pricing.js 里 DeepSeek 快照的 schedule
		// （peakWindows / peakDays / holidays）与 HOLIDAY_RANGES 保持一致；浏览器侧
		// 无法 import 宿主模块，只能镜像。2026 年起官方口径：法定节假日全天、调休上班
		// 的周末都是空闲时段，所以放假日期必须一起镜像，否则中秋/国庆白天会被误显示成
		// 高峰价）----
		const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
		const PEAK_WINDOWS = [[9, 12], [14, 18]];
		const PEAK_WEEKDAYS_ONLY = true;
		/** 可能的切换时刻（北京时间整点）：高峰窗口的起止整点，nextChange 逐日枚举它们。 */
		const BOUNDARY_HOURS = [...new Set(PEAK_WINDOWS.flat())].sort((a, b) => a - b);
		// 放假日期（含起止，闭区间）：国务院办公厅 2026 年节假日安排。
		const HOLIDAY_RANGES = [
			['2026-01-01', '2026-01-03'],
			['2026-02-15', '2026-02-23'],
			['2026-04-04', '2026-04-06'],
			['2026-05-01', '2026-05-05'],
			['2026-06-19', '2026-06-21'],
			['2026-09-25', '2026-09-27'],
			['2026-10-01', '2026-10-07'],
		];
		const DAY_MS = 24 * 60 * 60 * 1000;

		/** 把 [起, 止] 闭区间展开成日期键集合（`yyyy-mm-dd`）。 */
		function expandHolidayRanges(ranges) {
			const set = new Set();
			for (const [from, to] of ranges) {
				if (typeof from !== "string" || typeof to !== "string") continue;
				if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) continue;
				const start = Date.parse(from + 'T00:00:00Z');
				const end = Date.parse(to + 'T00:00:00Z');
				if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
				// 解析结果必须与输入同一天，否则输入本身不是合法日期（已滚动到别的日子）。
				if (new Date(start).toISOString().slice(0, 10) !== from) continue;
				if (new Date(end).toISOString().slice(0, 10) !== to) continue;
				for (let t = start; t <= end; t += DAY_MS) set.add(new Date(t).toISOString().slice(0, 10));
			}
			return set;
		}

		/** 内置镜像表：宿主不可达时的兜底，也是 isPeak/nextChange 的缺省集合。 */
		const BUILTIN_HOLIDAY_DAYS = expandHolidayRanges(HOLIDAY_RANGES);

		/** 该时刻所在北京时间日历日是否为法定节假日（放假日期）。 */
		function isHoliday(ms, days) {
			return days.has(new Date(ms + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10));
		}

		/**
		 * 某时刻是否为高峰时段（按北京时间；节假日全天与周末恒为空闲）。与 lib/pricing.js 的 isPeak 等价。
		 * `days` 缺省用内置镜像表，与 lib/pricing.js 的 isPeak 同一口径。
		 */
		function isPeak(ms, days = BUILTIN_HOLIDAY_DAYS) {
			const now = Number.isFinite(ms) ? ms : Date.now();
			if (isHoliday(now, days)) return false;
			const d = new Date(now + SHANGHAI_OFFSET_MS);
			if (PEAK_WEEKDAYS_ONLY) {
				const dow = d.getUTCDay();
				if (dow === 0 || dow === 6) return false;
			}
			const h = d.getUTCHours();
			return PEAK_WINDOWS.some(([start, end]) => h >= start && h < end);
		}

		/**
		 * 距下一个计费时段边界的剩余时间；与 lib/pricing.js 的 nextChange 等价。
		 * 候选时刻是 PEAK_WINDOWS 起止整点落在各天的那些点，逐日枚举取第一个让 isPeak
		 * 翻转的，因此返回精确时刻（上限 32 天，覆盖春节长假 → 假期后首个工作日早晨）。
		 * 找不到切换点时 at 为 null——调用方据此显示「—」，不要当成"此刻在切换"。
		 * `days` 缺省用内置镜像表，与 lib/pricing.js 的 nextChange 同一口径。
		 */
		function nextChange(ms, days = BUILTIN_HOLIDAY_DAYS) {
			const now = Number.isFinite(ms) ? ms : Date.now();
			const current = isPeak(now, days);
			const hourMs = 60 * 60 * 1000;
			const dayStart = Date.parse(new Date(now + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10) + 'T00:00:00Z') - SHANGHAI_OFFSET_MS;
			for (let day = 0; day < 32; day += 1) {
				const base = dayStart + day * DAY_MS;
				for (const hour of BOUNDARY_HOURS) {
					const at = base + hour * hourMs;
					if (at <= now) continue;
					const peak = isPeak(at, days);
					if (peak !== current) return { peak, at, ms: at - now };
				}
			}
			return { peak: !current, at: null, ms: 0 };
		}

		/**
		 * 剩余毫秒 → 给人读的完整时长：`2 天 15 小时` / `5 小时 47 分钟` / `21 分钟`，
		 * 英文为 `2 days 15 hours` / `21 minutes`。不足 1 分钟返回 null，由调用方换成
		 * 「即将切换」一类整句——不拼一个 `0 分钟` 出来。
		 */
		function fmtDuration(ms, lang) {
			const total = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 60000));
			if (total === 0) return null;
			const days = Math.floor(total / 1440);
			const hours = Math.floor((total % 1440) / 60);
			const minutes = total % 60;
			if (lang === "en") {
				const unit = (v, word) => `${v} ${word}${v === 1 ? "" : "s"}`;
				if (days > 0) return `${unit(days, "day")} ${unit(hours, "hour")}`;
				if (hours > 0) return `${unit(hours, "hour")} ${unit(minutes, "minute")}`;
				return unit(minutes, "minute");
			}
			if (days > 0) return `${days} 天 ${hours} 小时`;
			if (hours > 0) return `${hours} 小时 ${minutes} 分钟`;
			return `${minutes} 分钟`;
		}

		/**
		 * 金额 → 两位小数字符串。
		 * null / undefined / 空串都表示"没有拿到"，显示「—」：Number(null) 是 0，
		 * 直接转换会把"读不到余额"显示成"余额 0 元"。
		 */
		function money(value) {
			if (value === null || value === undefined || value === "") return "—";
			const n = Number(value);
			if (!Number.isFinite(n)) return "—";
			return n.toFixed(2);
		}

		/** 单价 → 去掉多余尾零的字符串；同样把"没有值"显示成「—」。 */
		function fmtPrice(value) {
			if (value === null || value === undefined || value === "") return "—";
			const n = Number(value);
			if (!Number.isFinite(n)) return "—";
			return String(parseFloat(n.toFixed(2)));
		}

		/** 币种 → 符号。未知币种显示代码本身（如 HKD 10.00），不假装成人民币。 */
		function currencySymbol(currency) {
			if (typeof currency !== "string" || currency === "") return "¥";
			const code = currency.trim().toUpperCase();
			if (code === "CNY" || code === "RMB") return "¥";
			if (code === "USD") return "$";
			if (code === "EUR") return "€";
			if (code === "JPY") return "¥";
			if (code === "GBP") return "£";
			return code + " ";
		}

		/**
		 * 账户读数 → 卡片金额行要显示的两截：符号 + 数值。
		 *
		 * 三种 kind：
		 *   · balance —— 币种符号 + 金额（`¥` / `$`，金额缺失时显示「—」）；
		 *   · usage / oauth —— 窗口标签 + 已用百分比。正常情况下卡片用
		 *     usageWindows() 给每个窗口画一条横向进度条，这里是窗口读不到数值时的
		 *     兜底（回退成最紧窗口或「—」）；
		 *   · 拿不到 —— 都是「—」，绝不显示 0.00 或 0%（那是"读到了 0"的意思）。
		 *
		 * @param kind     provider.kind
		 * @param account  { balance, usage }
		 * @param t        本地化函数（窗口标签需要它）
		 * @returns {{ symbol: string, value: string }}
		 */
		function accountLead(kind, account, t) {
			if (kind === "balance") {
				const balance = account && account.balance ? account.balance : null;
				return {
					symbol: currencySymbol(balance ? balance.currency : ""),
					value: money(balance ? balance.total : null),
				};
			}
			if (kind === "usage" || kind === "oauth") {
				const usage = account && account.usage ? account.usage : null;
				const windows = usage && Array.isArray(usage.windows) ? usage.windows : [];
				// 取已用百分比最高的窗口：它最先撞限，是用户最该看到的那个。
				let best = null;
				for (const w of windows) {
					if (!w || typeof w.percent !== "number" || !Number.isFinite(w.percent)) continue;
					if (best === null || w.percent > best.percent) best = w;
				}
				if (best === null) return { symbol: "", value: "—" };
				return {
					symbol: (t && t("accounts.window." + best.key)) || best.key,
					value: percentText(best.percent),
				};
			}
			if (kind === "local") {
				// 本地读数（豆包驿站 / WorkBuddy 桥）：大字是剩余积分，单位单独渲染在
				// 数字后面（见 balanceRow 的 localUnit），所以这里不带符号。
				const local = account && account.local ? account.local : null;
				return { symbol: "", value: fmtPrice(local ? local.remaining : null) };
			}
			if (kind === "unlimited") {
				// 不限额度（本地 / 自托管模型）：不查账户，直接显示 ∞。
				return { symbol: "", value: "∞" };
			}
			return { symbol: "", value: "—" };
		}

		/**
		 * 本地读数（kind=local）：卡片右下角的用量摘要。
		 *
		 * 豆包驿站没有按天账本（`usedToday` / `used7d` 都是 null），退成套餐名；
		 * WorkBuddy 有请求账本，显示「今日 X · 7 天 Y」积分。两截都没有时整行不渲染，
		 * 绝不拿 0 冒充"今天没花钱"。
		 */
		function localSummary(local, t) {
			if (!local) return "";
			const parts = [];
			if (typeof local.usedToday === "number" && Number.isFinite(local.usedToday)) {
				parts.push(t("local.today") + " " + fmtPrice(local.usedToday));
			}
			if (typeof local.used7d === "number" && Number.isFinite(local.used7d)) {
				parts.push(t("local.week") + " " + fmtPrice(local.used7d));
			}
			if (parts.length === 0 && typeof local.plan === "string" && local.plan !== "") parts.push(local.plan);
			return parts.join(" · ");
		}

		/**
		 * 本地读数（kind=local）：整张卡片的悬浮说明。
		 * 第一行是来源，其后是「已用 / 总额」、每个额度包的余额、快照更新时间。
		 * 只列读到的字段；读不到就不写那一行。
		 */
		function localHint(local, t, lang, nowMs) {
			if (!local) return "";
			const lines = [];
			const unit = t("local.credits");
			const sourceKey = "local.source." + local.source;
			const source = t(sourceKey);
			lines.push(source === sourceKey ? String(local.source || "") : source);
			if (typeof local.used === "number" && typeof local.total === "number") {
				lines.push(t("local.used") + " " + fmtPrice(local.used) + " / " + fmtPrice(local.total) + " " + unit);
			}
			for (const w of Array.isArray(local.windows) ? local.windows : []) {
				if (!w || typeof w.remaining !== "number" || !Number.isFinite(w.remaining)) continue;
				const name = typeof w.name === "string" && w.name !== "" ? w.name : unit;
				const total = typeof w.total === "number" && Number.isFinite(w.total) ? " / " + fmtPrice(w.total) : "";
				lines.push(name + " " + fmtPrice(w.remaining) + total + " " + unit);
			}
			if (typeof local.updatedAt === "number" && Number.isFinite(local.updatedAt)) {
				const age = fmtDuration(Math.max(0, nowMs - local.updatedAt), lang);
				if (age !== null) lines.push(t("local.updated") + " " + age);
			}
			return lines.join("\n");
		}

		/**
		 * 百分比 → 整数字符串。null / 非数字是"没读到"，显示「—」而不是 0%
		 * （0% 是一个真实读数，含义完全相反）。
		 */
		function percentText(value) {
			if (value === null || value === undefined || value === "") return "—";
			const n = Number(value);
			if (!Number.isFinite(n)) return "—";
			// 订阅制（如千问 Token Plan）刚开月时百分比可能只有 0.0x%：整取整会把
			// 「用了一点点」显示成 0%，和「完全没用」分不开，所以 1% 以下保留两位小数。
			if (n > 0 && n < 1) return n.toFixed(2) + "%";
			return String(Math.round(n)) + "%";
		}

		// ---- 订阅用量窗口（一张卡片里同时显示多个档位）----
		/**
		 * 宿主的 usage.windows 已是归一后的 { key, percent, resetsAt }。这里只保留
		 * 数值有效的窗口，按固定顺序排列（5 小时 → 7 天 → Opus 7 天 → 30 天 →
		 * MCP 工具月额度 → 当前周期），未知 key 殿后；百分比缺失的窗口不画——宁可不显示，也不画一条 0%。
		 */
		const WINDOW_ORDER = ["5h", "7d", "7d-opus", "30d", "mcp", "cycle"];
		function usageWindows(account) {
			const usage = account && account.usage ? account.usage : null;
			const list = usage && Array.isArray(usage.windows) ? usage.windows : [];
			// 同 key 出现多次时保留已用百分比更高的那条（与宿主侧口径一致）。
			const byKey = new Map();
			for (const w of list) {
				if (!w || typeof w !== "object") continue;
				if (typeof w.percent !== "number" || !Number.isFinite(w.percent)) continue;
				const key = typeof w.key === "string" && w.key !== "" ? w.key : "cycle";
				const seen = byKey.get(key);
				if (seen !== undefined && seen.percent >= w.percent) continue;
				byKey.set(key, {
					key,
					percent: w.percent,
					resetsAt: typeof w.resetsAt === "number" && Number.isFinite(w.resetsAt) ? w.resetsAt : null,
					family: typeof usage.family === "string" && usage.family !== "" ? usage.family : null,
				});
			}
			const rank = (key) => {
				const i = WINDOW_ORDER.indexOf(key);
				return i === -1 ? WINDOW_ORDER.length : i;
			};
			return [...byKey.values()].sort((a, b) => rank(a.key) - rank(b.key));
		}

		/** 窗口 key → 本地化标签；词典里没有的通用时长（如 `1h` / `3d`）按语言拼。 */
		function windowLabel(t, key, lang) {
			const translated = t("accounts.window." + key);
			if (translated !== "accounts.window." + key) return translated;
			const hours = /^(\d+)h$/.exec(key);
			if (hours !== null) return lang === "en" ? hours[1] + "-hour" : hours[1] + " 小时";
			const days = /^(\d+)d$/.exec(key);
			if (days !== null) return lang === "en" ? days[1] + "-day" : days[1] + " 天";
			return key;
		}

		/**
		 * 周期短标签（横条行首，宽度有限）：统一用英文缩写，
		 * 短且与语言无关——`5H` / `7D` / `1M` / `OPUS` / `MCP` / `CYCLE`。
		 * 未知 key 按通用时长折算（1h → 1H、3d → 3D），仍不认得就原样大写。
		 */
		function windowBadge(key) {
			const fixed = { '5h': '5H', '7d': '7D', '30d': '1M', '7d-opus': 'OPUS', mcp: 'MCP', cycle: 'CYCLE' };
			if (fixed[key] !== undefined) return fixed[key];
			const hours = /^(\d+)h$/.exec(key);
			if (hours !== null) return hours[1] + 'H';
			const days = /^(\d+)d$/.exec(key);
			if (days !== null) return days[1] + 'D';
			return String(key).toUpperCase();
		}

		/** 单个窗口的悬浮说明：已用百分比 + 距重置的剩余时间。 */
		/**
		 * 悬浮说明里的配额族前缀：Antigravity 账号有两族独立限额（Claude 走
		 * anthropic，Gemini 走 google），数字一样时也得说清这是哪一族的。
		 */
		function familyHintPrefix(w) {
			if (w.family === "anthropic") return "Claude · ";
			if (w.family === "google") return "Gemini · ";
			return "";
		}

		function windowHint(w, t, lang) {
			const label = familyHintPrefix(w) + windowLabel(t, w.key, lang);
			const used = percentText(w.percent);
			const left = typeof w.resetsAt === "number" ? w.resetsAt - Date.now() : null;
			const span = left !== null && left > 0 ? fmtDuration(left, lang) : null;
			if (lang === "en") {
				return span !== null ? `${label}: ${used} used, resets in ${span}` : `${label}: ${used} used`;
			}
			if (span !== null) return `${label}：已用 ${used}，${span}后重置`;
			if (left !== null && left > 0) return `${label}：已用 ${used}，即将重置`;
			return `${label}：已用 ${used}`;
		}

		/** 用量比例（0–1，超出部分按满格画，不改写数字本身）。 */
		function usageRatio(percent) {
			return Math.max(0, Math.min(100, percent)) / 100;
		}

		/**
		 * 强调色的低饱和度版本：主题的 state 色直接上屏太亮眼（绿、黄尤甚），
		 * 统一按 55% 主题色 + 45% 中性灰混合——色相不变、饱和度约减半，
		 * 明暗两套主题都跟着变。指示灯与横条填充共用这一组值，
		 * 同一语义只有一种颜色。
		 */
		const desaturate = (token) => `color-mix(in srgb, ${token} 55%, #808080)`;

		/**
		 * 剩余额度填充的颜色：已用不到 80% 是绿色；80% 及以上是红色，
		 * 提醒剩余额度已经不多。已用部分（横条灰底）始终是灰色。
		 * 绿/红都取降低饱和度后的强调色——绿色与指示灯里的绿色是同一个值。
		 */
		function remainingColor(percent) {
			return percent >= 80 ? C.alert : C.idle;
		}

		// 主题变量（带兜底值）
		const C = {
			bg: "var(--dsw-alias-bg-layer-1, rgba(127,127,127,.12))",
			overlayBg: "var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-1, #fff))",
			activeBg: "var(--dsw-alias-bg-layer-2, rgba(127,127,127,.10))",
			// 卡片边框与侧边栏顶部「新会话」按钮同一套：0.5px、border-l3。
			cardBorder: "var(--dsw-alias-border-l3, rgba(127,127,127,.3))",
			track: "var(--dsw-alias-border-l1, rgba(127,127,127,.28))",
			label: "var(--dsw-alias-label-primary, #111)",
			sub: "var(--dsw-alias-label-secondary, rgba(0,0,0,.55))",
			// 错误文案保留主题错误色：它要表达"出问题了"，不做减饱和。
			err: "var(--dsw-alias-state-error-primary, rgb(200,40,40))",
			peak: desaturate("var(--dsw-alias-state-warn-primary, rgb(230,120,0))"),
			idle: desaturate("var(--dsw-alias-state-success-primary, rgb(34,160,80))"),
			// 剩余额度不足（已用 ≥80%）的弧色；错误文案仍用 err。
			alert: desaturate("var(--dsw-alias-state-error-primary, rgb(200,40,40))"),
			muted: "var(--dsw-alias-label-tertiary, rgba(0,0,0,.35))",
			// 已使用弧的浅灰：三级标签色与卡片底色混合，比三级标签色更浅；
			// 明暗两套主题都保持同一档对比度。
			used: "color-mix(in srgb, var(--dsw-alias-label-tertiary, #81858c) 48%, var(--dsw-alias-bg-layer-1, #fff))",
			// 徽章描边：比弧线更浅的一档灰，勾出轮廓但不抢数字。
			badgeBorder: "color-mix(in srgb, var(--dsw-alias-label-secondary, #61666b) 30%, var(--dsw-alias-bg-layer-1, #fff))",
		};

		const svgBase = {
			width: 12,
			height: 12,
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: "currentColor",
			strokeWidth: 2.2,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			style: { flex: "none", display: "block" },
		};
		// 输入：右箭头指向右边界（→|，数据进入边界）
		const IconIn = () => h("svg", svgBase,
			h("path", { d: "M20 4v16" }),
			h("path", { d: "M20 12H6" }),
			h("path", { d: "M10 7l5 5-5 5" }));
		// 输出：左边界发出右箭头（|→，数据从边界流出）
		const IconOut = () => h("svg", svgBase,
			h("path", { d: "M4 4v16" }),
			h("path", { d: "M4 12h14" }),
			h("path", { d: "M14 7l5 5-5 5" }));
		// 缓存：闪电（缓存命中，快）
		const IconCache = () => h("svg", svgBase,
			h("path", { d: "M13 2 3 14h7l-1 8 10-12h-7l1-8z" }));
		// 刷新：循环箭头
		const IconRefresh = () => h("svg", { ...svgBase, strokeWidth: 2 },
			h("path", { d: "M21 12a9 9 0 1 1-2.64-6.36" }),
			h("path", { d: "M21 3v6h-6" }));

		// 未配置 / 尚未写入等非故障类错误：在全部额度弹层里用次要文字色而不是红色。
		const MUTED_ERROR_CODES = new Set([
			"accountNoKey",
			"accountNoToken",
			"accountNoGrant",
			"localMissing",
			"localEmpty",
		]);
		// 这些错误代表根本没有可用配置/凭据，不回落显示上一次读数。
		const NO_STALE_ERROR_CODES = new Set([
			"accountNoApi",
			"accountNoKey",
			"accountNoToken",
			"accountNoGrant",
			"badKey",
		]);
		const LAST_GOOD_STORAGE_KEY = "dsh-deepseek-usage:lastGood:v1";

		function hasReadableQuota(kind, payload) {
			if (!payload || typeof payload !== "object") return false;
			if (kind === "balance") {
				return !!(payload.balance && typeof payload.balance.total === "number" && Number.isFinite(payload.balance.total));
			}
			if (kind === "usage" || kind === "oauth") {
				return usageWindows(payload).length > 0;
			}
			if (kind === "local") {
				return !!(payload.local && typeof payload.local.remaining === "number" && Number.isFinite(payload.local.remaining));
			}
			return false;
		}

		function antigravityFamilyGuess(model) {
			return /claude|sonnet|opus|haiku/i.test(String(model || "")) ? "anthropic" : "google";
		}

		function lastGoodKeyOf(providerId, opts = {}) {
			const id = typeof providerId === "string" ? providerId.trim().toLowerCase() : "";
			if (id === "") return "";
			if (id === "antigravity") {
				const explicit = opts && (opts.family === "anthropic" || opts.family === "google") ? opts.family : "";
				const family = explicit || antigravityFamilyGuess(opts && opts.model);
				return "antigravity:" + family;
			}
			return id;
		}

		function readLastGoodStore() {
			try {
				if (typeof localStorage === "undefined" || typeof localStorage.getItem !== "function") return {};
				const raw = localStorage.getItem(LAST_GOOD_STORAGE_KEY);
				if (!raw) return {};
				const parsed = JSON.parse(raw);
				return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
			} catch (e) {
				return {};
			}
		}

		function writeLastGoodStore(store) {
			try {
				if (typeof localStorage === "undefined" || typeof localStorage.setItem !== "function") return;
				localStorage.setItem(LAST_GOOD_STORAGE_KEY, JSON.stringify(store));
			} catch (e) { /* 存储不可用或配额满时仅保留内存副本 */ }
		}

		function staleHintText(errs, updatedAt, t, lang, nowMs) {
			const lines = [];
			const head = errs.length > 0 ? t("status.expired") + " · " + errs.join(" | ") : t("status.expired");
			lines.push(head);
			if (typeof updatedAt === "number" && Number.isFinite(updatedAt)) {
				const age = fmtDuration(Math.max(0, nowMs - updatedAt), lang);
				if (age !== null) lines.push(t("local.updated") + " " + age);
			}
			lines.push(t("status.clickRetry"));
			return lines.join("\n");
		}

		function expiredBadgeStyle(compact) {
			return {
				flex: "none",
				display: "inline-flex",
				alignItems: "center",
				gap: 3,
				padding: compact ? "0 4px" : "0 5px",
				borderRadius: 4,
				border: "0.5px solid color-mix(in srgb, " + C.peak + " 35%, transparent)",
				background: "color-mix(in srgb, " + C.peak + " 14%, transparent)",
				color: C.peak,
				fontSize: compact ? 9 : 10,
				fontWeight: 600,
				lineHeight: compact ? "13px" : "15px",
				whiteSpace: "nowrap",
			};
		}

		/**
		 * 向上展开的「全部额度」弹层。
		 * 外层带 paddingBottom: 6 的透明桥接区，与下方卡片顶边无缝相接，
		 * 指针从卡片直上移进弹层时不会离开包装容器，也就不会误触收起。
		 */
		function AllQuotasPopover(props) {
			const { items, loading, error, anchor, onRefresh, t, lang, nowMs } = props;
			const posStyle = anchor
				? {
					position: "fixed",
					left: anchor.left,
					width: anchor.width,
					bottom: Math.max(0, anchor.winH - anchor.top),
					paddingBottom: 6,
					zIndex: 1000,
					boxSizing: "border-box",
				}
				: {
					position: "absolute",
					left: 0,
					right: 0,
					bottom: "100%",
					paddingBottom: 6,
					zIndex: 1000,
					boxSizing: "border-box",
				};
			const maxHeight = anchor ? Math.min(380, Math.max(120, anchor.top - 16)) : 360;
			const panelStyle = {
				boxSizing: "border-box",
				width: "100%",
				maxHeight,
				overflowY: "auto",
				borderRadius: 10,
				border: "0.5px solid " + C.cardBorder,
				background: C.overlayBg,
				boxShadow: "0 8px 24px rgba(0, 0, 0, 0.16)",
				padding: "8px 8px",
				display: "flex",
				flexDirection: "column",
				gap: 4,
				color: C.label,
				fontSize: 12,
				lineHeight: "16px",
				cursor: "default",
				userSelect: "none",
			};

			const renderValue = (item) => {
				if (item.error) {
					return h("span", { style: { fontSize: 11, color: C.muted, flex: "none" } }, "—");
				}
				if (item.kind === "balance") {
					const b = item.balance;
					return h("span", {
						style: {
							fontWeight: 700,
							fontSize: 12,
							color: C.label,
							fontVariantNumeric: "tabular-nums",
							whiteSpace: "nowrap",
							flex: "none",
						},
					}, currencySymbol(b ? b.currency : "") + money(b ? b.total : null));
				}
				if (item.kind === "local") {
					const loc = item.local;
					return h("span", {
						style: {
							display: "inline-flex",
							alignItems: "baseline",
							gap: 3,
							whiteSpace: "nowrap",
							flex: "none",
						},
					},
						h("span", {
							style: { fontWeight: 700, fontSize: 12, color: C.label, fontVariantNumeric: "tabular-nums" },
						}, fmtPrice(loc ? loc.remaining : null)),
						h("span", { style: { fontSize: 10, color: C.sub } }, t("local.credits")));
				}
				if (item.kind === "unlimited") {
					return h("span", {
						style: {
							display: "inline-flex",
							alignItems: "baseline",
							gap: 3,
							whiteSpace: "nowrap",
							flex: "none",
						},
					},
						h("span", { style: { fontWeight: 700, fontSize: 13, color: C.label } }, "∞"),
						h("span", { style: { fontSize: 10, color: C.sub } }, t("all.unlimited")));
				}
				if (item.usage && typeof item.usage.plan === "string" && item.usage.plan !== "") {
					return h("span", {
						style: {
							fontSize: 10,
							color: C.sub,
							textTransform: "uppercase",
							letterSpacing: "0.02em",
							flex: "none",
							whiteSpace: "nowrap",
						},
					}, item.usage.plan);
				}
				return null;
			};

			const renderRow = (item) => {
				const itemStale = item.stale === true && hasReadableQuota(item.kind, item);
				const rows = (item.kind === "usage" || item.kind === "oauth") && (!item.error || itemStale) ? usageWindows(item) : [];
				const locSummary = item.kind === "local" && (!item.error || itemStale) ? localSummary(item.local, t) : "";
				const locTip = item.kind === "local" && (!item.error || itemStale) ? localHint(item.local, t, lang, nowMs) : undefined;
				const errMuted = item.errorCode && MUTED_ERROR_CODES.has(item.errorCode);
				const rowTip = itemStale
					? staleHintText(item.error ? [item.error] : [], item.lastUpdatedAt, t, lang, nowMs)
					: (locTip || undefined);
				const rowValueItem = itemStale ? { ...item, error: null } : item;
				return h("div", {
					key: item.key || item.id,
					style: {
						display: "flex",
						flexDirection: "column",
						gap: 3,
						padding: "5px 6px",
						borderRadius: 6,
						background: item.active ? C.activeBg : "transparent",
						minWidth: 0,
						cursor: itemStale ? "pointer" : "default",
					},
					title: rowTip,
					onClick: itemStale
						? (e) => {
							stopClick(e);
							if (onRefresh) onRefresh();
						}
						: undefined,
				},
					h("div", {
						style: {
							display: "flex",
							alignItems: "center",
							justifyContent: "space-between",
							gap: 8,
							minWidth: 0,
							opacity: itemStale ? 0.78 : 1,
						},
					},
						h("span", {
							style: {
								display: "inline-flex",
								alignItems: "center",
								gap: 5,
								minWidth: 0,
								flex: "1 1 auto",
							},
						},
							item.active
								? h("span", {
									style: {
										width: 5,
										height: 5,
										borderRadius: 999,
										background: itemStale ? C.peak : C.idle,
										flex: "none",
									},
									"aria-hidden": "true",
								})
								: null,
							h("span", {
								style: {
									fontSize: 11,
									fontWeight: item.active ? 600 : 500,
									color: item.error && errMuted && !itemStale ? C.sub : C.label,
									whiteSpace: "nowrap",
									overflow: "hidden",
									textOverflow: "ellipsis",
								},
							}, item.displayName || item.id),
							itemStale
								? h("span", { style: expiredBadgeStyle(true) }, t("status.expired"))
								: null),
						renderValue(rowValueItem)),
					rows.length > 0
						? h("div", { style: { display: "flex", flexDirection: "column", gap: 3, marginTop: 1, opacity: itemStale ? 0.78 : 1 } },
							rows.map((w) => {
								const hint = windowHint(w, t, lang);
								const remaining = Math.max(0, Math.min(100, 100 - w.percent));
								return h("div", {
									key: w.key,
									style: { display: "flex", alignItems: "center", gap: 6, minWidth: 0 },
									title: hint,
									role: "img",
									"aria-label": hint,
								},
									h("span", {
										style: {
											flex: "none",
											width: 34,
											fontSize: 9,
											lineHeight: "12px",
											fontWeight: 600,
											color: C.sub,
											whiteSpace: "nowrap",
											overflow: "hidden",
											textOverflow: "ellipsis",
										},
									}, windowBadge(w.key)),
									h("span", {
										style: {
											flex: "1 1 auto",
											minWidth: 0,
											height: 4,
											borderRadius: 2,
											background: C.used,
											overflow: "hidden",
											display: "block",
										},
									},
										h("span", {
											style: {
												display: "block",
												height: "100%",
												width: remaining + "%",
												minWidth: remaining > 0 ? 2 : 0,
												borderRadius: 2,
												background: remainingColor(w.percent),
											},
										})),
									h("span", {
										style: {
											flex: "none",
											width: 30,
											textAlign: "right",
											fontSize: 10,
											lineHeight: "12px",
											fontWeight: 600,
											color: C.sub,
											fontVariantNumeric: "tabular-nums",
										},
									}, Math.round(remaining) + "%"));
							}))
						: null,
					locSummary !== ""
						? h("div", {
							style: {
								fontSize: 10,
								lineHeight: "13px",
								color: C.sub,
								whiteSpace: "nowrap",
								overflow: "hidden",
								textOverflow: "ellipsis",
								fontVariantNumeric: "tabular-nums",
								opacity: itemStale ? 0.78 : 1,
							},
						}, locSummary)
						: null,
					item.error && !itemStale
						? h("div", {
							style: {
								fontSize: 10,
								lineHeight: "13px",
								color: errMuted ? C.sub : C.err,
								overflowWrap: "anywhere",
							},
						}, item.error)
						: null);
			};

			const stopClick = (e) => {
				if (e && typeof e.stopPropagation === "function") e.stopPropagation();
			};

			return h("div", { style: posStyle, onClick: stopClick },
				h("div", { style: panelStyle, role: "dialog", "aria-label": t("all.title") },
					h("div", {
						style: {
							display: "flex",
							alignItems: "center",
							justifyContent: "space-between",
							padding: "0 6px 2px 6px",
							gap: 6,
						},
					},
						h("span", { style: { fontSize: 11, fontWeight: 600, color: C.sub } }, t("all.title")),
						h("button", {
							type: "button",
							title: t("all.refresh"),
							"aria-label": t("all.refresh"),
							disabled: loading,
							style: {
								border: "none",
								background: "transparent",
								color: C.sub,
								padding: 2,
								display: "inline-flex",
								alignItems: "center",
								justifyContent: "center",
								borderRadius: 4,
								cursor: loading ? "default" : "pointer",
								opacity: loading ? 0.5 : 0.85,
							},
							onClick: (e) => {
								stopClick(e);
								if (onRefresh) onRefresh();
							},
						}, h(IconRefresh, null))),
					items === null && loading
						? h("div", { style: { padding: "6px 6px", fontSize: 11, color: C.sub } }, t("all.loading"))
						: items === null && error
							? h("div", { style: { padding: "6px 6px", fontSize: 11, color: C.err, overflowWrap: "anywhere" } }, error)
							: Array.isArray(items) && items.length === 0
								? h("div", { style: { padding: "6px 6px", fontSize: 11, color: C.sub } }, t("all.empty"))
								: (Array.isArray(items) ? items : []).map(renderRow)));
		}

		// ---- the widget -------------------------------------------------
		function UsageCell(props) {
			const ctx = props.ctx;
			const wide = !!props.wide;
			const [data, setData] = useState(null);
			const [error, setError] = useState("");
			// 倒计时走字用的心跳：每 30 秒 bump 一次，渲染时按当前时刻重算剩余时间。
			const [tick, setTick] = useState(0);
			const [holidayRanges, setHolidayRanges] = useState(() => HOLIDAY_RANGES);
			// 点击卡片向上展开「全部额度」弹层，移开鼠标收起。
			const [expanded, setExpanded] = useState(false);
			const [allItems, setAllItems] = useState(null);
			const [allLoading, setAllLoading] = useState(false);
			const [allError, setAllError] = useState("");
			const [anchor, setAnchor] = useState(null);
			const [refreshing, setRefreshing] = useState(false);
			const cardRef = useRef(null);
			const allSeq = useRef(0);
			const lastGoodRef = useRef(null);
			if (lastGoodRef.current === null) lastGoodRef.current = readLastGoodStore();
			// 放假日期表：组件实例自己的集合（不做成模块级可变对象——同一页面挂两个实例
			// 时会互相覆盖，峰谷判定会无声翻转）。
			const holidayDays = useMemo(() => expandHolidayRanges(holidayRanges), [holidayRanges]);
			const mounted = useRef(true);
			// 请求序号：只有最后一次请求的结果可以写进 state。心跳、点击、设置事件
			// 会并发触发 load()，慢的旧响应回来得更晚，会把新数据盖掉。
			const requestSeq = useRef(0);
			// 快速重试：阶梯下标 + 定时器（宿主刚起来、余额接口还没返回时，几秒后自己再看一眼）。
			const retryStep = useRef(0);
			const retryTimer = useRef(null);
			// 页面可见性：后台标签页不做心跳（宿主每次都会真打一次官方余额接口）。
		const visible = useRef(typeof document === "undefined" || document.visibilityState !== "hidden");
		const locale = ctx && ctx.locale;

		// ---- 跟随当前对话的模型选择 ----
		// 宿主标准钩子 useSessions 给出会话列表快照。用与 ui-session-status 相同的口径
		// 找主视图持有的会话（retainedBy.mainView > 0），再取它的 modelSelection 投影：
		// next（待生效选择，即选择器里当前选的）?? lastUsed（最近一次实际请求用的）。
		// 选择器返回原始字符串 provider\u0001model：Object.is 相等天然成立，
		// 不会因每次返回新对象而死循环；拿不到（没有会话/投影未到）返回 ""，
		// 请求就不带参数，宿主回退全局默认模型。
		const useSessionsHook = typeof props.useSessions === "function" ? props.useSessions : null;
		const sessionSelection = useSessionsHook
			? useSessionsHook((state) => {
				try {
					if (!state || !state.byId) return "";
					const row = Object.values(state.byId).find((r) => r && r.retainedBy && (r.retainedBy.mainView ?? 0) > 0);
					const id = row ? row.id : undefined;
					const proj = id != null && state.projectionsBySession ? state.projectionsBySession[id] : undefined;
					const ms = proj && proj.values ? proj.values.modelSelection : undefined;
					const sel = ms ? (ms.next ?? ms.lastUsed) : null;
					if (sel && typeof sel.provider === "string" && sel.provider !== "" && typeof sel.model === "string" && sel.model !== "") {
						return sel.provider + "\u0001" + sel.model;
					}
					return "";
				} catch (e) { return ""; }
			})
			: "";
		// load 的身份不随会话选择变化（不重建心跳）；请求时从 ref 取最新选择。
		const sessionSelectionRef = useRef(sessionSelection);
		sessionSelectionRef.current = sessionSelection;

		// 订阅语言变化（DSH locale 服务；不可用时按浏览器语言兜底）。
		const lcSnap = react.useSyncExternalStore(
				(cb) => (locale && typeof locale.subscribe === "function" ? locale.subscribe(cb) : () => {}),
				() => (locale && typeof locale.getSnapshot === "function" ? locale.getSnapshot() : FALLBACK_LOCALE_SNAPSHOT),
			);
			// 中文（zh / zh-*）用中文词典，其它语言一律英文。
			const lang = uiLang(lcSnap && lcSnap.active);
			// locale.bind(ns) 返回绑定命名空间的翻译函数；不可用时按语言取本地词典。
			const boundT = locale && typeof locale.bind === "function" ? locale.bind(NS) : null;
			const t = (key) => {
				try {
					if (boundT) {
						const v = boundT(key);
						if (typeof v === "string" && v !== key) return v;
					}
				} catch (e) { /* 词典不可用，回退本地词典 */ }
				return textOf(key, lang);
			};
			// 词典也放进 ref：load 的依赖保持稳定（不随语言重建心跳），
			// 但兜底文案仍能取到当前语言。
			const tRef = useRef(t);
			tRef.current = t;

			// 宿主还在后台忙（重启后首次余额、接口刚起来）时按 QUICK_RETRY_MS 阶梯补几次请求，
			// 让卡片几秒内收敛，不必等下一次心跳（POLL_MS）。失败同样按此节奏重试。
			// 判断依据只看"有没有拿到余额"，不依赖宿主内部字段。
			const cancelRetry = useCallback(() => {
				if (retryTimer.current !== null) {
					clearTimeout(retryTimer.current);
					retryTimer.current = null;
				}
			}, []);

			// 语言放进 ref：load 的身份不随语言变化，切中英文时不会重建心跳定时器、
			// 也不会让旧语言的在途请求回填到新语言的界面上。
			const langRef = useRef(lang);
			langRef.current = lang;

			// loadRef 让下面两个回调可以互相引用而不必谁先声明。
			const loadRef = useRef(null);

			/** 按 QUICK_RETRY_MS 阶梯安排一次补请求（用 ref 记录进度；卸载时清理）。 */
			const scheduleRetry = useCallback(() => {
				if (!mounted.current) return;
				const delay = QUICK_RETRY_MS[retryStep.current];
				if (delay === undefined) return;
				retryStep.current += 1;
				cancelRetry();
				retryTimer.current = setTimeout(() => {
					retryTimer.current = null;
					const run = loadRef.current;
					if (run) run();
				}, delay);
			}, [cancelRetry]);

		const load = useCallback(async (opts = {}) => {
			const seq = ++requestSeq.current;
			const refresh = !!(opts && opts.refresh);
			if (refresh) setRefreshing(true);
			try {
				let url = USAGE_PATH + "?lang=" + langRef.current;
				// 当前对话选了模型就带上：宿主按会话级 provider/model 查对应账户额度。
				const sel = sessionSelectionRef.current;
				if (sel) {
					const sep = sel.indexOf("\u0001");
					if (sep > 0) {
						url += "&provider=" + encodeURIComponent(sel.slice(0, sep)) + "&model=" + encodeURIComponent(sel.slice(sep + 1));
					}
				}
				if (refresh) url += "&refresh=1";
				const res = await fetch(url, { cache: "no-store" });
				let body = null;
					try {
						body = await res.json();
					} catch (e) {
						body = null;
					}
					if (!res.ok || body === null || typeof body !== "object" || body.ok !== true) {
						// 失败原因优先用宿主给的文案（未配置 Key / 余额接口异常，用户看得懂）；
						// 拿不到就用一句人话兜底——不把 HTTP 状态码这类传输细节摆到卡片上。
						throw new Error(body && typeof body.message === "string" && body.message !== "" ? body.message : tRef.current("error.refresh"));
					}
					// 过期响应直接丢弃：晚到的旧结果不能盖掉新数据，也不能把刚填好的
					// 余额整个抹成错误态。
					if (!mounted.current || seq !== requestSeq.current) return;
					// 仅缓存新鲜、无错误的真实额度读数，供后续失败或重启后展示「已过期」。
					const bodyKind = body.provider && typeof body.provider.kind === "string" ? body.provider.kind : "";
					const bodyErrs = Array.isArray(body.errors) ? body.errors : [];
					if (body.stale !== true && bodyErrs.length === 0 && hasReadableQuota(bodyKind, body)) {
						const storeKey = lastGoodKeyOf(body.provider && body.provider.id, {
							family: body.usage && body.usage.family,
							model: body.pricing && body.pricing.requested,
						});
						if (storeKey !== "") {
							const nextStore = { ...(lastGoodRef.current || {}) };
							nextStore[storeKey] = {
								provider: body.provider,
								balance: body.balance ?? null,
								usage: body.usage ?? null,
								local: body.local ?? null,
								tier: body.tier ?? null,
								next: body.next ?? null,
								peak: body.peak ?? false,
								updatedAt: typeof body.lastUpdatedAt === "number" ? body.lastUpdatedAt : (body.updatedAt ?? Date.now()),
							};
							lastGoodRef.current = nextStore;
							writeLastGoodStore(nextStore);
						}
					}
					setData(body);
					setError("");
					// 新鲜结果取消补请求并复位阶梯；宿主返回 stale 时按阶梯轻量重试，争取自动恢复。
					if (body.stale === true) {
						scheduleRetry();
					} else {
						cancelRetry();
						retryStep.current = 0;
					}
				} catch (e) {
					if (!mounted.current || seq !== requestSeq.current) return;
					const message = e instanceof Error ? e.message : String(e);
					setError(message.length > ERROR_MAX_CHARS ? message.slice(0, ERROR_MAX_CHARS) + "…" : message);
					scheduleRetry();
				} finally {
					if (mounted.current && seq === requestSeq.current && refresh) setRefreshing(false);
				}
			}, [cancelRetry, scheduleRetry]);

			loadRef.current = load;

			const measureAnchor = useCallback(() => {
				const el = cardRef.current;
				if (!el || typeof el.getBoundingClientRect !== "function" || typeof window === "undefined") {
					setAnchor(null);
					return;
				}
				const rect = el.getBoundingClientRect();
				const winW = window.innerWidth || 1024;
				const winH = window.innerHeight || 768;
				const width = Math.min(Math.max(rect.width, 240), Math.max(120, winW - 16));
				const left = Math.max(8, Math.min(rect.left, winW - width - 8));
				setAnchor({ left, top: rect.top, width, winH, winW });
			}, []);

			const loadAll = useCallback(async (opts = {}) => {
				const seq = ++allSeq.current;
				const refresh = !!(opts && opts.refresh);
				setAllLoading(true);
				try {
					let url = ALL_PATH + "?lang=" + langRef.current;
					const sel = sessionSelectionRef.current;
					if (sel) {
						const sep = sel.indexOf("\u0001");
						if (sep > 0) {
							url += "&provider=" + encodeURIComponent(sel.slice(0, sep)) + "&model=" + encodeURIComponent(sel.slice(sep + 1));
						}
					}
					if (refresh) url += "&refresh=1";
					const res = await fetch(url, { cache: "no-store" });
					let body = null;
					try { body = await res.json(); } catch (e) { body = null; }
					if (!res.ok || body === null || typeof body !== "object" || body.ok !== true) {
						throw new Error(body && typeof body.message === "string" && body.message !== "" ? body.message : tRef.current("all.error"));
					}
					if (!mounted.current || seq !== allSeq.current) return;
					setAllItems(Array.isArray(body.items) ? body.items : []);
					setAllError("");
				} catch (e) {
					if (!mounted.current || seq !== allSeq.current) return;
					const message = e instanceof Error ? e.message : String(e);
					setAllError(message.length > ERROR_MAX_CHARS ? message.slice(0, ERROR_MAX_CHARS) + "…" : message);
				} finally {
					if (mounted.current && seq === allSeq.current) setAllLoading(false);
				}
			}, []);

			// 展开时监听 Escape 关闭与窗口尺寸变化重算定位；折叠侧边栏时自动收起。
			useEffect(() => {
				if (!wide && expanded) setExpanded(false);
			}, [wide, expanded]);

			useEffect(() => {
				if (!expanded || typeof window === "undefined") return undefined;
				measureAnchor();
				const onResize = () => measureAnchor();
				const onKey = (e) => {
					if (e && e.key === "Escape") setExpanded(false);
				};
				window.addEventListener("resize", onResize);
				window.addEventListener("keydown", onKey);
				return () => {
					window.removeEventListener("resize", onResize);
					window.removeEventListener("keydown", onKey);
				};
			}, [expanded, measureAnchor]);

			// 语言切换后立刻按新语言重取一次：宿主返回的文案（余额/账户错误）要跟着
			// 换语言，不必等下一次心跳。用 ref 记录上一帧语言，挂载时不重复请求
			// （挂载 effect 已经 load 过），也不重建 30s 心跳定时器。
		const prevLangRef = useRef(lang);
		useEffect(() => {
			if (prevLangRef.current === lang) return;
			prevLangRef.current = lang;
			load();
		}, [lang, load]);

		// 当前对话的模型选择变化（切换会话、在输入框换模型/供应商）后立即重取：
		// 额度卡片跟随对话的 provider，不必等下一次心跳。挂载时 prevSelRef 初值
		// 等于当前值，不会重复请求；选择变化时复位快速重试阶梯，让新账户从头收敛。
		const prevSelRef = useRef(sessionSelection);
		useEffect(() => {
			if (prevSelRef.current === sessionSelection) return;
			prevSelRef.current = sessionSelection;
			retryStep.current = 0;
			load();
		}, [sessionSelection, load]);

		useEffect(() => {
			mounted.current = true;
			load();
				// 模型切换（写入 settings 触发 document-updated）时立即刷新，单价跟着变。
				let off = null;
				try {
					if (ctx && ctx.remote && typeof ctx.remote.$on === "function") {
						off = ctx.remote.$on("settings/document-updated", () => {
							load().catch(() => {});
						});
					}
				} catch (e) {
					off = null;
				}
				return () => {
					mounted.current = false;
					cancelRetry();
					try {
						if (typeof off === "function") off();
					} catch (e) { /* 忽略退订错误 */ }
				};
			}, [load, ctx, cancelRetry]);

			// ---- 放假日期表（宿主是唯一权威：启动时拉一次，只用于本地兜底计算）----
			// 浏览器侧必须镜像峰谷规则（无法 import 宿主模块），放假日期也就不该各写一份，
			// 否则放假那几天两边会算出不同结果。这里用组件自己的 holidayDays 集合，
			// 宿主返回的表覆盖内置镜像。
			useEffect(() => {
				let cancelled = false;
				(async () => {
					try {
						const res = await fetch(HOLIDAYS_PATH, { cache: "no-store" });
						let body = null;
						try { body = await res.json(); } catch (e) { body = null; }
						if (cancelled || !res.ok || !body || body.ok !== true) return;
						if (Array.isArray(body.ranges) && body.ranges.length > 0) setHolidayRanges(body.ranges);
					} catch (e) { /* 读不到就用内置表继续 */ }
				})();
				return () => { cancelled = true; };
			}, []);

			// 页面可见性：隐藏时停心跳，回到前台补一次。
			useEffect(() => {
				if (typeof document === "undefined") return;
				const onChange = () => {
					visible.current = document.visibilityState !== "hidden";
					if (visible.current) load().catch(() => {});
				};
				document.addEventListener("visibilitychange", onChange);
				return () => document.removeEventListener("visibilitychange", onChange);
			}, [load]);

			// 设置页保存映射后立即重取一次，不等到下一次心跳（否则看起来像没生效）。
			useEffect(() => {
				if (typeof window === "undefined" || typeof window.addEventListener !== "function") return undefined;
				const onConfig = () => { load().catch(() => {}); };
				window.addEventListener("dsh-usage:config-updated", onConfig);
				return () => window.removeEventListener("dsh-usage:config-updated", onConfig);
			}, [load]);

			// 心跳：每 POLL_MS 重算一次倒计时（setTick 触发重渲染）并重新取一次数。
			// 取数会带回最新的余额、峰谷状态与档单价，所以跨过峰谷切换点后单价与指示灯
			// 最多滞后一次心跳——不需要单独检测切换时刻。页面隐藏时不发请求。
			useEffect(() => {
				const timer = setInterval(() => {
					setTick((v) => v + 1);
					if (!visible.current) return;
					load().catch(() => {});
				}, POLL_MS);
				return () => clearInterval(timer);
			}, [load]);

			// 确定当前对话选中的 provider/model（用于精准匹配 lastGood，避免切换路由时串显示旧家额度）。
			const selSep = sessionSelection ? sessionSelection.indexOf("\u0001") : -1;
			const selectedProvider = selSep > 0 ? sessionSelection.slice(0, selSep) : "";
			const selectedModel = selSep > 0 ? sessionSelection.slice(selSep + 1) : "";
			const dataProviderIdRaw = data && data.provider && typeof data.provider.id === "string"
				? data.provider.id.trim().toLowerCase()
				: "";
			const selectedProviderLower = selectedProvider.trim().toLowerCase();
			const dataMatchesSelection = selectedProviderLower === ""
				|| (dataProviderIdRaw === selectedProviderLower
					&& (selectedProviderLower !== "antigravity"
						|| !data?.usage?.family
						|| data.usage.family === antigravityFamilyGuess(selectedModel)));
			const rawErrs = (dataMatchesSelection && Array.isArray(data && data.errors) ? data.errors : []).concat(error ? [error] : []);
			const rawErrorCode = dataMatchesSelection && data && typeof data.errorCode === "string" ? data.errorCode : null;
			const isNoStale = rawErrorCode !== null && NO_STALE_ERROR_CODES.has(rawErrorCode);
			const effectiveLookupId = selectedProvider || dataProviderIdRaw;
			const savedGood = (!isNoStale && effectiveLookupId !== "" && lastGoodRef.current)
				? lastGoodRef.current[lastGoodKeyOf(effectiveLookupId, { model: selectedModel })] ?? null
				: null;
			const inlineGood = dataMatchesSelection && data && hasReadableQuota(data.provider && data.provider.kind, data)
				? data
				: null;
			const fallbackGood = inlineGood ?? savedGood;
			const isStale = rawErrs.length > 0 && !isNoStale && fallbackGood !== null;
			const viewData = isStale ? fallbackGood : data;
			const staleUpdatedAt = isStale
				? (typeof fallbackGood.lastUpdatedAt === "number"
					? fallbackGood.lastUpdatedAt
					: (typeof fallbackGood.updatedAt === "number" ? fallbackGood.updatedAt : null))
				: null;

			const tier = viewData && viewData.tier ? viewData.tier : null;
			// 当前 provider 的查询能力：balance 显示金额，usage/oauth 显示订阅窗口，
			// none 表示这个 provider 没有可查的接口（卡片置空说明原因）。
			const kind = viewData && viewData.provider && typeof viewData.provider.kind === "string" ? viewData.provider.kind : "balance";
			const lead = accountLead(kind, viewData, t);
			const symbol = lead.symbol;
			const amount = lead.value;
			// 本地读数（豆包驿站 / WorkBuddy 桥）：单位跟在数字后面、用量摘要放右下角，
			// 两者都只在 kind=local 且宿主真的给了数字时渲染。
			const localInfo = viewData && viewData.local && typeof viewData.local === "object" ? viewData.local : null;
			const localUnit = kind === "local" ? t("local.credits") : "";
			const localSummaryText = kind === "local" ? localSummary(localInfo, t) : "";
			// 不限额度（本地模型）：∞ 右侧跟一个轻量标签，卡片悬浮说明与折叠态也用它。
			const unlimitedCaption = kind === "unlimited" ? t("unlimited.label") : "";
			const unlimitedHint = kind === "unlimited" ? t("unlimited.hint") : "";
			// 订阅用量：把宿主返回的每个窗口都画出来（横向进度条 + 周期标签 + 百分比），
			// 同一张卡片里并列显示 5 小时 / 周 / 月等多个档位，而不是只显示最紧的
			// 那一个。窗口读不到数值时回退成下面的 accountLead 兜底行。
			const usageRows = kind === "usage" || kind === "oauth" ? usageWindows(viewData) : [];
			// 档单价：宿主已按 provider + 模型查过价格表，known=false 表示"这个模型的价格
			// 插件不知道"，单价行不渲染。数据还没到（tier 为 null）时同样不显示——宁可
			// 少显示，也不要显示 0。
			const priced = !!tier && tier.known !== false;
			// provider 身份：本地兜底算倒计时、以及旧宿主响应的兼容判断都要用。
			// provider 字段缺失是老宿主的响应，按 DeepSeek 处理。
			const providerId = viewData && viewData.provider && typeof viewData.provider.id === "string"
				? viewData.provider.id.trim().toLowerCase()
				: "";
			const officialProvider = providerId === "" || ["deepseek-official", "deepseek-account", "deepseek"].includes(providerId);
			// 分时段计费：DeepSeek 的峰谷、其它 provider 的高峰/优惠时段都折算成
			// tier.window（'peak' 贵的一侧 / 'idle' 便宜的一侧）；null 表示全天一价，
			// 卡片只画单价行，不画指示灯与倒计时。订阅制路由上的 DeepSeek 模型也会
			// 由宿主填入时段（单价仍然 known=false），所以这张卡片也能显示峰谷灯。
			//
			// tier.window 是新宿主才有的字段：**旧宿主**（宿主进程没重启、只刷新了页面）
			// 的响应里没有它。那种情况退回旧口径——DeepSeek 官方模型照旧带峰谷指示灯，
			// 否则"刷新页面后指示灯凭空消失"。
			const hasWindows = !!tier && (tier.window === undefined ? priced && officialProvider : !!tier.window);
			// 只有拿不到任何上次成功读数时才置空卡片显示红字；有上次读数时保持显示并标「已过期」。
			const errs = rawErrs;
			const blanked = rawErrs.length > 0 && !isStale;
			// 每次渲染都以"当前时刻"求剩余时间；tick 每 30 秒 bump 一次触发这次重算。
			const nowMs = Date.now();
			const staleTip = isStale ? staleHintText(errs, staleUpdatedAt, t, lang, nowMs) : "";
			// 本地读数（kind=local）的悬浮说明：来源、已用 / 总额、每个额度包、更新时间。
			const localHintText = kind === "local" ? localHint(localInfo, t, lang, nowMs) : "";
			const nextAt = (() => {
				const raw = viewData && viewData.next ? Number(viewData.next.at) : NaN;
				// 宿主给的切换时刻必须还在将来：旧响应或时钟漂移会让它落在过去，
				// 那样悬浮说明里的时长会卡在 switching。
				if (Number.isFinite(raw) && raw > nowMs) return raw;
				// 只有"有计费区间 + DeepSeek 官方口径"才在本地重算；其它 provider 的
				// 时段表只在宿主里，本地没有镜像，不做猜测。
				if (!hasWindows || !officialProvider) return null;
				const age = viewData && Number(viewData.updatedAt) > 0 ? Math.max(0, nowMs - Number(viewData.updatedAt)) : 0;
				const local = nextChange(nowMs - age, holidayDays);
				return local.at !== null && local.at > nowMs ? local.at : null;
			})();
			void tick; // tick 只用来触发重渲染，值本身不参与计算
			// 计费区间切换的悬浮说明：指示灯本身只有颜色，指针悬停时用一句完整的话
			// 讲清"离贵/便宜的那档价还有多久"。拿不到切换时刻时退化成当前区间名，
			// 不足 1 分钟时说"即将切换"，都不拼数字。
			const statusText = viewData && viewData.peak ? t("status.peak") : t("status.idle");
			const switchHint = (() => {
				if (!hasWindows) return statusText;
				if (nextAt === null) return statusText;
				const span = fmtDuration(nextAt - nowMs, lang);
				if (span === null) return t("hint.switching");
				return `${t(viewData && viewData.peak ? "hint.idle" : "hint.peak")} ${span}`;
			})();
			// 圆点本身用 SVG 画圆，不用 CSS 圆角：8px 盒子的 border-radius 在宿主
			// 渲染层会被画成"圆角方"（实测半径只有设定值的七八成），而同样尺寸的
			// SVG 圆是标准圆。颜色写进 style（color-mix() 在 presentation attribute
			// 上不如 CSS 属性可靠，仪表盘弧同理）。
			const dotColor = viewData ? (viewData.peak ? C.peak : C.idle) : C.muted;
			const dotCircle = (color) => h("svg", {
				width: 8,
				height: 8,
				viewBox: "0 0 8 8",
				style: { display: "block" },
				"aria-hidden": "true",
			}, h("circle", { cx: 4, cy: 4, r: 4, style: { fill: color } }));
			// 圆点只是 8×8 的定位盒子，自身不画任何东西（没有底色，也没有阴影）。
			const dot = {
				width: 8,
				height: 8,
				flex: "none",
			};
			// 区间指示灯：余额卡片放在金额行右侧；订阅卡片叠在右上角（仪表盘占满一行）。
			// 倒计时只放在悬浮说明里，不再占卡片的一行宽度。
			const scheduleDot = (style) => hasWindows && h("span", {
				style: { ...dot, ...style },
				title: switchHint,
				role: "img",
				"aria-label": statusText,
			}, dotCircle(dotColor));
			// 圆点自身不带说明（历史上 title 里塞过价格表路径等内部信息，已删除）；
			// 它只表达"现在是高峰还是空闲"，说明文字挂在外层那一组上（见 switchHint）。
			// 点击卡片：展开/收起全部额度弹层；已过期或报错时点击强制跳过缓存重新读取。
			const onCardClick = () => {
				if (isStale || blanked) {
					retryStep.current = 0;
					load({ refresh: true }).catch(() => {});
					loadAll({ refresh: true }).catch(() => {});
				}
				if (expanded) {
					setExpanded(false);
					return;
				}
				measureAnchor();
				setExpanded(true);
				if (!(isStale || blanked)) {
					loadAll().catch(() => {});
					load().catch(() => {});
				}
			};
			const onWrapperLeave = () => {
				if (expanded) setExpanded(false);
			};
			const onRefreshAll = () => {
				retryStep.current = 0;
				loadAll({ refresh: true }).catch(() => {});
				load({ refresh: true }).catch(() => {});
			};
			const onRetryBadgeClick = (e) => {
				if (e && typeof e.stopPropagation === "function") e.stopPropagation();
				retryStep.current = 0;
				load({ refresh: true }).catch(() => {});
				loadAll({ refresh: true }).catch(() => {});
			};
			const wrapperStyle = {
				position: "relative",
				flex: "1 1 100%",
				minWidth: 0,
				marginTop: 4,
			};
			const popover = expanded
				? h(AllQuotasPopover, {
					items: allItems,
					loading: allLoading,
					error: allError,
					anchor,
					onRefresh: onRefreshAll,
					t,
					lang,
					nowMs,
				})
				: null;

			// 订阅用量形态下 symbol 是窗口标签（如「5 小时」），字号随正文，
			// 不再用 24px 的货币符号尺寸——标签比符号长，放大后会挤掉百分比。
			const usageLead = kind === "usage" || kind === "oauth";
			const leadStyle = usageLead
				? { fontWeight: 600, fontSize: 12, color: C.sub, lineHeight: "28px", marginRight: 1, flex: "none", whiteSpace: "nowrap" }
				: { fontWeight: 700, fontSize: 24, color: C.label, lineHeight: "28px", marginRight: 3, flex: "none" };
			const amountStyle = { fontWeight: 700, fontSize: 24, color: C.label, lineHeight: "28px", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };

			// 折叠态（图标栏）：内容宽 36px（侧边栏 56px − 折叠态左右各 10px 内边距），
			// 只容得下峰谷指示灯，没有外框也没有底色（直接坐在侧边栏背景上）。
			// 指示灯仍是"点击刷新"的落点。
			// 渲染条件：这个 provider 有可查的账户接口（kind 不是 none），或已经报了真错误。
			// 二者都不成立时这个栏里没有任何有意义的内容，整块不渲染。
			// 账户读不到时圆点用错误色——绿灯会被读成"一切正常"；但 `kind === 'none'`
			// 不是错误（插件本就不查它），那种情况用中性灰点。
			if (!wide) {
				if (kind === "none" && !blanked) return null;
				const failed = blanked && kind !== "none";
				const neutral = kind === "none";
				// 本地读数（豆包驿站 / WorkBuddy 桥）没有计费时段可言：折叠态用中性灰点，
				// 说明换成"来源 + 余量"，不拿峰谷文案冒充。
				const localFolded = kind === "local";
				const unlimitedFolded = kind === "unlimited";
				const looseFolded = localFolded || unlimitedFolded;
				const foldedHint = localFolded
					? (localHintText !== "" ? localHintText : t("card.label"))
					: unlimitedFolded ? unlimitedHint : switchHint;
				return h("div", {
					style: {
						boxSizing: "border-box",
						flex: "none",
						padding: "4px 8px",
						cursor: "pointer",
						display: "flex",
						flexDirection: "row",
						alignItems: "center",
						userSelect: "none",
					},
					role: "button",
					tabIndex: 0,
					"aria-label": t("card.label"),
					// 折叠态只有指示灯：说明挂在整块上，指到图标就出"离峰/谷价还有多久"。
					title: failed ? t("status.error") : (isStale ? staleTip : (neutral ? t("status.unavailable") : foldedHint)),
					onClick: () => load({ refresh: isStale || failed }).catch(() => {}),
					onKeyDown: (e) => {
						if (e.key === "Enter" || e.key === " ") {
							e.preventDefault();
							load({ refresh: isStale || failed }).catch(() => {});
						}
					},
				}, h("span", {
					style: dot,
					role: "img",
					"aria-label": failed
						? t("status.error")
						: (isStale
							? t("status.expired")
							: (neutral
								? t("status.unavailable")
								: (unlimitedFolded ? unlimitedHint : (localFolded ? t("card.label") : statusText)))),
				}, dotCircle(failed ? C.err : (isStale ? C.peak : (neutral || looseFolded ? C.muted : dotColor)))));
			}

			// 只有"账户类错误"（未配置密钥 / 接口或网络失败 / 该 provider 没有可查
			// 接口）才走到这里：卡片置空、只显示原因文字，不画读数/单价/圆点/倒计时。
			// minHeight 兜住常态卡片高度（CARD_MIN_HEIGHT），侧边栏不跳动；
			// 文字多行时卡片自然变高。
			// 注意：这里不显示任何插件内部信息（取价路径、放假日期来源），历史上那批
			// 良性提示已随"去技术化"一起删除。
			// 折叠态（!wide）早在上面就返回了：它只有峰谷指示灯，没有文字空间。
			if (blanked) {
				// 配色分流：`kind === 'none'` 不是错误——本插件就没打算查这个提供商，
				// 用户的账户没有任何问题。把它标红会让人以为出故障了，所以用常规
				// 次要文字色陈述事实；只有真去查过并失败（网络/认证/形状不认）才用红色。
				const unsupported = kind === "none";
				const reasonStyle = {
					color: unsupported ? C.sub : C.err,
					fontSize: 12,
					lineHeight: "16px",
					whiteSpace: "pre-wrap",
					overflowWrap: "anywhere",
				};
				const cardStyle = {
					boxSizing: "border-box",
					width: "100%",
					minWidth: 0,
					minHeight: CARD_MIN_HEIGHT,
					padding: "8px 10px",
					borderRadius: 10,
					border: "0.5px solid " + C.cardBorder,
					background: C.bg,
					color: C.label,
					userSelect: "none",
					display: "flex",
					flexDirection: "column",
					justifyContent: "center",
					gap: 3,
					fontSize: "12px",
					lineHeight: "15px",
				};
				// 不支持的路由可以现场去映射：原因下面给一个直达「DeepSeek 用量」设置页的
				// 按钮；宿主没有设置外壳（旧版本 / 未认证页面）时不渲染，避免死按钮。
				if (unsupported) {
					const canMap = canOpenUsageSettings(ctx);
					return h("div", { style: wrapperStyle, onMouseLeave: onWrapperLeave },
						popover,
						h("div", { ref: cardRef, style: { ...cardStyle, gap: 6 } },
							h("div", {
								style: { ...reasonStyle, cursor: "pointer" },
								role: "button",
								tabIndex: 0,
								"aria-label": t("card.label"),
								"aria-expanded": expanded,
								onClick: onCardClick,
								onKeyDown: (e) => {
									if (e.key === "Enter" || e.key === " ") {
										e.preventDefault();
										onCardClick();
									}
								},
							}, errs.join(" | ")),
							canMap
								? h("button", {
									type: "button",
									style: {
										alignSelf: "flex-start",
										boxSizing: "border-box",
										height: 22,
										padding: "0 8px",
										borderRadius: 6,
										border: "0.5px solid " + C.cardBorder,
										background: "transparent",
										color: C.label,
										font: "inherit",
										fontSize: 11,
										lineHeight: "20px",
										cursor: "pointer",
									},
									onClick: (e) => {
										if (e && typeof e.stopPropagation === "function") e.stopPropagation();
										openUsageSettings(ctx);
									},
								}, t("status.mapAction"))
								: null,
						));
				}
				return h("div", { style: wrapperStyle, onMouseLeave: onWrapperLeave },
					popover,
					h("div", {
						ref: cardRef,
						style: { ...cardStyle, cursor: "pointer" },
						role: "button",
						tabIndex: 0,
						"aria-label": t("card.label"),
						"aria-expanded": expanded,
						onClick: onCardClick,
						onKeyDown: (e) => {
							if (e.key === "Enter" || e.key === " ") {
								e.preventDefault();
								onCardClick();
							}
						},
					}, h("div", { style: reasonStyle }, errs.join(" | "))));
			}

			// 单价组（图标 + 数字）：说明文字统一挂在下面的单价行上，命中区覆盖整行——鼠标
			// 落在数字上也出说明，不必精确指到那个小图标。
			const Price = (icon, value) =>
				h("span", { style: { display: "inline-flex", alignItems: "center", gap: 3, minWidth: 0, color: C.sub, whiteSpace: "nowrap" } },
					h("span", { style: { display: "inline-flex", alignItems: "center" }, "aria-hidden": "true" }, icon),
					h("span", { style: { fontWeight: 600 } }, fmtPrice(value)));

			// 单价行的悬浮说明：卡片上只有「图标 + 数字」，读不出单位也读不出三个档位分别
			// 指什么，所以整行共用一条 tooltip。单位是「每百万 tokens」，币种跟价格表走
			// （DeepSeek / Kimi 国内站 / MiniMax 国内站是人民币，Z.ai、OpenRouter 是美元）。
			// 原生 tooltip 不会自动折行，这里显式分两行：第一行讲单位，第二行给三个档位
			// ——侧边栏放不下时也不至于被拉成一长条。
			const priceCurrency = tier && typeof tier.currency === "string" && tier.currency !== "" ? tier.currency : "CNY";
			const priceUnitKey = "currency." + priceCurrency;
			const priceUnitText = t(priceUnitKey);
			const priceUnit = priceUnitText === priceUnitKey ? priceCurrency : priceUnitText;
			const priceTooltip = () => [
				t("price.perMillion"),
				[
					`${t("price.input")} ${fmtPrice(tier.input)} ${priceUnit}`,
					`${t("price.cache")} ${fmtPrice(tier.cacheRead)} ${priceUnit}`,
					`${t("price.output")} ${fmtPrice(tier.output)} ${priceUnit}`,
				].join(" / "),
			].join("\n");

			// 金额行：账户读数 + 右侧「倒计时 + 峰谷圆点」。
			// 倒计时与圆点放在同一个 flex 行里、alignItems:center，两者圆心必然重合；
			// 整组 alignSelf:flex-start + 负 margin，让圆点距卡片顶/右各 8px。
			// 两个反面做法都试过并实测过：
			//   · alignSelf:center → 圆点被压到卡片中线，不再是"右上角"；
			//   · paddingTop:6    → 金额行被撑高，卡片被撑大，圆点反而更靠下。
			// 金额行只放余额读数，在卡片内容区里竖向居中；单价行绝对定位在右下角，
			// 不再占据流式高度，因此金额能真正落在卡片竖直中线上。
			// 右侧留出单价行的宽度，长余额（¥1234567.89）用省略号截断，不会压到单价。
			// 有单价行时金额整体右移 10px，收窄它与右下角单价之间的空白。
			const balanceRow = h("div", {
				style: {
					display: "flex",
					alignItems: "baseline",
					minHeight: 28,
					minWidth: 0,
					gap: 6,
					paddingLeft: priced ? 10 : 0,
					paddingRight: priced ? 104 : 0,
				},
			},
				symbol === "" ? null : h("span", { style: leadStyle }, symbol),
				h("span", { style: amountStyle }, amount),
				// 不限额度的轻量标签（「无限额度」/「Unlimited」）：与 ∞ 同一基线、小一号。
				unlimitedCaption !== ""
					? h("span", {
						style: {
							fontWeight: 600,
							fontSize: 12,
							color: C.sub,
							lineHeight: "28px",
							flex: "none",
							whiteSpace: "nowrap",
						},
					}, unlimitedCaption)
					: null,
				// 本地读数的单位（「积分」/「credits」）：跟数字同一基线、比数字小一号，
				// 不像货币符号那样单独占一个 24px 的字形位。
				kind === "local" && localUnit !== ""
					? h("span", {
						style: {
							fontWeight: 600,
							fontSize: 12,
							color: C.sub,
							lineHeight: "28px",
							flex: "none",
							whiteSpace: "nowrap",
						},
					}, localUnit)
					: null,
				// 本地读数的用量摘要靠右放：豆包驿站是套餐名，WorkBuddy 是「今日 X · 7 天 Y」。
				// 与金额同一基线，卡片高度不变；放不下时用省略号截断，不换行把卡片撑高。
				kind === "local" && localSummaryText !== ""
					? h("span", {
						style: {
							marginLeft: "auto",
							paddingLeft: 6,
							minWidth: 0,
							flex: "0 1 auto",
							fontWeight: 500,
							fontSize: 11,
							color: C.sub,
							fontVariantNumeric: "tabular-nums",
							whiteSpace: "nowrap",
							overflow: "hidden",
							textOverflow: "ellipsis",
						},
						title: localHintText,
					}, localSummaryText)
					: null);

		// 订阅用量：每个窗口一行横向进度条。灰底是已经用掉的额度，绿色填充是
		// 尚未使用的部分；剩余填充在已用 ≥ 80% 时变红。行首是周期缩写标签，
		// 行尾是剩余百分比（与填充同一口径）；完整的已用百分比与重置时间在
		// 悬浮说明里。多行纵向堆叠、在卡片里竖向居中。
		const BAR_HEIGHT = 6;
		// 右上角指示灯占位：固定 16px。指示灯是否渲染取决于宿主有没有给计费区间
		// （数据加载前后、不同模型之间都会变），但让位宽度必须恒定，否则横条
		// 会随指示灯的显隐伸缩——这里始终保留 16px。
		const scheduleInset = 16;
		const usageGrid = h("div", {
			style: {
				display: "flex",
				flexDirection: "column",
				justifyContent: "center",
				gap: 6,
				minWidth: 0,
				width: "100%",
				boxSizing: "border-box",
				paddingRight: scheduleInset,
			},
		}, usageRows.map((w) => {
			const hint = windowHint(w, t, lang);
			const remaining = Math.max(0, Math.min(100, 100 - w.percent));
			return h("div", {
				key: w.key,
				style: { display: "flex", alignItems: "center", gap: 6, minWidth: 0 },
				title: hint,
				role: "img",
				"aria-label": hint,
			},
				// 周期标签：固定宽度，长缩写（OPUS / CYCLE）用省略号截断，
				// 不挤压横条。
				h("span", {
					style: {
						flex: "none",
						width: 34,
						fontSize: 10,
						lineHeight: "14px",
						fontWeight: 600,
						color: C.sub,
						whiteSpace: "nowrap",
						overflow: "hidden",
						textOverflow: "ellipsis",
					},
				}, windowBadge(w.key)),
				// 横条：灰底 = 已用，填充 = 剩余。填充宽度按剩余百分比；
				// 剩余 > 0 但不足 2px 时给 2px 最小宽，避免"还有一点点"画成空条
				// （与旧仪表盘圆头弧的视觉兜底同一意图）。颜色写在 style 里：
				// color-mix() 在 presentation attribute 上不如 CSS 属性稳妥。
				h("span", {
					style: {
						flex: "1 1 auto",
						minWidth: 0,
						height: BAR_HEIGHT,
						borderRadius: BAR_HEIGHT / 2,
						background: C.used,
						overflow: "hidden",
						display: "block",
					},
				},
					h("span", {
						style: {
							display: "block",
							height: "100%",
							width: remaining + "%",
							minWidth: remaining > 0 ? 2 : 0,
							borderRadius: BAR_HEIGHT / 2,
							background: remainingColor(w.percent),
						},
					})),
				// 行尾数字是「剩余量」而不是已用量（绿色/红色填充表示的也是剩余），
				// 去掉百分号；完整的已用/剩余百分比与重置时间在悬浮说明里。
				h("span", {
					style: {
						flex: "none",
						width: 24,
						textAlign: "right",
						fontSize: 12,
						lineHeight: "14px",
						fontWeight: 700,
						color: C.label,
						fontVariantNumeric: "tabular-nums",
					},
				}, String(Math.round(remaining))));
		}));

			const staleBanner = isStale
				? h("div", {
					style: {
						display: "flex",
						alignItems: "center",
						gap: 6,
						minWidth: 0,
						marginBottom: 2,
						paddingRight: hasWindows ? scheduleInset : 0,
					},
				},
					h("button", {
						type: "button",
						style: {
							...expiredBadgeStyle(false),
							cursor: "pointer",
							fontFamily: "inherit",
						},
						title: staleTip,
						"aria-label": staleTip,
						onClick: onRetryBadgeClick,
					},
						refreshing ? t("status.retrying") : t("status.expired"),
						h(IconRefresh, null)),
					(() => {
						if (typeof staleUpdatedAt !== "number" || !Number.isFinite(staleUpdatedAt)) return null;
						const age = fmtDuration(Math.max(0, nowMs - staleUpdatedAt), lang);
						if (age === null) return null;
						return h("span", {
							style: {
								fontSize: 10,
								lineHeight: "14px",
								color: C.muted,
								whiteSpace: "nowrap",
								overflow: "hidden",
								textOverflow: "ellipsis",
							},
						}, age);
					})())
				: null;

			return h("div", { style: wrapperStyle, onMouseLeave: onWrapperLeave },
				popover,
				h("div", {
					ref: cardRef,
					style: {
						boxSizing: "border-box",
						width: "100%",
						minWidth: 0,
						// 两种卡片同高（60px 起）。订阅卡是纵向堆叠的横条行，上下对称
						// 内边距 + justifyContent:center 让行组落在卡片中线上；窗口多于
						// 两行时卡片自然长高。余额卡上下各 6px。
						padding: usageRows.length > 0 || isStale ? "8px 10px" : "6px 10px",
						minHeight: 60,
						borderRadius: 10,
						border: "0.5px solid " + C.cardBorder,
						background: C.bg,
						color: C.label,
						cursor: "pointer",
						userSelect: "none",
						display: "flex",
						flexDirection: "column",
						justifyContent: "center",
						gap: 2,
						position: "relative",
						fontSize: "12px",
						lineHeight: "15px",
					},
					role: "button",
					tabIndex: 0,
					"aria-label": t("card.label"),
					"aria-expanded": expanded,
					// 已过期时优先展示过期原因与点击刷新提示；否则按原逻辑展示本地读数/无限额度说明。
					...(
						isStale
							? { title: staleTip }
							: kind === "unlimited"
								? { title: unlimitedHint }
								: kind === "local" && localHintText !== ""
									? { title: localHintText }
									: {}
					),
					onClick: onCardClick,
					onKeyDown: (e) => {
						if (e.key === "Enter" || e.key === " ") {
							e.preventDefault();
							onCardClick();
						}
					},
				},
					staleBanner,
					// 余额形态画金额行；订阅形态画多窗口行（同一张卡片，不拆成多张）。
					h("div", { style: { minWidth: 0, opacity: isStale ? 0.78 : 1 } },
						usageRows.length > 0 ? usageGrid : balanceRow),
					// 区间指示灯：两种卡片都叠在同一位置（距卡片顶/右各 8px），
					// 位置只由卡片边框决定，不受金额行/横条行高度影响。
					scheduleDot({ position: "absolute", top: 7, right: 7 }),
					// 单价行：当前档单价，绝对定位在卡片右下角。价格表里没有的模型
					// （known=false）整行不渲染——表外数字与它们的实际账单无关。
					// 订阅制不按 token 计价，即使命中了价格表也不显示单价行。
					// 绝对定位不参与卡片高度计算：金额行因此能在卡片里竖直居中，
					// 底部也不会空出比顶部更多的一截。
					// 用 flex-end 而不是 space-between：容器只有一个子元素时 space-between 会把它
					// 推到最左侧（0.6.0 的回归点）。
					priced && usageRows.length === 0 && h("span", {
						style: {
							position: "absolute",
							right: 9,
							bottom: 4,
							display: "flex",
							alignItems: "center",
							justifyContent: "flex-end",
							gap: 6,
							minWidth: 0,
						},
						title: priceTooltip(),
					},
						h("span", { style: { display: "inline-flex", alignItems: "center", gap: 5, flex: "none" } },
							Price(h(IconIn, null), tier.input),
							Price(h(IconCache, null), tier.cacheRead),
							Price(h(IconOut, null), tier.output)))));
		}

		// ---- 设置页：OAuth 订阅令牌 --------------------------------------
		// 渲染在设置面板「DeepSeek 用量」页里，紧跟在「提供商映射」编辑器之后。
		// 内容来自宿主的 GET /api/deepseek-usage/accounts：这个 DSH 检测到，或有映射目标
		// 指向 Claude Code / Codex 时才有对应条目；令牌经 POST /token 写入凭证服务，
		// 响应里永不回传，因此这里只显示"已填写 / 未填写"。
		const ACCOUNTS_PATH = "/api/deepseek-usage/accounts";
		const TOKEN_PATH = "/api/deepseek-usage/token";
		/**
		 * OAuth 提供商的令牌来源说明 key（token.source.<key>）。
		 * 按 provider 路由 id 映射：接口返回的是 `anthropic` / `openai-codex`，
		 * 词典里按刻意的短名命名（claude / codex）。`chatgpt-codex` 是第三方
		 * Codex 插件注册同一家订阅接口时用的路由 id，指向同一份令牌说明。
		 */
		const TOKEN_SOURCE_KEYS = { anthropic: "claude", "openai-codex": "codex", "chatgpt-codex": "codex" };

		function OAuthTokenSection(props) {
			const t = props.t;
			// null = 还在读；[] = 没有检测到 OAuth 路由（整块不渲染）；
			// failed = 宿主路由读不到（给出说明，而不是静默消失）。
			const [providers, setProviders] = useState(null);
			const [failed, setFailed] = useState(false);
			const [draft, setDraft] = useState({});
			const [accountDraft, setAccountDraft] = useState({});
			const [saving, setSaving] = useState("");
			const [notice, setNotice] = useState("");
			const mountedRef = useRef(true);

			useEffect(() => () => { mountedRef.current = false; }, []);

			const load = useCallback(async () => {
				try {
					const res = await fetch(ACCOUNTS_PATH, { cache: "no-store" });
					let body = null;
					try { body = await res.json(); } catch (e) { body = null; }
					if (!mountedRef.current) return;
					if (!res.ok || !body || body.ok !== true) {
						setFailed(true);
						return;
					}
					setFailed(false);
					setProviders(Array.isArray(body.oauth) ? body.oauth : []);
				} catch (e) {
					if (mountedRef.current) setFailed(true);
				}
			}, []);

			useEffect(() => { load().catch(() => {}); }, [load]);

			// 映射保存后宿主会把目标 OAuth 提供商带进 /accounts 的 oauth 列表：
			// 收到配置更新事件就重读，令牌框随即出现（或随映射删除而消失）。
			useEffect(() => {
				if (typeof window === "undefined" || typeof window.addEventListener !== "function") return undefined;
				const onConfig = () => { load().catch(() => {}); };
				window.addEventListener("dsh-usage:config-updated", onConfig);
				return () => window.removeEventListener("dsh-usage:config-updated", onConfig);
			}, [load]);

			// 令牌保存/清除。`override` 用于清除：那时草稿还没清空，不能读 state
			// （setState 是异步的，读到的仍是旧值）。
			const submitToken = useCallback(async (provider, override) => {
				const token = override !== undefined ? override : (draft[provider] ?? "").trim();
				setSaving(provider);
				try {
					const payload = { provider, token };
					// Codex 的账号 ID 与令牌一并提交（缺了它上游可能拒绝请求）；
					// 清除时不带，宿主会连带 unset。
					const accountId = (accountDraft[provider] ?? "").trim();
					if (token !== "" && accountId !== "") payload.accountId = accountId;
					const res = await fetch(TOKEN_PATH, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify(payload),
					});
					let body = null;
					try { body = await res.json(); } catch (e) { body = null; }
					if (!mountedRef.current) return;
					if (!res.ok || !body || body.ok !== true) {
						setNotice(t("token.failed"));
						return;
					}
					setNotice(body.configured ? t("token.saved") : t("token.cleared"));
					setDraft((d) => ({ ...d, [provider]: "" }));
					if (!body.configured) setAccountDraft((d) => ({ ...d, [provider]: "" }));
					await load();
				} catch (e) {
					if (mountedRef.current) setNotice(t("token.failed"));
				} finally {
					if (mountedRef.current) setSaving("");
				}
			}, [draft, accountDraft, t, load]);

			const hintStyle = {
				margin: 0,
				fontSize: 12,
				lineHeight: "18px",
				color: "var(--dsw-alias-label-tertiary, rgba(0,0,0,.45))",
			};
			const tagStyle = {
				flex: "none",
				borderRadius: "var(--dsw-radius-xs, 4px)",
				border: "1px solid var(--dsw-alias-border-l3, rgba(127,127,127,.35))",
				color: "var(--dsw-alias-label-secondary, rgba(0,0,0,.55))",
				padding: "0 4px",
				fontSize: 10,
				lineHeight: "14px",
			};
			const buttonStyle = {
				boxSizing: "border-box",
				borderRadius: "var(--dsw-radius-md, 6px)",
				border: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.35))",
				background: "transparent",
				color: "inherit",
				font: "inherit",
				fontSize: 12,
				height: 26,
				padding: "0 10px",
				cursor: "pointer",
			};
			const inputStyle = {
				boxSizing: "border-box",
				width: "100%",
				minWidth: 0,
				borderRadius: "var(--dsw-radius-md, 6px)",
				border: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.35))",
				background: "transparent",
				color: "inherit",
				font: "inherit",
				fontSize: 12,
				padding: "4px 8px",
			};
			const cardNameStyle = {
				fontWeight: 500,
				fontSize: 12,
				lineHeight: "16px",
				minWidth: 0,
				overflow: "hidden",
				textOverflow: "ellipsis",
				whiteSpace: "nowrap",
			};

			// 没有检测到 OAuth 路由时没有可填的东西：整块不出现。
			if (!failed && (providers === null || providers.length === 0)) return null;

			return h("div", { style: { display: "flex", flexDirection: "column", gap: 10 } },
				h("h3", { style: { margin: 0, fontSize: 15, fontWeight: 600, lineHeight: "22px" } }, t("token.title")),
				h("p", { style: hintStyle }, t("token.intro")),
				failed
					? h("p", { style: hintStyle }, t("token.unavailable"))
					: null,
				notice ? h("p", { style: hintStyle }, notice) : null,
				providers === null || failed
					? null
					: providers.map((item) => {
						const sourceKey = TOKEN_SOURCE_KEYS[item.id] ?? item.id;
						return h("div", {
							key: item.id,
							style: {
								display: "flex",
								flexDirection: "column",
								gap: 6,
								padding: 10,
								borderRadius: "var(--dsw-radius-md, 6px)",
								border: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.35))",
								background: "var(--dsw-alias-bg-layer-1, rgba(127,127,127,.06))",
							},
						},
							h("div", { style: { display: "flex", alignItems: "center", gap: 8 } },
								h("span", { style: cardNameStyle }, item.displayName || item.id),
								h("span", { style: { ...tagStyle, marginLeft: "auto" } },
									item.configured ? t("token.configured") : t("token.missing")),
							),
							h("p", { style: hintStyle }, t("token.source." + sourceKey)),
							h("textarea", {
								style: { ...inputStyle, minHeight: 52, resize: "vertical", fontFamily: "inherit" },
								placeholder: t("token.placeholder"),
								value: draft[item.id] ?? "",
								onChange: (e) => setDraft((d) => ({ ...d, [item.id]: e.target.value })),
							}),
							item.id === "openai-codex"
								? h("input", {
									type: "text",
									style: inputStyle,
									placeholder: t("token.accountPlaceholder"),
									value: accountDraft[item.id] ?? "",
									onChange: (e) => setAccountDraft((d) => ({ ...d, [item.id]: e.target.value })),
								})
								: null,
							h("div", { style: { display: "flex", gap: 8 } },
								h("button", {
									type: "button",
									style: buttonStyle,
									disabled: saving === item.id,
									onClick: () => submitToken(item.id).catch(() => {}),
								}, t("token.save")),
								h("button", {
									type: "button",
									style: buttonStyle,
									disabled: saving === item.id,
									onClick: () => submitToken(item.id, "").catch(() => {}),
								}, t("token.clear")),
							),
						);
					}),
			);
		}

		// ---- 设置页：provider 映射 --------------------------------------
		// 设置面板的「DeepSeek 用量」页（`settings.section`）里只做两件事：把第三方插件
		// 注册的 provider id 映射到本插件支持的提供商，以及填写 OAuth 订阅令牌。
		// 不猜名字、不猜端点。映射保存写回 profile 里本插件条目的 config。
		const REF_TOKEN = /^[A-Za-z_][A-Za-z0-9_]*$/;

		/** 配置值 → 草稿行（refs 在界面上是一行逗号分隔的文本）。 */
		function aliasDraftOf(value) {
			const rows = value && Array.isArray(value.providerAliases) ? value.providerAliases : [];
			return rows.map((row) => ({
				provider: row && typeof row.provider === "string" ? row.provider : "",
				capability: row && typeof row.capability === "string" ? row.capability : "",
				refsText: row && Array.isArray(row.refs) ? row.refs.join(", ") : "",
			}));
		}

		/** 一行文本 → 凭据引用数组（非法 token 直接丢弃，与宿主侧的校验一致）。 */
		function parseRefs(text) {
			return String(text || "")
				.split(/[\s,]+/)
				.map((ref) => ref.trim())
				.filter((ref) => REF_TOKEN.test(ref));
		}

		/** 设置页的映射列表 + 添加/删除 + 保存。 */
		function ProviderAliasesSettings(props) {
			const t = props.t;
			const form = props.form;
			const state = form && form.state ? form.state : null;
			const revision = state ? state.revision : undefined;
			const status = state ? state.status : undefined;
			const [draft, setDraft] = useState(() => aliasDraftOf(state && state.value));
			const [meta, setMeta] = useState(null);
			const [notice, setNotice] = useState("");
			const [problems, setProblems] = useState({});
			const [saving, setSaving] = useState(false);
			const mountedRef = useRef(true);

			useEffect(() => () => { mountedRef.current = false; }, []);

			// 宿主配置更新（保存成功、或在别处改了配置）时，以配置为准重置草稿。
			useEffect(() => {
				setDraft(aliasDraftOf(state && state.value));
				setProblems({});
			}, [revision, status]);

			// 下拉选项与「检测到但未识别」的候选都来自 /accounts（宿主只读本地状态，不查上游）。
			useEffect(() => {
				let alive = true;
				fetch(ACCOUNTS_PATH, { cache: "no-store" })
					.then(async (res) => {
						let body = null;
						try { body = await res.json(); } catch (e) { body = null; }
						if (!alive || !res.ok || !body || body.ok !== true) return;
						setMeta({
							aliasable: Array.isArray(body.aliasable) ? body.aliasable : [],
							unmapped: Array.isArray(body.unmapped) ? body.unmapped : [],
						});
					})
					.catch(() => { /* 选项拿不到时页面仍可用，只是没有候选 */ });
				return () => { alive = false; };
			}, []);

			const aliasable = meta && Array.isArray(meta.aliasable) ? meta.aliasable : [];
			const aliasableIds = new Set(aliasable.map((item) => item.id));
			// 目标类型：OAuth 目标的凭据是订阅令牌，不发凭据引用。
			const kindOf = (id) => {
				const hit = aliasable.find((item) => item.id === id);
				return hit ? hit.kind : "";
			};
			const detected = (meta && Array.isArray(meta.unmapped) ? meta.unmapped : [])
				.filter((item) => !draft.some((row) => row.provider.trim().toLowerCase() === item.id.toLowerCase()));

			const update = (index, patch) => setDraft((rows) => rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
			const remove = (index) => setDraft((rows) => rows.filter((_, i) => i !== index));
			const add = (provider) => setDraft((rows) => [...rows, { provider: provider || "", capability: "", refsText: "" }]);

			/** 提交前校验：空 id / 重复 / 已内置支持 / 未选目标。 */
			const validate = () => {
				const next = {};
				const seen = new Set();
				draft.forEach((row, index) => {
					const provider = row.provider.trim();
					const key = provider.toLowerCase();
					if (provider === "") next[index] = t("alias.providerRequired");
					else if (seen.has(key)) next[index] = t("alias.duplicate");
					else if (aliasableIds.has(key)) next[index] = t("alias.builtin");
					else if (row.capability === "") next[index] = t("alias.capabilityRequired");
					seen.add(key);
				});
				return next;
			};

			const save = async () => {
				if (form === undefined) return;
				const next = validate();
				setProblems(next);
				if (Object.keys(next).length > 0) {
					setNotice("");
					return;
				}
				setSaving(true);
				try {
					const value = draft.map((row) => ({
						provider: row.provider.trim(),
						capability: row.capability,
						// OAuth 目标的令牌在「订阅令牌」区写入凭据服务，映射里不存引用。
						refs: kindOf(row.capability) === "oauth" ? [] : parseRefs(row.refsText),
					}));
					const ok = await form.mutate([{ op: "set", path: ["providerAliases"], value }]);
					if (mountedRef.current) setNotice(ok ? t("alias.saved") : t("alias.saveFailed"));
					// 让侧边栏卡片立即按新映射重取一次（volatile 配置就地更新，宿主不会重启）。
					if (ok && typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
						window.dispatchEvent(new Event("dsh-usage:config-updated"));
					}
				} catch (e) {
					if (mountedRef.current) setNotice(t("alias.saveFailed"));
				} finally {
					if (mountedRef.current) setSaving(false);
				}
			};

			const inputStyle = {
				boxSizing: "border-box",
				minWidth: 0,
				borderRadius: "var(--dsw-radius-md, 6px)",
				border: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.35))",
				background: "transparent",
				color: "inherit",
				font: "inherit",
				fontSize: 12,
				height: 28,
				padding: "0 8px",
			};
			const buttonStyle = {
				boxSizing: "border-box",
				borderRadius: "var(--dsw-radius-md, 6px)",
				border: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.35))",
				background: "transparent",
				color: "inherit",
				font: "inherit",
				fontSize: 12,
				height: 28,
				padding: "0 10px",
				cursor: "pointer",
			};
			const rowStyle = {
				display: "flex",
				flexWrap: "wrap",
				alignItems: "center",
				gap: 8,
				padding: 10,
				borderRadius: "var(--dsw-radius-md, 6px)",
				border: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.28))",
				background: "var(--dsw-alias-bg-layer-1, rgba(127,127,127,.06))",
			};
			const hintStyle = {
				margin: 0,
				fontSize: 12,
				lineHeight: "18px",
				color: "var(--dsw-alias-label-tertiary, rgba(0,0,0,.45))",
			};
			const problemStyle = { margin: 0, fontSize: 11, lineHeight: "16px", color: C.err };

			const header = h("div", { style: { display: "flex", alignItems: "center", gap: 8 } },
				h("h3", { style: { margin: 0, fontSize: 15, fontWeight: 600, lineHeight: "22px" } }, t("alias.title")),
				h("button", {
					type: "button",
					style: { ...buttonStyle, marginLeft: "auto" },
					disabled: saving || (state !== null && state.writable === false),
					onClick: () => { save().catch(() => {}); },
				}, t("alias.save")),
			);

			// 宿主没有交出配置表单（旧宿主、或该条目没被 settings 收录）：给出兜底说明。
			if (form === undefined) {
				return h("div", { style: { display: "flex", flexDirection: "column", gap: 8 } },
					header,
					h("p", { style: hintStyle }, t("alias.unavailable")),
					h("p", { style: hintStyle }, t("alias.yamlHint")),
				);
			}
			if (status === "loading") {
				return h("div", { style: { display: "flex", flexDirection: "column", gap: 8 } },
					header,
					h("p", { style: hintStyle }, t("alias.loading")),
				);
			}
			if (status === "unavailable") {
				return h("div", { style: { display: "flex", flexDirection: "column", gap: 8 } },
					header,
					h("p", { style: hintStyle }, t("alias.unavailable")),
					h("p", { style: hintStyle }, t("alias.yamlHint")),
				);
			}

			return h("div", { style: { display: "flex", flexDirection: "column", gap: 10 } },
				header,
				h("p", { style: hintStyle }, t("alias.intro")),
				state !== null && state.writable === false
					? h("p", { style: hintStyle }, t("alias.readonly"))
					: null,
				draft.length === 0
					? h("p", { style: hintStyle }, t("alias.empty"))
					: h("div", { style: { display: "flex", flexDirection: "column", gap: 8 } },
						draft.map((row, index) => h("div", { key: index, style: rowStyle },
							h("input", {
								type: "text",
								style: { ...inputStyle, flex: "1 1 200px" },
								placeholder: t("alias.providerPlaceholder"),
								"aria-label": t("alias.provider"),
								value: row.provider,
								disabled: state !== null && state.writable === false,
								onChange: (e) => update(index, { provider: e.target.value }),
							}),
							h("select", {
								style: { ...inputStyle, flex: "0 1 200px" },
								"aria-label": t("alias.capability"),
								value: row.capability,
								disabled: state !== null && state.writable === false,
								onChange: (e) => update(index, { capability: e.target.value }),
							},
								h("option", { value: "" }, t("alias.capabilityPlaceholder")),
								// 配置里已有的目标即使不在选项里也要显示，不能把值悄悄丢掉。
								(row.capability !== "" && !aliasableIds.has(row.capability)
									? [h("option", { key: row.capability, value: row.capability }, row.capability)]
									: []),
								aliasable.map((item) => h("option", { key: item.id, value: item.id },
									item.id === "unlimited"
										? t("capability.unlimited") + " (unlimited)"
										: item.displayName && item.displayName !== item.id
											? item.displayName + " (" + item.id + ")"
											: item.id)),
							),
							kindOf(row.capability) === "oauth"
								? h("p", { style: { ...hintStyle, flex: "1 1 220px" } }, t("alias.oauthHint"))
								: kindOf(row.capability) === "local"
									? h("p", { style: { ...hintStyle, flex: "1 1 220px" } }, t("alias.localHint"))
									: kindOf(row.capability) === "unlimited"
										? h("p", { style: { ...hintStyle, flex: "1 1 220px" } }, t("alias.unlimitedHint"))
									: h("input", {
									type: "text",
									style: { ...inputStyle, flex: "1 1 220px" },
									placeholder: t("alias.refs"),
									"aria-label": t("alias.refs"),
									value: row.refsText,
									disabled: state !== null && state.writable === false,
									onChange: (e) => update(index, { refsText: e.target.value }),
								}),
							h("button", {
								type: "button",
								style: buttonStyle,
								disabled: state !== null && state.writable === false,
								onClick: () => remove(index),
							}, t("alias.remove")),
							problems[index] ? h("p", { style: problemStyle }, problems[index]) : null,
						)),
					),
				draft.some((row) => kindOf(row.capability) !== "oauth" && kindOf(row.capability) !== "local" && kindOf(row.capability) !== "unlimited")
					? h("p", { style: hintStyle }, t("alias.refsHint"))
					: null,
				h("div", { style: { display: "flex", gap: 8, flexWrap: "wrap" } },
					h("button", {
						type: "button",
						style: buttonStyle,
						disabled: state !== null && state.writable === false,
						onClick: () => add(""),
					}, t("alias.add")),
				),
				detected.length > 0
					? h("div", { style: { display: "flex", flexDirection: "column", gap: 6 } },
						h("p", { style: { ...hintStyle, fontWeight: 500, color: "var(--dsw-alias-label-secondary, rgba(0,0,0,.55))" } }, t("alias.detected")),
						h("p", { style: hintStyle }, t("alias.detectedHint")),
						h("div", { style: { display: "flex", gap: 8, flexWrap: "wrap" } },
							detected.map((item) => h("button", {
								key: item.id,
								type: "button",
								style: { ...buttonStyle, height: "auto", padding: "3px 8px" },
								disabled: state !== null && state.writable === false,
								onClick: () => add(item.id),
							}, (item.displayName || item.id) + " · " + item.id)),
					))
					: null,
				notice ? h("p", { style: hintStyle }, notice) : null,
			);
		}

		/**
		 * 设置面板「DeepSeek 用量」页的配置体：上面是 provider 映射编辑器，下面是
		 * OAuth 令牌填写区。这个 slot 的 owner props 只有 close，不直接给配置表单，
		 * 所以从 `configForms` 服务按本条目 id 取同一个表单控制器；服务不可用时退回
		 * 手写 YAML 的说明。条目 id 来自本包的 cordis.patch.yml（insert 的 id）。
		 */
		const CONFIG_ENTRY_ID = "deepseek-usage";

		function UsageConfigSection(props) {
			const t = props.t;
			const ctx = props.ctx;
			const configForms = ctx === undefined || ctx === null
				? undefined
				: (typeof ctx.get === "function" ? ctx.get("configForms") : ctx.configForms);
			const form = configForms && typeof configForms.get === "function"
				? configForms.get(CONFIG_ENTRY_ID)
				: undefined;

			// hooks 不能条件调用：没有表单时给一个永远「不可用」的只读 store。
			const fallback = useMemo(() => ({
				subscribe: () => () => {},
				getSnapshot: () => ({ status: "unavailable", value: undefined, revision: 0, writable: false }),
			}), []);
			const store = form === undefined ? fallback : form;
			const subscribe = useCallback((notify) => store.subscribe(notify), [store]);
			const getSnapshot = useCallback(() => store.getSnapshot(), [store]);
			const snapshot = useSyncExternalStore(subscribe, getSnapshot);
			const face = form === undefined
				? undefined
				: { state: snapshot, mutate: (ops, revision) => form.mutate(ops, revision) };
			return h("div", { style: { display: "flex", flexDirection: "column", gap: 16 } },
				h(ProviderAliasesSettings, { t, form: face }),
				h(OAuthTokenSection, { t }),
			);
		}

		// 设置导航项：id 与位置（放在 Plugins 15 之后、Agent presets 20 之前）。
		const SETTINGS_SECTION_ID = "deepseek-usage";
		const SETTINGS_SECTION_ORDER = 16;
		const SETTINGS_HEADING_STYLE = { margin: 0, fontSize: 18, lineHeight: "26px", fontWeight: 600 };
		const SETTINGS_INTRO_STYLE = {
			margin: 0,
			fontSize: 13,
			lineHeight: "20px",
			color: "var(--dsw-alias-label-tertiary, rgba(0,0,0,.45))",
		};

		/** 设置面板里的「DeepSeek 用量」页：标题 + 说明 + 配置体。 */
		function UsageSettingsSection(props) {
			const t = props.t;
			return h("div", {
				style: {
					maxWidth: 760,
					color: "var(--dsw-alias-label-primary)",
					display: "flex",
					flexDirection: "column",
					gap: 16,
				},
			},
				h("h2", { style: SETTINGS_HEADING_STYLE }, t("settings.title")),
				h("p", { style: SETTINGS_INTRO_STYLE }, t("settings.intro")),
				h(UsageConfigSection, { t, ctx: props.ctx }),
			);
		}

		/**
		 * 设置外壳的共享实例：设置面板把「开/关 + 当前分区」的状态放在
		 * `sidebar.settings` 槽位注册项的 store 上，`create()` 返回的就是面板在用的
		 * 那个实例（settings-general 自己重写了 create，反复调用拿到的仍是同一个）。
		 * 槽位 ledger 的 entry 把 store 句柄放在 `entry.store`（options 是渲染侧擦除
		 * 过的空壳），老版本若把它投影在 options 里也一并兼容。宿主没有设置外壳时
		 * 返回 undefined。
		 */
		function settingsShellOf(ctx) {
			try {
				const slots = ctx && ctx.slots;
				if (!slots || typeof slots.entries !== "function") return undefined;
				for (const entry of slots.entries("sidebar.settings") || []) {
					const handle = entry && (entry.store || (entry.options ? entry.options.store : undefined));
					if (handle && typeof handle.create === "function") {
						const shell = handle.create();
						if (shell) return shell;
					}
				}
			} catch (e) { /* 宿主没有设置外壳 */ }
			return undefined;
		}

		/** 能否直接跳到「DeepSeek 用量」设置页（外壳存在且支持 openSection）。 */
		function canOpenUsageSettings(ctx) {
			const actions = settingsShellOf(ctx)?.actions;
			return !!(actions && typeof actions.openSection === "function");
		}

		/** 打开设置面板并切到「DeepSeek 用量」页；不可用时返回 false。 */
		function openUsageSettings(ctx) {
			try {
				const actions = settingsShellOf(ctx)?.actions;
				if (!actions || typeof actions.openSection !== "function") return false;
				actions.openSection(SETTINGS_SECTION_ID);
				return true;
			} catch (e) {
				return false;
			}
		}

		// ---- client plugin body -----------------------------------------
		const inject = ["slots", "remote", "locale"];

		function apply(ctx) {
			// 注册 i18n 词典（DSH locale 服务；不可用时组件回退中文）。
			// 用 ctx.effect 管理生命周期：插件卸载时词典随之撤销。
			try {
				if (ctx.effect && ctx.locale && typeof ctx.locale.register === "function") {
					ctx.effect(
						() => ctx.locale.register(NS, { zh: ZH, en: EN }),
						"dsh-deepseek-usage: dictionaries",
					);
				} else if (ctx.locale && typeof ctx.locale.register === "function") {
					ctx.locale.register(NS, { zh: ZH, en: EN });
				}
			} catch (e) { /* 词典注册失败不影响卡片 */ }
			// 注入本包样式：footerActions 换行（卡片独占一行）。
			const tagId = "dsh-deepseek-usage";
			if (typeof document !== "undefined" && document.querySelector(`style[data-plugin-css="${tagId}"]`) === null) {
				const style = document.createElement("style");
				style.dataset.plugin = "dsh-deepseek-usage";
				style.dataset.pluginCss = tagId;
				style.textContent = 'div[class*="footerActions"]{flex-wrap:wrap}';
				document.head.appendChild(style);
			}
			ctx.slots.inject("sidebar.footer.action", () => ctx.slots.register(
				// label 用函数：每次求值时按当前 DSH 语言取，切换语言后不必重新注册槽位。
				{ name: "sidebar.footer.action", id: "dsh-usage", order: 100, label: () => textOf("sidebar.label", currentLang(ctx)) },
				// useSessions 是宿主注入槽位的标准钩子：透传给卡片，用来跟随当前对话的模型选择。
				(props) => h(UsageCell, { wide: props.wide, ctx, useSessions: props.useSessions }),
			));
			// 设置面板的「DeepSeek 用量」页：provider 映射 + OAuth 订阅令牌。
			// 导航标题用 thunk，切换语言后重新求值；locale: NS 让页面拿到注入的 t。
			ctx.slots.inject("settings.section", () => ctx.slots.register(
				{
					name: "settings.section",
					id: SETTINGS_SECTION_ID,
					order: SETTINGS_SECTION_ORDER,
					label: () => textOf("settings.nav", currentLang(ctx)),
					locale: NS,
				},
				(props) => h(UsageSettingsSection, { t: props.t, ctx }),
			));
		}

		exports.apply = apply;
		exports.inject = inject;
		// 纯函数透出（供 test/client-layout.test.mjs 直接做确定性断言，不必模拟计时器）。
		exports.__internals = {
			nextChange,
			isPeak,
			money,
			fmtPrice,
			currencySymbol,
			expandHolidayRanges,
			isHoliday,
			accountLead,
			localSummary,
			localHint,
			percentText,
			usageWindows,
			windowLabel,
			windowBadge,
			windowHint,
			usageRatio,
			remainingColor,
			aliasDraftOf,
			parseRefs,
			uiLang,
		};
		return module.exports;
	}
});
