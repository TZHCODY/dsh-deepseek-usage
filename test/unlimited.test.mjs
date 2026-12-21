/**
 * 不限额度能力（kind=unlimited）：本地 / 自托管模型没有账户口径。
 * 映射到 `unlimited` 后：
 *   - 能力表把它列进 supported / aliasable，凭据引用恒为空；
 *   - 宿主路由不读凭据、不联网，直接返回 kind=unlimited、errors=[]；
 *   - 客户端渲染 ∞ 与「无限额度」标签，折叠态给中性灰点与说明。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

import {
  accountCapabilityOf,
  aliasableProviderIds,
  candidateRefsOf,
  supportedProviderIds,
} from '../lib/accounts.js';
import { createProviderResolver, normalizeAliases } from '../lib/providers.js';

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

const ROUTE = '/api/deepseek-usage';
const CLIENT = pathToFileURL(join(import.meta.dirname, '..', 'lib', 'client.js')).href;

test('能力表：unlimited 是不限额度能力，可映射且没有凭据引用', () => {
  const entry = accountCapabilityOf('unlimited');
  assert.ok(entry);
  assert.equal(entry.kind, 'unlimited');
  assert.equal(entry.displayName, '无限额度');
  assert.ok(supportedProviderIds().includes('unlimited'));
  assert.ok(aliasableProviderIds().includes('unlimited'));
  assert.deepEqual(candidateRefsOf('unlimited'), []);
});

test('用户映射：local-qwen4 映射到 unlimited 后解析为 kind=unlimited', () => {
  const { aliases, warnings } = normalizeAliases([{ provider: 'local-qwen4', capability: 'unlimited' }]);
  assert.deepEqual(warnings, []);
  const resolution = createProviderResolver(aliases).resolve('local-qwen4');
  assert.ok(resolution);
  assert.equal(resolution.capabilityId, 'unlimited');
  assert.equal(resolution.entry.kind, 'unlimited');
  assert.equal(resolution.via, 'alias');
  assert.deepEqual(resolution.refs, []);
});

function setupHost() {
  const routes = new Map();
  const ctx = {
    webServer: {
      host: '127.0.0.1',
      register(route) { routes.set(route.path, route); return () => {}; },
    },
    effect: (fn) => fn(),
    get() { return undefined; },
    logger: { warn() {}, info() {} },
  };
  apply(ctx, { providerAliases: [{ provider: 'local-qwen4', capability: 'unlimited' }] });
  const route = routes.get(ROUTE);
  assert.ok(route, '用量路由应已注册');
  return route;
}

async function request(route, query) {
  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(code, headers) { this.statusCode = code; Object.assign(this.headers, headers ?? {}); },
    end(chunk) { this.body = chunk ?? ''; },
  };
  const req = {
    method: 'GET',
    url: ROUTE + (query ? `?${query}` : ''),
    headers: { host: '127.0.0.1:55534' },
  };
  await route.handler(req, res);
  assert.equal(res.statusCode, 200, `应 200：${res.body}`);
  return JSON.parse(res.body);
}

test('宿主路由：映射到 unlimited 的本地路由返回 kind=unlimited 且无错误', async () => {
  const route = setupHost();
  const body = await request(route, 'lang=zh&provider=local-qwen4&model=qwen4-35b-a3b-abliterated');
  assert.equal(body.ok, true);
  assert.equal(body.provider.id, 'local-qwen4');
  assert.equal(body.provider.kind, 'unlimited');
  assert.equal(body.provider.via, 'alias');
  assert.deepEqual(body.errors, []);
  assert.equal(body.usage, null);
  assert.equal(body.local, null);
  assert.equal(body.pricing.provider, 'local-qwen4');
  assert.equal(body.pricing.capability, 'unlimited');
});

// ---- 客户端渲染 ----------------------------------------------------------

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
      const value = first && seed !== undefined ? seed : (typeof init === 'function' ? init() : init);
      return [value, () => {}];
    },
    useEffect() {},
    useCallback(fn) { return fn; },
    useRef(value) { return { current: value }; },
    useMemo(fn) { return fn(); },
    useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot(); },
  };
}

function textOfTree(node, react, out = []) {
  if (node === null || node === undefined || node === false) return out;
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out; }
  if (Array.isArray(node)) { for (const child of node) textOfTree(child, react, out); return out; }
  if (typeof node === 'object' && node.props) {
    if (typeof node.type === 'function') { react.hooks.index = 0; return textOfTree(node.type(node.props), react, out); }
    textOfTree(node.props.children, react, out);
  }
  return out;
}

function titlesOfTree(node, react, out = []) {
  if (node === null || node === undefined || node === false) return out;
  if (Array.isArray(node)) { for (const child of node) titlesOfTree(child, react, out); return out; }
  if (typeof node === 'object' && node.props) {
    if (typeof node.type === 'function') { react.hooks.index = 0; return titlesOfTree(node.type(node.props), react, out); }
    if (typeof node.props.title === 'string' && node.props.title !== '') out.push(node.props.title);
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
  assert.ok(cachedDefinition, '客户端模块应调用 window.__ModuleLoader__.load');
  return cachedDefinition;
}

const UNLIMITED_DATA = {
  ok: true,
  provider: { id: 'local-qwen4', displayName: '无限额度', kind: 'unlimited', reason: null, via: 'alias' },
  balance: { isAvailable: null, total: null, currency: null },
  usage: null,
  local: null,
  tier: { input: null, cacheRead: null, cacheWrite: null, output: null, model: 'qwen4-35b-a3b-abliterated', known: false, currency: 'CNY', window: null },
  next: { peak: false, at: null, ms: 0 },
  peak: false,
  updatedAt: Date.now(),
  errors: [],
};

async function renderCard(wide) {
  const definition = await loadClient();
  const react = fakeReact(UNLIMITED_DATA);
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
  react.hooks.index = 0;
  const tree = registered[0]({ wide, ctx });
  return { text: textOfTree(tree, react).join(' '), titles: titlesOfTree(tree, react) };
}

test('客户端：kind=unlimited 卡片显示 ∞ 与「无限额度」标签', async () => {
  const { text, titles } = await renderCard(true);
  assert.match(text, /∞/);
  assert.match(text, /无限额度/);
  assert.ok(titles.some((line) => line.includes('本地模型')), `悬浮说明应说明本地模型：${JSON.stringify(titles)}`);
});

test('客户端：kind=unlimited 折叠态给中性说明，不渲染成错误', async () => {
  const { titles } = await renderCard(false);
  assert.ok(titles.some((line) => line.includes('本地模型')), `折叠态应给无限额度说明：${JSON.stringify(titles)}`);
  assert.ok(!titles.some((line) => line.includes('余额读取失败')), '不应显示错误文案');
});

