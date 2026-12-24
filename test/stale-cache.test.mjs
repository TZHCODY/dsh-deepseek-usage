/**
 * 过期读数兜底（stale / 已过期）与点击重新读取回归测试：
 *   1. 宿主 /api/deepseek-usage 与 /api/deepseek-usage/all：百炼 CLI 成功一次后再失败，
 *      返回 stale=true 并保留上次 usage + lastUpdatedAt；带上 ?refresh=1 重读恢复后回到 stale=false。
 *   2. 宿主本地读数：豆包 state.json 成功后被写坏（localShape），返回 stale=true 并保留上次积分。
 *   3. 宿主 Antigravity：anthropic 回落 google 时不会污染 anthropic 的 lastGood 桶。
 *   4. 客户端 UsageCell：
 *      - 宿主返回 stale=true 时保留进度条并显示「已过期」，点击卡片或徽章携带 refresh=1 重读；
 *      - fetch 网络失败但已有上次读数时保留上次额度并显示「已过期」，点击后重读恢复；
 *      - 折叠态显示琥珀色圆点与「已过期」说明（而不是错误红点）；
 *      - 全部额度弹层里的 stale 行展示上次额度与「已过期」标签，点击触发刷新。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

const ROUTE = '/api/deepseek-usage';
const ALL_ROUTE = '/api/deepseek-usage/all';

function setupHost({ providers = [], config = {}, selection = null } = {}) {
  const routes = new Map();
  const ctx = {
    webServer: {
      host: '127.0.0.1',
      register(route) { routes.set(route.path, route); return () => {}; },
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
  return {
    route: routes.get(ROUTE),
    allRoute: routes.get(ALL_ROUTE),
  };
}

async function callRoute(route, path, query = '') {
  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(code, headers) { this.statusCode = code; Object.assign(this.headers, headers ?? {}); },
    end(chunk) { this.body = chunk ?? ''; },
  };
  await route.handler({ method: 'GET', url: path + (query ? `?${query}` : ''), headers: { host: '127.0.0.1:53376' } }, res);
  assert.equal(res.statusCode, 200, `应 200：${res.body}`);
  return JSON.parse(res.body);
}

test('宿主：百炼 CLI 成功后失败返回 stale=true 与上次额度，refresh=1 跳过缓存并恢复', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-usage-stale-cli-'));
  const script = join(dir, 'fake-bl.mjs');
  const stateFile = join(dir, 'mode.txt');
  writeFileSync(stateFile, 'ok1');
  writeFileSync(
    script,
    `import { readFileSync } from 'node:fs';
const mode = readFileSync(${JSON.stringify(stateFile)}, 'utf8').trim();
if (mode === 'ok1') {
  console.log(JSON.stringify({ per1MonthPercentage: 0.42, per1MonthResetTime: 1799942400000, hasQuotaData: true }));
} else if (mode === 'ok2') {
  console.log(JSON.stringify({ per1MonthPercentage: 0.48, per1MonthResetTime: 1799942400000, hasQuotaData: true }));
} else {
  console.error('network failure');
  process.exit(1);
}\n`,
  );
  const prevScript = process.env.DSH_BAILIAN_SCRIPT;
  const prevHome = process.env.DSH_BAILIAN_HOME;
  process.env.DSH_BAILIAN_SCRIPT = script;
  process.env.DSH_BAILIAN_HOME = dir;
  try {
    const { route, allRoute } = setupHost({
      providers: [{ id: 'qwen-token-plan-individual-cn', name: 'Qwen' }],
    });

    // 1. 首次成功
    const first = await callRoute(route, ROUTE, 'lang=zh&provider=qwen-token-plan-individual-cn&model=qwen4-max');
    assert.equal(first.stale, false);
    assert.deepEqual(first.errors, []);
    assert.equal(first.usage.windows[0].percent, 42);
    assert.equal(typeof first.lastUpdatedAt, 'number');

    // 2. 失败 + refresh=1 跳过短期缓存 → 返回 stale=true 并保留 42%
    writeFileSync(stateFile, 'fail');
    const second = await callRoute(route, ROUTE, 'lang=zh&provider=qwen-token-plan-individual-cn&model=qwen4-max&refresh=1');
    assert.equal(second.stale, true);
    assert.equal(second.errorCode, 'cliFailed');
    assert.ok(second.errors.length > 0);
    assert.equal(second.usage.windows[0].percent, 42);
    assert.equal(second.lastUpdatedAt, first.lastUpdatedAt);

    // /all 同步返回 stale=true 与保留额度
    const all = await callRoute(allRoute, ALL_ROUTE, 'lang=zh&refresh=1');
    const qwenItem = all.items.find((x) => x.id === 'qwen-token-plan-individual-cn');
    assert.ok(qwenItem);
    assert.equal(qwenItem.stale, true);
    assert.equal(qwenItem.usage.windows[0].percent, 42);
    assert.equal(qwenItem.lastUpdatedAt, first.lastUpdatedAt);
    assert.ok(qwenItem.error);

    // 3. 恢复后 refresh=1 重新拿到新值 48%，stale 清零
    writeFileSync(stateFile, 'ok2');
    const third = await callRoute(route, ROUTE, 'lang=zh&provider=qwen-token-plan-individual-cn&model=qwen4-max&refresh=1');
    assert.equal(third.stale, false);
    assert.deepEqual(third.errors, []);
    assert.equal(third.usage.windows[0].percent, 48);
  } finally {
    if (prevScript === undefined) delete process.env.DSH_BAILIAN_SCRIPT;
    else process.env.DSH_BAILIAN_SCRIPT = prevScript;
    if (prevHome === undefined) delete process.env.DSH_BAILIAN_HOME;
    else process.env.DSH_BAILIAN_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('宿主：豆包本地文件读到后再损坏时返回 stale=true 并保留上次积分', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-usage-stale-local-'));
  const statePath = join(dir, 'state.json');
  const prev = process.env.DOUBAO_DOCK_HOME;
  process.env.DOUBAO_DOCK_HOME = dir;
  try {
    writeFileSync(statePath, JSON.stringify({
      activeAccountId: 'a1',
      accounts: [{ id: 'a1', label: 'demo' }],
      quota: { a1: { available: 3200, planName: '免费体验', updatedAt: new Date().toISOString(), windows: [] } },
    }));
    const { route } = setupHost({ providers: [{ id: 'doubao', name: '豆包' }] });
    const okRes = await callRoute(route, ROUTE, 'lang=zh&provider=doubao&model=doubao-seed');
    assert.equal(okRes.stale, false);
    assert.equal(okRes.local.remaining, 3200);

    // 写坏文件，确认返回 stale=true + 保留 3200
    writeFileSync(statePath, '{broken json');
    const badRes = await callRoute(route, ROUTE, 'lang=zh&provider=doubao&model=doubao-seed&refresh=1');
    assert.equal(badRes.stale, true);
    assert.equal(badRes.errorCode, 'localShape');
    assert.equal(badRes.local.remaining, 3200);
    assert.equal(badRes.lastUpdatedAt, okRes.lastUpdatedAt);
  } finally {
    if (prev === undefined) delete process.env.DOUBAO_DOCK_HOME;
    else process.env.DOUBAO_DOCK_HOME = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('宿主：Antigravity anthropic 回落 google 后再失败不会用 google 冒充 anthropic', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-usage-stale-agy-'));
  const poolFile = join(dir, 'pool.json');
  const prev = process.env.DSH_AGY_POOL_FILE;
  process.env.DSH_AGY_POOL_FILE = poolFile;
  try {
    writeFileSync(poolFile, JSON.stringify({
      activeAccountIds: { google: 'g1' },
      accounts: [{
        id: 'g1',
        enabled: true,
        quotas: { google: { remainingFraction: 0.6, weeklyFraction: 0.7 } },
      }],
    }));
    const { route } = setupHost({ providers: [{ id: 'antigravity', name: 'Antigravity' }] });
    // 请求 Claude（回落到 google）
    const fallback = await callRoute(route, ROUTE, 'lang=zh&provider=antigravity&model=claude-sonnet-5-5');
    assert.equal(fallback.usage.family, 'google');

    // 破坏文件后分别请求 google 与 claude
    writeFileSync(poolFile, '{broken');
    const googleStale = await callRoute(route, ROUTE, 'lang=zh&provider=antigravity&model=gemini-pro&refresh=1');
    assert.equal(googleStale.stale, true);
    assert.equal(googleStale.usage.family, 'google');

    const claudeFail = await callRoute(route, ROUTE, 'lang=zh&provider=antigravity&model=claude-sonnet-5-5&refresh=1');
    assert.equal(claudeFail.stale, false);
    assert.equal(claudeFail.usage, null);
  } finally {
    if (prev === undefined) delete process.env.DSH_AGY_POOL_FILE;
    else process.env.DSH_AGY_POOL_FILE = prev;
    rmSync(dir, { recursive: true, force: true });
  }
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
    if (typeof node.type === 'function') return expand(node.type(node.props ?? {}));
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
  if (Array.isArray(node)) { for (const c of node) findAll(c, pred, out); return out; }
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

test('客户端：千问过期后保留上次进度条并标注「已过期」，点击卡片或徽章携带 refresh=1 重读恢复', async () => {
  const def = await loadClient();
  const fetched = [];
  const oldAt = Date.now() - 10 * 60 * 1000;
  let phase = 'ok1';

  const makeUsage = (percent, { stale = false, errors = [], errorCode = null, lastUpdatedAt = Date.now() } = {}) => ({
    ok: true,
    provider: { id: 'qwen-token-plan-individual-cn', displayName: '千问 Token Plan（个人版）', kind: 'usage', reason: null, via: 'exact' },
    balance: { isAvailable: null, total: null, currency: null },
    usage: { plan: null, windows: [{ key: 'cycle', percent, resetsAt: 1799942400000 }] },
    local: null,
    tier: null,
    next: { peak: false, at: null, ms: 0 },
    peak: false,
    updatedAt: Date.now(),
    stale,
    lastUpdatedAt,
    errorCode,
    errors,
  });

  globalThis.fetch = async (url) => {
    const s = String(url);
    fetched.push(s);
    if (s.startsWith('/api/deepseek-usage/all')) {
      return {
        ok: true,
        json: async () => ({
          ok: true,
          items: [{
            id: 'qwen-token-plan-individual-cn',
            key: 'qwen-token-plan-individual-cn',
            displayName: '千问 Token Plan（个人版）',
            kind: 'usage',
            capabilityId: 'qwen-token-plan-individual-cn',
            family: null,
            balance: null,
            usage: { plan: null, windows: [{ key: 'cycle', percent: phase === 'ok2' ? 50 : 46, resetsAt: 1799942400000 }] },
            local: null,
            active: true,
            stale: phase !== 'ok2',
            lastUpdatedAt: oldAt,
            error: phase !== 'ok2' ? '读取千问用量失败，稍后再试' : null,
            errorCode: phase !== 'ok2' ? 'cliFailed' : null,
          }],
          updatedAt: Date.now(),
        }),
      };
    }
    if (s.startsWith('/api/deepseek-usage/holidays')) {
      return { ok: true, json: async () => ({ ok: true, ranges: [] }) };
    }
    if (phase === 'stale-host') {
      return { ok: true, json: async () => makeUsage(46, { stale: true, errors: ['读取千问用量失败，稍后再试'], errorCode: 'cliFailed', lastUpdatedAt: oldAt }) };
    }
    if (phase === 'fetch-err') {
      throw new Error('network down');
    }
    if (phase === 'ok2') {
      return { ok: true, json: async () => makeUsage(50) };
    }
    return { ok: true, json: async () => makeUsage(46, { lastUpdatedAt: oldAt }) };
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
  const useSessions = (sel) => sel({
    ids: ['s1'],
    byId: { s1: { id: 's1', retainedBy: { mainView: 1 } } },
    projectionsBySession: { s1: { values: { modelSelection: { next: { provider: 'qwen-token-plan-individual-cn', model: 'qwen4-max' } } } } },
  });
  const element = registered[0]({ wide: true, ctx, useSessions });
  const foldedElement = registered[0]({ wide: false, ctx, useSessions });
  const flush = () => new Promise((r) => setTimeout(r, 0));

  try {
    // 1. 首次成功（46% 已用 → 剩余 54）
    let tree = expand(render(element));
    await flush();
    tree = expand(render(element));
    let txt = collectText(tree).join(' ');
    assert.match(txt, /CYCLE/);
    assert.match(txt, /54/);
    assert.doesNotMatch(txt, /已过期/);

    // 2. 宿主返回 stale=true：仍显示 54 + 已过期徽章
    phase = 'stale-host';
    const cardBefore = findAll(tree, (n) => n.props?.role === 'button' && 'aria-expanded' in n.props)[0];
    cardBefore.props.onClick();
    await flush();
    tree = expand(render(element));
    txt = collectText(tree).join(' ');
    assert.match(txt, /54/, '过期时应继续显示上次剩余额度');
    assert.match(txt, /已过期/, '过期时应显示已过期标记');
    assert.match(txt, /10 分钟/, '过期时应显示上次读取距今时长');

    // 弹层里千问行同样保留进度条 + 已过期标签（而不是「—」和纯红字）
    const dialog = findAll(tree, (n) => n.props?.role === 'dialog')[0];
    assert.ok(dialog);
    const dialogTxt = collectText(dialog).join(' ');
    assert.match(dialogTxt, /54%/);
    assert.match(dialogTxt, /已过期/);
    assert.doesNotMatch(dialogTxt, /读取千问用量失败/);

    // 3. 点击「已过期」徽章 → 强制 refresh=1 重读并恢复到 50% 已用（剩余 50）
    phase = 'ok2';
    const retryBtn = findAll(tree, (n) => n.type === 'button' && collectText(n).join('').includes('已过期'))[0];
    assert.ok(retryBtn, '应有可点击的「已过期」徽章按钮');
    retryBtn.props.onClick({ stopPropagation() {} });
    assert.ok(fetched.some((u) => u.startsWith('/api/deepseek-usage?') && u.includes('refresh=1')), '点击徽章应带 refresh=1 重读');
    await flush();
    tree = expand(render(element));
    txt = collectText(tree).join(' ');
    assert.match(txt, /50/);
    assert.doesNotMatch(txt, /已过期/, '恢复成功后应去掉已过期标记');

    // 4. 收起后再次点击展开，触发 fetch 直接抛异常：仍保留上次 50，并标注已过期
    phase = 'fetch-err';
    let cardNow = findAll(tree, (n) => n.props?.role === 'button' && 'aria-expanded' in n.props)[0];
    cardNow.props.onClick(); // 收起
    tree = expand(render(element));
    cardNow = findAll(tree, (n) => n.props?.role === 'button' && 'aria-expanded' in n.props)[0];
    cardNow.props.onClick(); // 再次展开并重读
    await flush();
    tree = expand(render(element));
    txt = collectText(tree).join(' ');
    assert.match(txt, /50/, 'fetch 异常后仍应保留上次额度');
    assert.match(txt, /已过期/, 'fetch 异常后应标注已过期');

    // 5. 折叠态：说明含「已过期」，而不是「余额读取失败」
    const folded = expand(render(foldedElement));
    const foldedBtn = findAll(folded, (n) => n.props?.role === 'button')[0];
    assert.match(foldedBtn.props.title, /已过期/);
  } finally {
    unmount();
  }
});
