/**
 * 客户端渲染冒烟测试：不起浏览器，用最小的 React 替身把侧边栏卡片渲染成一棵
 * 元素树，检查 kind=local 的三条路径（豆包 / WorkBuddy / 读不到）是否真的把
 * 该显示的数字放进了树里。
 *
 * 为什么要这么做：卡片是 `window.__ModuleLoader__.load({...factory})` 形式的
 * 浏览器模块，无法直接在 DSH 里单测；而 kind=local 的渲染分支又只有拿到宿主
 * 数据时才走到。这里用假 hooks 直接给组件喂一份宿主响应，把渲染路径跑通。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const CLIENT = pathToFileURL(join(import.meta.dirname, '..', 'lib', 'client.js')).href;

/** 极简 React 替身：只实现这个组件用到的 6 个 hook + createElement。 */
function fakeReact(seed) {
	const hooks = { index: 0 };
	return {
		hooks,
		createElement(type, props, ...children) {
			return {
				type,
				props: {
					...(props ?? {}),
					...(children.length === 0 ? {} : { children: children.length === 1 ? children[0] : children }),
				},
			};
		},
		useState(init) {
			const first = hooks.index === 0;
			hooks.index += 1;
			const value = first && seed !== undefined ? seed : (typeof init === "function" ? init() : init);
			return [value, () => {}];
		},
		useEffect() {},
		useCallback(fn) { return fn; },
		useRef(value) { return { current: value }; },
		useMemo(fn) { return fn(); },
		useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot(); },
	};
}

/** 收集元素树里的所有字符串（卡片上的可见文字）。 */
function textOfTree(node, react, out = []) {
	if (node === null || node === undefined || node === false) return out;
	if (typeof node === "string" || typeof node === "number") {
		out.push(String(node));
		return out;
	}
	if (Array.isArray(node)) {
		for (const child of node) textOfTree(child, react, out);
		return out;
	}
	if (typeof node === "object" && node.props) {
		// 函数组件（createElement 只记下 type，不会执行）在这里展开。
		if (typeof node.type === "function") {
			react.hooks.index = 0;
			return textOfTree(node.type(node.props), react, out);
		}
		textOfTree(node.props.children, react, out);
	}
	return out;
}

/** 收集所有 title 属性（悬浮说明）。 */
function titlesOfTree(node, react, out = []) {
	if (node === null || node === undefined || node === false) return out;
	if (Array.isArray(node)) {
		for (const child of node) titlesOfTree(child, react, out);
		return out;
	}
	if (typeof node === "object" && node.props) {
		if (typeof node.type === "function") {
			react.hooks.index = 0;
			return titlesOfTree(node.type(node.props), react, out);
		}
		if (typeof node.props.title === "string" && node.props.title !== "") out.push(node.props.title);
		titlesOfTree(node.props.children, react, out);
	}
	return out;
}

let cachedDefinition = null;

async function loadClient() {
	if (cachedDefinition !== null) return cachedDefinition;
	globalThis.window = {
		__ModuleLoader__: { load(def) { cachedDefinition = def; } },
		addEventListener() {},
		removeEventListener() {},
		dispatchEvent() {},
	};
	await import(CLIENT);
	assert.ok(cachedDefinition, "客户端模块应调用 window.__ModuleLoader__.load");
	return cachedDefinition;
}

async function render(data) {
	const definition = await loadClient();
	const react = fakeReact(data);
	const exports = definition.factory((name) => {
		if (name === "react") return react;
		throw new Error(`unexpected require: ${name}`);
	});
	// 走一遍 apply，确认槽位注册函数本身没坏（不会真的挂到 DSH 上）。
	const registered = [];
	const ctx = {
		effect: (fn) => fn(),
		slots: {
			inject: (_name, fn) => fn(),
			register: (_options, component) => { registered.push(component); return () => {}; },
		},
		locale: { getSnapshot: () => ({ active: "zh-CN", locales: [], revision: 0 }), subscribe: () => () => {} },
	};
	exports.apply(ctx);
	assert.equal(registered.length, 2, "应注册卡片与设置页两个槽位");
	react.hooks.index = 0;
	const tree = registered[0]({ wide: true, ctx });
	return {
		exports,
		tree,
		react,
		text: textOfTree(tree, react).join(" "),
		titles: titlesOfTree(tree, react),
	};
}

/** 收集元素树里所有 style.width（横条填充宽度断言用）；函数组件同样展开。 */
function widthsOfTree(node, react, out = []) {
	if (node === null || node === undefined || node === false) return out;
	if (Array.isArray(node)) {
		for (const child of node) widthsOfTree(child, react, out);
		return out;
	}
	if (typeof node === "object" && node.props) {
		if (typeof node.type === "function") {
			react.hooks.index = 0;
			return widthsOfTree(node.type(node.props), react, out);
		}
		const style = node.props.style;
		if (style && typeof style.width === "string") out.push(style.width);
		widthsOfTree(node.props.children, react, out);
	}
	return out;
}

