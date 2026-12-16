/**
 * 客户端「跟随当前对话」行为测试：用带持久 hook 状态的最小 React 替身渲染
 * UsageCell，断言——
 *   1. 当前对话（retainedBy.mainView > 0）的 modelSelection 投影会作为
 *      ?provider=&model= 附在用量请求上；
 *   2. 会话选择变化（切换对话 / 换模型）立即触发重取；
 *   3. next 缺失时回落 lastUsed；没有会话 / 投影时不带参数（宿主回退全局默认）。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const CLIENT = pathToFileURL(join(import.meta.dirname, '..', 'lib', 'client.js')).href;

/** 带持久 slot 的迷你 React：useRef/useState 跨渲染保持同一对象，useEffect 按 deps 触发。 */
function createReact() {
	const slots = [];
	let idx = 0;
	let pending = [];
	const cleanups = [];
	const react = {
		createElement(type, props, ...children) {
			return { type, props: { ...(props ?? {}), ...(children.length ? { children: children.length === 1 ? children[0] : children } : {}) } };
		},
		useState(init) {
			const i = idx++;
			if (!(i in slots)) slots[i] = { value: typeof init === 'function' ? init() : init };
			const slot = slots[i];
			return [slot.value, (v) => { slot.value = typeof v === 'function' ? v(slot.value) : v; }];
		},
		useRef(init) {
			const i = idx++;
			if (!(i in slots)) slots[i] = { current: init };
			return slots[i];
		},
		useMemo(fn) {
			const i = idx++;
			if (!(i in slots)) slots[i] = { value: fn() };
			return slots[i].value;
		},
		useCallback(fn, deps) {
			const i = idx++;
			const prev = slots[i];
			if (prev && deps && deps.every((d, k) => Object.is(d, prev.deps[k]))) return prev.fn;
			slots[i] = { fn, deps };
			return fn;
		},
		useEffect(fn, deps) {
			const i = idx++;
			const prev = slots[i];
			const changed = !prev || !deps || !prev.deps || deps.some((d, k) => !Object.is(d, prev.deps[k]));
			if (changed) {
				if (prev && typeof prev.cleanup === 'function') prev.cleanup();
				pending.push(() => {
					const cleanup = fn();
					slots[i] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
					if (typeof cleanup === 'function') cleanups.push(cleanup);
				});
			} else {
				slots[i] = prev;
			}
		},
		useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot(); },
	};
	function render(element) {
		idx = 0;
		pending = [];
		const out = typeof element.type === 'function' ? element.type(element.props) : element;
		for (const run of pending) run();
		return out;
	}
	function unmount() { for (const fn of cleanups.splice(0)) fn(); }
	return { react, render, unmount };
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
	assert.ok(cachedDefinition);
	return cachedDefinition;
}

/** 最小宿主响应：卡片渲染不关心数字，只关心请求 URL。 */
const OK_BODY = {
	ok: true,
	provider: { id: 'doubao', displayName: '豆包', kind: 'local', reason: null, via: 'exact' },
	balance: { isAvailable: null, total: null, currency: null },
	usage: null,
	local: null,
	tier: null,
	next: { peak: false, at: null, ms: 0 },
	peak: false,
	updatedAt: Date.now(),
	errors: [],
};

function sessionState(provider, model, { next = true } = {}) {
	if (provider === null) return { ids: [], byId: {}, phase: 'ready', projectionsBySession: {} };
	const selection = { provider, model };
	return {
		ids: ['s1'],
		byId: { s1: { id: 's1', displayTitle: 't', running: false, blank: false, retainedBy: { mainView: 1 }, updatedAt: 0 } },
		phase: 'ready',
		projectionsBySession: {
			s1: { values: { modelSelection: next ? { next: selection, lastUsed: null } : { next: null, lastUsed: selection } }, state: 'ready', error: null },
		},
	};
}

async function harness(initialState) {
	const definition = await loadClient();
	const { react, render, unmount } = createReact();
	const fetchUrls = [];
	const pendingFetches = [];
	globalThis.fetch = (url) => {
		fetchUrls.push(String(url));
		const p = Promise.resolve({ ok: true, json: async () => OK_BODY });
		pendingFetches.push(p);
		return p;
	};
	const exports = definition.factory((name) => {
		if (name === 'react') return react;
		throw new Error(`unexpected require: ${name}`);
	});
	const registered = [];
	const ctx = {
		effect: (fn) => fn(),
		slots: {
			inject: (_name, fn) => fn(),
			register: (_options, component) => { registered.push(component); return () => {}; },
		},
		locale: { getSnapshot: () => ({ active: 'zh-CN', locales: [], revision: 0 }), subscribe: () => () => {} },
	};
	exports.apply(ctx);
	let state = initialState;
	const useSessions = (selector) => selector(state);
	const element = registered[0]({ wide: true, ctx, useSessions });
	const flush = async () => { await Promise.allSettled(pendingFetches.splice(0)); await new Promise((r) => setTimeout(r, 0)); };
	render(element);
	await flush();
	// 挂载时还有一次放假日期表请求（/holidays），不属于用量取数，断言只看用量 URL。
	const usageUrls = () => fetchUrls.filter((u) => u.startsWith('/api/deepseek-usage?'));
	return {
		fetchUrls: usageUrls(),
		async switchTo(nextState) {
			state = nextState;
			render(element);
			await flush();
			return usageUrls();
		},
		unmount,
	};
}

test('当前对话的模型选择随请求附带（provider+model 查询参数）', async () => {
	const h = await harness(sessionState('doubao', 'person-mimo-v2-6-flash'));
	try {
		assert.equal(h.fetchUrls.length, 1, '挂载只取一次');
		assert.match(h.fetchUrls[0], /provider=doubao/);
		assert.match(h.fetchUrls[0], /model=person-mimo-v2-6-flash/);
	} finally { h.unmount(); }
});

test('切换对话 / 换模型后立即重取，URL 换成新选择', async () => {
	const h = await harness(sessionState('doubao', 'doubao-x'));
	try {
		let urls = await h.switchTo(sessionState('workbuddy', 'hy4std'));
		assert.equal(urls.length, 2, '选择变化应触发一次重取');
		assert.match(urls[1], /provider=workbuddy/);
		assert.match(urls[1], /model=hy4std/);
		// 同一选择再渲染不重复请求。
		urls = await h.switchTo(sessionState('workbuddy', 'hy4std'));
		assert.equal(urls.length, 2);
	} finally { h.unmount(); }
});

test('next 缺失时回落 lastUsed', async () => {
	const h = await harness(sessionState('deepseek-account', 'deepseek-chat', { next: false }));
	try {
		assert.match(h.fetchUrls[0], /provider=deepseek-account/);
		assert.match(h.fetchUrls[0], /model=deepseek-chat/);
	} finally { h.unmount(); }
});

test('没有会话 / 投影未到时不带参数（宿主回退全局默认）', async () => {
	const h = await harness(sessionState(null));
	try {
		assert.equal(h.fetchUrls.length, 1);
		assert.doesNotMatch(h.fetchUrls[0], /provider=/);
		assert.doesNotMatch(h.fetchUrls[0], /model=/);
		// 投影随后到达：补一次带参数的请求。
		const urls = await h.switchTo(sessionState('qwen-token-plan-individual-cn', 'qwen4-max'));
		assert.match(urls[1], /provider=qwen-token-plan-individual-cn/);
	} finally { h.unmount(); }
});
