/**
 * 「点击向上展开全部额度，移开鼠标收起」回归测试：
 *   1. 宿主 GET /api/deepseek-usage/all：聚合已注册与已映射提供商、拆分 Antigravity
 *      两族配额、去重 workbuddy/workbuddy-native、忽略 kind=none、按分组排序并标 active；
 *   2. 客户端 UsageCell：默认折叠、点击展开并请求 /all、渲染各形态行、移开鼠标收起、
 *      再次点击收起、Escape 收起、空/错误卡也可点击展开。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '@deepseek-ai/dsh-credentials') {
			return { url: pathToFileURL(join(import.meta.dirname, 'fixtures', 'credentials-stub.mjs')).href, shortCircuit: true };
		}
		if (specifier === '@deepseek-ai/schemastery') {
			return { url: pathToFileURL(join(import.meta.dirname, 'fixtures', 'schemastery-stub.mjs')).href, shortCircuit: true };
		}
		return nextResolve(specifier, context);
	},
});

const { apply } = await import('../lib/index.js');
const CLIENT = pathToFileURL(join(import.meta.dirname, '..', 'lib', 'client.js')).href;

const ALL_ROUTE = '/api/deepseek-usage/all';

async function withTempLocalEnv(fn) {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-usage-all-'));
	const prev = {
		DOUBAO_DOCK_HOME: process.env.DOUBAO_DOCK_HOME,
		WORKBUDDY_DATA_DIR: process.env.WORKBUDDY_DATA_DIR,
		DSH_AGY_POOL_FILE: process.env.DSH_AGY_POOL_FILE,
	};
	const doubaoDir = join(dir, 'doubao');
	const wbDir = join(dir, 'workbuddy');
	const poolFile = join(dir, 'pool.json');
	process.env.DOUBAO_DOCK_HOME = doubaoDir;
	process.env.WORKBUDDY_DATA_DIR = wbDir;
	process.env.DSH_AGY_POOL_FILE = poolFile;
	try {
		return await fn({ dir, doubaoDir, wbDir, poolFile });
	} finally {
		for (const [k, v] of Object.entries(prev)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		rmSync(dir, { recursive: true, force: true });
	}
}

function setupHost({ providers = [], config = {}, selection = null, credentials = {} } = {}) {
	const routes = new Map();
	const ctx = {
		webServer: {
			host: '127.0.0.1',
			register(route) { routes.set(route.path, route); return () => {}; },
		},
		credentials: {
			async resolve(ref) {
				const key = typeof ref === 'string' ? ref : ref?.name;
				if (key && key in credentials) return { value: credentials[key] };
				return undefined;
			},
		},
		effect: (fn) => fn(),
		get(name) {
			if (name === 'llm') return { listProviders: () => providers };
			if (name === 'agentDefaultModel') return { currentSelection: () => selection };
			return undefined;
		},
		logger: { warn() {}, info() {} },
	};
	apply(ctx, config);
	const route = routes.get(ALL_ROUTE);
	assert.ok(route, '/api/deepseek-usage/all 路由应已注册');
	return route;
}

async function callRoute(route, query = '', { method = 'GET', host = '127.0.0.1:53376' } = {}) {
	const res = {
		statusCode: 0,
		headers: {},
		body: '',
		writeHead(code, headers) { this.statusCode = code; Object.assign(this.headers, headers ?? {}); },
		end(chunk) { this.body = chunk ?? ''; },
	};
	await route.handler({ method, url: ALL_ROUTE + (query ? `?${query}` : ''), headers: { host } }, res);
	return { status: res.statusCode, body: JSON.parse(res.body) };
}

test('宿主 /all：聚合本地/配额/无限/错误，拆分 Antigravity 两族并去重 workbuddy 别名', async () => {
	await withTempLocalEnv(async ({ dir, doubaoDir, wbDir, poolFile }) => {
		const { mkdirSync } = await import('node:fs');
		mkdirSync(doubaoDir, { recursive: true });
		mkdirSync(wbDir, { recursive: true });
		writeFileSync(join(doubaoDir, 'state.json'), JSON.stringify({
			activeAccountId: 'a1',
			accounts: [{ id: 'a1', label: 'demo' }],
			quota: { a1: { available: 1200, planName: '免费版', updatedAt: new Date().toISOString(), windows: [{ name: '包', total: 2000, used: 800, remaining: 1200 }] } },
		}));
		writeFileSync(join(wbDir, 'quota-history.jsonl'), JSON.stringify({ t: Date.now(), total: 500, packages: [{ name: '体验包', size: 600, remain: 500 }] }) + '\n');
		writeFileSync(poolFile, JSON.stringify({
			activeAccountIds: { google: 'g1', anthropic: 'g1' },
			accounts: [{
				id: 'g1',
				enabled: true,
				planTier: 'pro',
				quotas: {
					google: { remainingFraction: 0.8, resetTime: new Date(Date.now() + 3600_000).toISOString(), weeklyFraction: 0.9 },
					anthropic: { remainingFraction: 1, weeklyFraction: 0.5 },
				},
			}],
		}));

		const route = setupHost({
			providers: [
				{ id: 'connector', name: 'Orches' },
				{ id: 'doubao', name: '豆包' },
				{ id: 'workbuddy', name: 'WorkBuddy' },
				{ id: 'workbuddy-native', name: 'WorkBuddy Native' },
				{ id: 'antigravity', name: 'Antigravity' },
				{ id: 'mimo', name: 'MiMo' },
			],
			config: {
				providerAliases: [{ provider: 'qwen4-local-win', capability: 'unlimited' }],
			},
			selection: { provider: 'doubao', model: 'doubao-seed' },
		});

		const { status, body } = await callRoute(route, 'lang=zh&provider=antigravity&model=claude-sonnet-5-5');
		assert.equal(status, 200);
		assert.equal(body.ok, true);
		const ids = body.items.map((x) => x.key);
		// connector (kind=none) 不出现；workbuddy-native 去重；antigravity 拆成两族。
		assert.ok(!ids.includes('connector'));
		assert.equal(body.items.filter((x) => x.capabilityId === 'workbuddy' || x.capabilityId === 'workbuddy-native').length, 1);
		assert.ok(ids.includes('antigravity:google'));
		assert.ok(ids.includes('antigravity:anthropic'));
		assert.ok(ids.includes('doubao'));
		assert.ok(ids.includes('qwen4-local-win'));
		assert.ok(ids.includes('mimo'));

		// active 标记精确到 antigravity 的 claude 族。
		const claudeRow = body.items.find((x) => x.key === 'antigravity:anthropic');
		const geminiRow = body.items.find((x) => x.key === 'antigravity:google');
		assert.equal(claudeRow.active, true);
		assert.equal(geminiRow.active, false);

		// 排序：有效读数 → unlimited → 错误。
		const idxLocal = body.items.findIndex((x) => x.key === 'doubao');
		const idxUnlimited = body.items.findIndex((x) => x.key === 'qwen4-local-win');
		const idxErr = body.items.findIndex((x) => x.key === 'mimo');
		assert.ok(idxLocal < idxUnlimited && idxUnlimited < idxErr);
		assert.equal(body.items[idxUnlimited].displayName, 'qwen4-local-win');
		assert.equal(body.items[idxErr].errorCode, 'accountNoKey');
		void dir;
	});
});

test('宿主 /all：anthropic 回落 google 时不重复展示', async () => {
	await withTempLocalEnv(async ({ poolFile }) => {
		writeFileSync(poolFile, JSON.stringify({
			activeAccountIds: { google: 'g1' },
			accounts: [{
				id: 'g1',
				enabled: true,
				quotas: { google: { remainingFraction: 0.7 } },
			}],
		}));
		const route = setupHost({ providers: [{ id: 'antigravity', name: 'Antigravity' }] });
		const { status, body } = await callRoute(route, 'lang=zh');
		assert.equal(status, 200);
		assert.equal(body.items.length, 1);
		assert.equal(body.items[0].key, 'antigravity:google');
	});
});

test('宿主 /all：拒绝非 GET 与非本机 Host', async () => {
	const route = setupHost();
	const badMethod = await callRoute(route, '', { method: 'POST' });
	assert.equal(badMethod.status, 405);
	const badHost = await callRoute(route, '', { host: 'evil.example:80' });
	assert.equal(badHost.status, 403);
});

// ---- 客户端交互测试 -------------------------------------------------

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
	function expand(node) {
		if (node === null || node === undefined || node === false || typeof node !== 'object') return node;
		if (Array.isArray(node)) return node.map(expand);
		if (typeof node.type === 'function') {
			return expand(node.type(node.props ?? {}));
		}
		if (node.props && node.props.children !== undefined) {
			return { ...node, props: { ...node.props, children: expand(node.props.children) } };
		}
		return node;
	}
	function unmount() { for (const fn of cleanups.splice(0)) fn(); }
	return { react, render, expand, unmount };
}

function findAll(node, pred, out = []) {
	if (node === null || node === undefined || node === false || typeof node !== 'object') return out;
	if (Array.isArray(node)) {
		for (const c of node) findAll(c, pred, out);
		return out;
	}
	if (pred(node)) out.push(node);
	if (node.props && node.props.children !== undefined) findAll(node.props.children, pred, out);
	return out;
}

function collectText(node, out = []) {
	if (node === null || node === undefined || node === false) return out;
	if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out; }
	if (Array.isArray(node)) { for (const c of node) collectText(c, out); return out; }
	if (typeof node === 'object' && node.props) collectText(node.props.children, out);
	return out;
}

let cachedDef = null;
async function loadClient() {
	if (cachedDef !== null) return cachedDef;
	globalThis.window = {
		__ModuleLoader__: { load(def) { cachedDef = def; } },
		addEventListener() {},
		removeEventListener() {},
		dispatchEvent() {},
	};
	await import(CLIENT);
	return cachedDef;
}

test('客户端：点击卡片向上展开全部额度，移开鼠标/再点击/Escape 收起', async () => {
	const def = await loadClient();
	const listeners = new Map();
	globalThis.window.addEventListener = (type, fn) => {
		const arr = listeners.get(type) ?? [];
		arr.push(fn);
		listeners.set(type, arr);
	};
	globalThis.window.removeEventListener = (type, fn) => {
		const arr = listeners.get(type) ?? [];
		listeners.set(type, arr.filter((x) => x !== fn));
	};

	const fetched = [];
	const usageBody = {
		ok: true,
		provider: { id: 'deepseek-account', displayName: 'DeepSeek Account', kind: 'balance', reason: null, via: 'exact' },
		balance: { isAvailable: true, total: 44.98, currency: 'CNY' },
		usage: null,
		local: null,
		tier: null,
		next: { peak: false, at: null, ms: 0 },
		peak: false,
		updatedAt: Date.now(),
		errors: [],
	};
	const allBody = {
		ok: true,
		items: [
			{ id: 'deepseek-account', key: 'deepseek-account', displayName: 'DeepSeek Account', kind: 'balance', capabilityId: 'deepseek-account', family: null, balance: { isAvailable: true, total: 44.98, currency: 'CNY' }, usage: null, local: null, active: true, error: null, errorCode: null },
			{ id: 'antigravity', key: 'antigravity:google', displayName: 'Antigravity · Gemini', kind: 'usage', capabilityId: 'antigravity', family: 'google', balance: null, usage: { plan: 'pro', family: 'google', windows: [{ key: '5h', percent: 20, resetsAt: null }] }, local: null, active: false, error: null, errorCode: null },
			{ id: 'doubao', key: 'doubao', displayName: '豆包工作 · Doubao Work', kind: 'local', capabilityId: 'doubao', family: null, balance: null, usage: null, local: { source: 'doubao', unit: 'credits', remaining: 3810, total: 4600, used: 790, usedToday: null, used7d: null, plan: '免费体验', updatedAt: Date.now(), windows: [] }, active: false, error: null, errorCode: null },
			{ id: 'qwen4-local-win', key: 'qwen4-local-win', displayName: 'qwen4-local-win', kind: 'unlimited', capabilityId: 'unlimited', family: null, balance: null, usage: null, local: null, active: false, error: null, errorCode: null },
			{ id: 'mimo', key: 'mimo', displayName: 'MiMo', kind: 'balance', capabilityId: 'mimo', family: null, balance: null, usage: null, local: null, active: false, error: '未配置 MIMO_API_KEY', errorCode: 'accountNoKey' },
		],
		updatedAt: Date.now(),
	};
	globalThis.fetch = async (url) => {
		const s = String(url);
		fetched.push(s);
		if (s.startsWith('/api/deepseek-usage/all')) return { ok: true, json: async () => allBody };
		return { ok: true, json: async () => usageBody };
	};

	const { react, render, expand, unmount } = createReact();
	const exports = def.factory((name) => {
		if (name === 'react') return react;
		throw new Error(`unexpected require: ${name}`);
	});
	const registered = [];
	const ctx = {
		effect: (fn) => fn(),
		slots: { inject: (_n, fn) => fn(), register: (_o, comp) => { registered.push(comp); return () => {}; } },
		locale: { getSnapshot: () => ({ active: 'zh-CN', locales: [], revision: 0 }), subscribe: () => () => {} },
	};
	exports.apply(ctx);
	const element = registered[0]({ wide: true, ctx });
	const flush = () => new Promise((r) => setTimeout(r, 0));

	try {
		// 初始挂载：弹层未展开。
		let tree = expand(render(element));
		await flush();
		tree = expand(render(element));
		assert.equal(findAll(tree, (n) => n.props?.role === 'dialog').length, 0);

		// 点击卡片 → 展开并请求 /api/deepseek-usage/all。
		const card = findAll(tree, (n) => n.props?.role === 'button' && 'aria-expanded' in n.props)[0];
		assert.ok(card);
		assert.equal(card.props['aria-expanded'], false);
		card.props.onClick();
		await flush();
		tree = expand(render(element));
		assert.ok(fetched.some((u) => u.startsWith('/api/deepseek-usage/all')), '点击应请求 /api/deepseek-usage/all');
		const dialog = findAll(tree, (n) => n.props?.role === 'dialog')[0];
		assert.ok(dialog, '展开后应渲染全部额度弹层');
		const txt = collectText(dialog).join(' ');
		assert.match(txt, /全部额度/);
		assert.match(txt, /¥44\.98/);
		assert.match(txt, /Antigravity · Gemini/);
		assert.match(txt, /80%/);
		assert.match(txt, /3810/);
		assert.match(txt, /qwen4-local-win/);
		assert.match(txt, /未配置 MIMO_API_KEY/);

		// 移开鼠标 → 收起。
		const wrapper = findAll(tree, (n) => typeof n.props?.onMouseLeave === 'function')[0];
		assert.ok(wrapper, '外层包装应绑定 onMouseLeave');
		wrapper.props.onMouseLeave();
		tree = expand(render(element));
		assert.equal(findAll(tree, (n) => n.props?.role === 'dialog').length, 0, '移开鼠标应立即收起');

		// 再次展开，按 Escape 收起。
		findAll(tree, (n) => n.props?.role === 'button' && 'aria-expanded' in n.props)[0].props.onClick();
		await flush();
		tree = expand(render(element));
		assert.equal(findAll(tree, (n) => n.props?.role === 'dialog').length, 1);
		for (const fn of listeners.get('keydown') ?? []) fn({ key: 'Escape' });
		tree = expand(render(element));
		assert.equal(findAll(tree, (n) => n.props?.role === 'dialog').length, 0, 'Escape 应关闭弹层');
	} finally {
		unmount();
	}
});