test("kind=local：豆包驿站显示剩余积分、单位与套餐名", async () => {
	const { exports, text, titles } = await render({
		ok: true,
		provider: { id: "doubao", displayName: "豆包工作 · Doubao Work", kind: "local", reason: null, via: "exact" },
		balance: { isAvailable: null, total: null, currency: null },
		usage: null,
		local: {
			source: "doubao",
			unit: "credits",
			remaining: 2600,
			total: 2600,
			used: 0,
			usedToday: null,
			used7d: null,
			plan: "免费体验",
			account: "demo",
			updatedAt: Date.now(),
			windows: [{ name: "活动赠送额度", total: 2600, used: 0, remaining: 2600, resetsAt: null }],
		},
		tier: { input: null, cacheRead: null, cacheWrite: null, output: null, model: "doubao-seed", known: false, currency: "CNY", window: null },
		next: { peak: false, at: null, ms: 0 },
		peak: false,
		updatedAt: Date.now(),
		errors: [],
	});

	assert.match(text, /2600/);
	assert.match(text, /积分/);
	assert.match(text, /免费体验/);
	// 悬浮说明：来源 + 额度包 + 更新时间（刚写入，1 分钟内不显示相对时间）。
	assert.ok(titles.some((line) => line.includes("豆包驿站")), `悬浮说明应含来源：${JSON.stringify(titles)}`);
	assert.ok(titles.some((line) => line.includes("活动赠送额度")), `悬浮说明应含额度包：${JSON.stringify(titles)}`);

	// 纯函数：没有按天账本时不编"今日 0"。
	assert.equal(exports.__internals.localSummary({ plan: "免费体验" }, (key) => key), "免费体验");
	assert.equal(exports.__internals.localSummary({ usedToday: 0, used7d: 6 }, (key) => key), "local.today 0 · local.week 6");
});

test("kind=local：WorkBuddy 显示余额 + 今日 / 7 天用量", async () => {
	const { text, titles } = await render({
		ok: true,
		provider: { id: "workbuddy", displayName: "WorkBuddy", kind: "local", reason: null, via: "exact" },
		balance: { isAvailable: null, total: null, currency: null },
		usage: null,
		local: {
			source: "workbuddy",
			unit: "credits",
			remaining: 726,
			total: 800,
			used: 74,
			usedToday: 6,
			used7d: 16,
			callsToday: 4,
			plan: null,
			account: "u1",
			updatedAt: Date.now(),
			windows: [{ name: "体验包", total: 500, used: 74, remaining: 426, resetsAt: null }],
		},
		tier: { input: null, cacheRead: null, cacheWrite: null, output: null, model: "hy4std", known: false, currency: "CNY", window: null },
		next: { peak: false, at: null, ms: 0 },
		peak: false,
		updatedAt: Date.now(),
		errors: [],
	});

	assert.match(text, /726/);
	assert.match(text, /积分/);
	assert.match(text, /今日/);
	assert.match(text, /7 天/);
	assert.ok(titles.some((line) => line.includes("WorkBuddy 桥")), `悬浮说明应含来源：${JSON.stringify(titles)}`);
	assert.ok(titles.some((line) => line.includes("已用")), `悬浮说明应含已用 / 总额：${JSON.stringify(titles)}`);
});

test("kind=local：读不到时置空卡片并说明原因，不显示 0", async () => {
	const { text, titles } = await render({
		ok: true,
		provider: { id: "doubao", displayName: "豆包工作 · Doubao Work", kind: "local", reason: null, via: "exact" },
		balance: { isAvailable: null, total: null, currency: null },
		usage: null,
		local: null,
		tier: { input: null, cacheRead: null, cacheWrite: null, output: null, model: "doubao-seed", known: false, currency: "CNY", window: null },
		next: { peak: false, at: null, ms: 0 },
		peak: false,
		updatedAt: Date.now(),
		errors: ["本地状态里还没有余额快照"],
	});
	assert.match(text, /本地状态里还没有余额快照/);
	assert.doesNotMatch(text, /0 \/ 0/);
});

test("antigravity（usage 形态）：5H / 7D 两条横条显示剩余百分比", async () => {
	const now = Date.now();
	const { tree, text, titles, react } = await render({
		ok: true,
		provider: { id: "antigravity", displayName: "Antigravity", kind: "usage", reason: null, via: "exact" },
		balance: { isAvailable: null, total: null, currency: null },
		usage: {
			plan: "pro",
			family: "google",
			windows: [
				{ key: "5h", percent: 1.07, resetsAt: now + 3 * 3600_000 },
				{ key: "7d", percent: 1.02, resetsAt: now + 7 * 24 * 3600_000 },
			],
		},
		local: null,
		tier: { input: null, cacheRead: null, cacheWrite: null, output: null, model: "gemini-4-neon", known: false, currency: "CNY", window: null },
		next: { peak: false, at: null, ms: 0 },
		peak: false,
		updatedAt: now,
		errors: [],
	});

	// 横条行尾是剩余百分比：1.07% 已用 → 99；行首周期标签是 5H / 7D。
	assert.match(text, /99/);
	assert.match(text, /5H/);
	assert.match(text, /7D/);
	// 横条填充宽度 = 剩余百分比（100 - 1.07 = 98.93%），不再是 SVG 弧。
	const widths = widthsOfTree(tree, react);
	assert.ok(widths.some((w) => w === "98.93%"), `应有 5h 横条填充宽度 98.93%：${JSON.stringify(widths)}`);
	assert.ok(widths.some((w) => w === "98.98%"), `应有 7d 横条填充宽度 98.98%：${JSON.stringify(widths)}`);
	// 悬浮说明按窗口给"已用百分比 + 距重置时间"，并标出是哪一族限额（Gemini）。
	assert.ok(titles.some((line) => line.includes("5 小时") && line.includes("已用 1%")), `5h 说明：${JSON.stringify(titles)}`);
	assert.ok(titles.some((line) => line.includes("7 天")), `7d 说明：${JSON.stringify(titles)}`);
	assert.ok(titles.some((line) => line.includes("Gemini · 5 小时")), `google 族应标 Gemini：${JSON.stringify(titles)}`);
});

test("antigravity（Claude 族，无重置时间）：显示 anthropic 自己的 0% 已用，悬浮说明标 Claude", async () => {
	const now = Date.now();
	const { text, titles, tree, react } = await render({
		ok: true,
		provider: { id: "antigravity", displayName: "Antigravity", kind: "usage", reason: null, via: "exact" },
		balance: { isAvailable: null, total: null, currency: null },
		usage: {
			plan: "pro",
			family: "anthropic",
			windows: [
				{ key: "5h", percent: 0, resetsAt: null },
				{ key: "7d", percent: 0, resetsAt: null },
			],
		},
		local: null,
		tier: { input: null, cacheRead: null, cacheWrite: null, output: null, model: "claude-sonnet-5-5", known: false, currency: "CNY", window: null },
		next: { peak: false, at: null, ms: 0 },
		peak: false,
		updatedAt: now,
		errors: [],
	});
	// 剩余 100% → 两条横条都满格，行尾 100；没有重置时间也能显示。
	assert.match(text, /5H/);
	assert.match(text, /7D/);
	assert.match(text, /100/);
	const widths = widthsOfTree(tree, react);
	assert.ok(widths.filter((w) => w === "100%").length >= 2, `两条 100% 横条：${JSON.stringify(widths)}`);
	const tip = titles.join(" | ");
	assert.match(tip, /Claude · 5 小时：已用 0%/);
	assert.match(tip, /Claude · 7 天：已用 0%/);
	assert.doesNotMatch(tip, /重置/, "没有重置时刻时不应编造重置倒计时");
});

test("kind=usage：千问 Token Plan 按订阅卡片画「当前周期」，亚 1% 保留两位小数", async () => {
	const { text, titles } = await render({
		ok: true,
		provider: { id: "qwen-token-plan-individual-cn", displayName: "千问 Token Plan（个人版）", kind: "usage", reason: null, via: "exact" },
		balance: { isAvailable: null, total: null, currency: null },
		usage: { plan: null, windows: [{ key: "cycle", percent: 0.009835, resetsAt: 1799942400000 }] },
		local: null,
		tier: null,
		next: null,
		peak: null,
		updatedAt: 1797232000000,
		errors: [],
	});
	// 卡片主体画剩余百分比（100 - 已用）的横条，已用比例与重置时间在悬浮说明里。
	assert.match(text, /100/, "剩余 99.99% 应四舍五入成 100");
	assert.match(text, /CYCLE/, "cycle 窗口的行首标签");
	const tip = titles.join(" | ");
	assert.match(tip, /已用 0\.01%/, "亚 1% 的配额不应被整取整显示成 0%");
	assert.match(tip, /当前周期/, "cycle 窗口应显示为「当前周期」");
	assert.match(tip, /重置/, "悬浮说明应带重置时间");
});
