import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  accountCapabilityOf,
  aliasableProviderIds,
  candidateRefsOf,
  supportedProviderIds,
} from '../lib/accounts.js';
import { createProviderResolver, normalizeAliases } from '../lib/providers.js';
import {
  LOCAL_EMPTY,
  LOCAL_MISSING,
  antigravityFamilyOf,
  antigravityPoolFile,
  doubaoStateFile,
  isLocalCapability,
  localReaderFor,
  readAntigravityAccount,
  readDoubaoAccount,
  readWorkbuddyAccount,
  workbuddyDir,
  workbuddyQuotaHistoryFile,
  workbuddyUsageFile,
} from '../lib/local.js';

const DAY = 24 * 60 * 60 * 1000;

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'dsh-usage-local-'));
}

function writeJson(file, value) {
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
}

function doubaoState(overrides = {}) {
  return {
    version: 2,
    activeAccountId: 'acc-1',
    accounts: [{ id: 'acc-1', label: 'demo', identity: { nickname: 'demo' } }],
    quota: {
      'acc-1': {
        planName: '免费体验',
        available: 2600,
        windows: [
          { name: '活动赠送额度', total: 2600, used: 0, remaining: 2600, unit: '积分', resetAt: '2026-12-29T06:32:24.268Z' },
        ],
        updatedAt: '2026-12-13T06:35:49.009Z',
      },
    },
    ...overrides,
  };
}

test('能力表：doubao / workbuddy / workbuddy-native 都是 local 能力', () => {
  for (const id of ['doubao', 'workbuddy', 'workbuddy-native']) {
    const entry = accountCapabilityOf(id);
    assert.ok(entry, `${id} 应被识别`);
    assert.equal(entry.kind, 'local');
    assert.ok(supportedProviderIds().includes(id));
    assert.ok(aliasableProviderIds().includes(id));
    // 本地能力没有凭据引用：不会去读 API Key。
    assert.deepEqual(candidateRefsOf(id), []);
    assert.ok(isLocalCapability(id));
    assert.equal(typeof localReaderFor(id), 'function');
  }
  assert.equal(localReaderFor('deepseek-official'), null);
  assert.equal(isLocalCapability('moonshotai'), false);
});

test('能力表：antigravity 是 usage 形态的本地能力（配额比例，不是余额）', () => {
  const entry = accountCapabilityOf('antigravity');
  assert.ok(entry);
  assert.equal(entry.kind, 'usage');
  assert.equal(entry.local, true);
  assert.deepEqual(entry.windows, ['5h', '7d']);
  assert.ok(supportedProviderIds().includes('antigravity'));
  assert.ok(aliasableProviderIds().includes('antigravity'));
  assert.equal(typeof localReaderFor('antigravity'), 'function');
});

test('能力表：用户映射可以指向本地能力', () => {
  const { aliases, warnings } = normalizeAliases([{ provider: 'doubao-plus', capability: 'doubao' }]);
  assert.deepEqual(warnings, []);
  const resolution = createProviderResolver(aliases).resolve('doubao-plus');
  assert.ok(resolution);
  assert.equal(resolution.capabilityId, 'doubao');
  assert.equal(resolution.entry.kind, 'local');
  assert.equal(resolution.via, 'alias');
});

test('豆包驿站：读出剩余积分、额度窗口与套餐名', () => {
  const dir = tempDir();
  writeJson(join(dir, 'state.json'), doubaoState());
  const env = { DOUBAO_DOCK_HOME: dir };
  assert.equal(doubaoStateFile(env), join(dir, 'state.json'));

  const result = readDoubaoAccount(env);
  assert.equal(result.ok, true);
  const local = result.local;
  assert.equal(local.source, 'doubao');
  assert.equal(local.remaining, 2600);
  assert.equal(local.total, 2600);
  assert.equal(local.used, 0);
  assert.equal(local.plan, '免费体验');
  assert.equal(local.account, 'demo');
  assert.equal(local.windows.length, 1);
  assert.equal(local.windows[0].name, '活动赠送额度');
  assert.equal(local.windows[0].remaining, 2600);
  assert.equal(local.windows[0].resetsAt, Date.parse('2026-12-29T06:32:24.268Z'));
  assert.equal(local.updatedAt, Date.parse('2026-12-13T06:35:49.009Z'));
  // 没有按天账本：不拿窗口里的"已用"冒充今日用量。
  assert.equal(local.usedToday, null);
  assert.equal(local.used7d, null);
});

test('豆包驿站：缺文件 / 缺额度 / 坏 JSON 分别给分类', () => {
  const empty = readDoubaoAccount({ DOUBAO_DOCK_HOME: tempDir() });
  assert.deepEqual(empty, { ok: false, code: LOCAL_MISSING });

  const noQuotaDir = tempDir();
  writeJson(join(noQuotaDir, 'state.json'), doubaoState({ quota: {} }));
  assert.deepEqual(readDoubaoAccount({ DOUBAO_DOCK_HOME: noQuotaDir }), { ok: false, code: LOCAL_EMPTY });

  const brokenDir = tempDir();
  writeJson(join(brokenDir, 'state.json'), '{not json');
  assert.deepEqual(readDoubaoAccount({ DOUBAO_DOCK_HOME: brokenDir }), { ok: false, code: 'localShape' });
});

test('豆包驿站：窗口只有 total/used 时用差值补 remaining', () => {
  const dir = tempDir();
  writeJson(join(dir, 'state.json'), doubaoState({
    quota: {
      'acc-1': {
        available: null,
        windows: [{ name: '包月', total: 500, used: 74 }],
        updatedAt: '2026-12-13T06:35:49.009Z',
      },
    },
  }));
  const local = readDoubaoAccount({ DOUBAO_DOCK_HOME: dir }).local;
  assert.equal(local.remaining, 426);
  assert.equal(local.total, 500);
  assert.equal(local.used, 74);
  assert.equal(local.plan, null);
});

test('WorkBuddy：余额快照 + 今日 / 7 天积分账本', () => {
  const dir = tempDir();
  const now = Date.now();
  const history = [
    { t: now - 2 * DAY, account: 'u1', total: 900, packages: [{ name: '体验包', size: 1000, remain: 900, expiresAt: '2027-01-01 00:00:00' }] },
    {
      t: now - 60_000,
      account: 'u1',
      total: 726,
      packages: [
        { name: '体验包', size: 500, remain: 426, expiresAt: '2026-12-31 23:59:59' },
        { name: '裂变包', size: 300, remain: 300, expiresAt: '2027-01-13 09:51:13' },
      ],
    },
  ];
  writeJson(join(dir, 'quota-history.jsonl'), history.map((row) => JSON.stringify(row)).join('\n') + '\n');
  // 「今日」条目必须落在本地当天：now - 1h 在每天 00:00–01:00 之间会掉进昨天，
  // 让 usedToday 断言在午夜后一小时内必挂。钳到本地零点之后。
  const dayStart = new Date(now); dayStart.setHours(0, 0, 0, 0);
  const todayT = Math.max(dayStart.getTime() + 1, now - 3600_000);
  const usage = [
    { t: now - 8 * DAY, ok: true, credit: 99 },   // 超出 7 天窗口：不计
    { t: now - 1 * DAY, ok: true, credit: 10 },
    { t: todayT, ok: true, credit: 6 },
    { t: now - 1800_000, ok: false, status: 401 }, // 失败行没有 credit：不计次数以外的任何数
    { t: now - 600_000, ok: true },                // 上游没回报 credit：不计，但算一次调用
  ];
  writeJson(join(dir, 'usage.jsonl'), usage.map((row) => JSON.stringify(row)).join('\n') + '\n');

  const env = { WORKBUDDY_DATA_DIR: dir };
  assert.equal(workbuddyDir(env), dir);
  assert.equal(workbuddyQuotaHistoryFile(env), join(dir, 'quota-history.jsonl'));
  assert.equal(workbuddyUsageFile(env), join(dir, 'usage.jsonl'));

  const result = readWorkbuddyAccount(env, now);
  assert.equal(result.ok, true);
  const local = result.local;
  assert.equal(local.source, 'workbuddy');
  assert.equal(local.remaining, 726);
  assert.equal(local.total, 800);
  assert.equal(local.used, 74);
  assert.equal(local.windows.length, 2);
  assert.equal(local.windows[1].name, '裂变包');
  assert.equal(local.windows[1].used, 0);
  assert.equal(local.account, 'u1');
  assert.equal(local.updatedAt, history[1].t);
  assert.equal(local.used7d, 16);
  assert.equal(local.usedToday, 6);
});

test('WorkBuddy：-1 不限量快照不当作余额', () => {
  const dir = tempDir();
  const now = Date.now();
  writeJson(join(dir, 'quota-history.jsonl'), `${JSON.stringify({ t: now, account: 'u2', total: -1, packages: [] })}\n`);
  writeJson(join(dir, 'usage.jsonl'), `${JSON.stringify({ t: now, ok: true, credit: 3 })}\n`);
  const local = readWorkbuddyAccount({ WORKBUDDY_DATA_DIR: dir }, now).local;
  assert.equal(local.remaining, null);
  assert.equal(local.used7d, 3);
});

test('WorkBuddy：两个文件都不存在时报 missing，空文件报 empty', () => {
  const missing = tempDir();
  assert.deepEqual(readWorkbuddyAccount({ WORKBUDDY_DATA_DIR: missing }), { ok: false, code: LOCAL_MISSING });

  const blank = tempDir();
  writeFileSync(join(blank, 'quota-history.jsonl'), '\n');
  writeFileSync(join(blank, 'usage.jsonl'), '\n');
  assert.deepEqual(readWorkbuddyAccount({ WORKBUDDY_DATA_DIR: blank }), { ok: false, code: LOCAL_EMPTY });
});

test('真实本机数据：解析出来是有限数字（存在时）', (t) => {
  const stateFile = doubaoStateFile(process.env);
  if (!existsSync(stateFile) || statSync(stateFile).size === 0) {
    t.diagnostic(`跳过：本机没有 ${stateFile}`);
  } else {
    const result = readDoubaoAccount(process.env);
    assert.equal(result.ok, true, `豆包状态应能解析：${JSON.stringify(result)}`);
    assert.ok(Number.isFinite(result.local.remaining));
  }
  const usageFile = workbuddyUsageFile(process.env);
  if (!existsSync(usageFile)) {
    t.diagnostic(`跳过：本机没有 ${usageFile}`);
  } else {
    const result = readWorkbuddyAccount(process.env);
    assert.equal(result.ok, true, `WorkBuddy 账本应能解析：${JSON.stringify(result)}`);
  }
});

/* ---------------- Antigravity（dsh-agy-link） ---------------- */

function agyPool(overrides = {}) {
  return {
    version: 1,
    mode: 'sequential',
    accounts: [
      {
        id: 'acc_main',
        alias: '主账号',
        enabled: true,
        authRequired: false,
        planTier: 'pro',
        quotas: {
          google: {
            remainingFraction: 0.9892671,
            resetTime: '2026-12-13T19:57:39Z',
            weeklyFraction: 0.98982954,
            weeklyResetTime: '2026-12-20T14:57:39Z',
            updatedAt: 1797173868701,
          },
          // 这一族上游没给任何比例（只有组描述）——用来测试"读不到时回落 google"。
          anthropic: { description: 'Models within this group: Claude', updatedAt: 1797173868701 },
        },
        cooldowns: {},
      },
    ],
    activeAccountIds: { google: 'acc_main', anthropic: 'acc_main' },
    lastActiveAccountId: 'acc_main',
    ...overrides,
  };
}

test('Antigravity：剩余比例换算成 5h / 7d 的已用百分比', () => {
  const dir = tempDir();
  writeJson(join(dir, 'pool.json'), agyPool());
  const env = { DSH_AGY_POOL_FILE: join(dir, 'pool.json') };
  assert.equal(antigravityPoolFile(env), join(dir, 'pool.json'));
  // 默认路径按 DSH_HOME 拼。
  assert.equal(
    antigravityPoolFile({ DSH_HOME: '/tmp/dshhome' }),
    join('/tmp/dshhome', 'agy-accounts', 'pool.json'),
  );

  const result = readAntigravityAccount(env, { model: 'gemini-4-neon' });
  assert.equal(result.ok, true);
  // 两个窗口：5h、7d；percent 是"已用"，remainingFraction 0.9892 → 已用 ~1.07%。
  assert.equal(result.usage.windows.length, 2);
  assert.equal(result.usage.windows[0].key, '5h');
  assert.ok(Math.abs(result.usage.windows[0].percent - 1.07329) < 0.01);
  assert.equal(result.usage.windows[0].resetsAt, Date.parse('2026-12-13T19:57:39Z'));
  assert.equal(result.usage.windows[1].key, '7d');
  assert.ok(Math.abs(result.usage.windows[1].percent - 1.017046) < 0.01);
  assert.equal(result.usage.plan, 'pro');
  assert.equal(result.meta.account, '主账号');
  assert.equal(result.meta.family, 'google');
  // 实际展示的配额族（悬浮说明据此标注 Gemini / Claude）。
  assert.equal(result.usage.family, 'google');
});

test('Antigravity：Claude 一系只有比例、没有重置时刻 → 仍用 anthropic 自己的数', () => {
  // 线上 agy-link 写进来的 anthropic 族长这样：remainingFraction / weeklyFraction
  // 都有，但 resetTime / weeklyResetTime 缺席。不能因为没有重置时刻就回落到
  // google 族——那会把 Gemini 的数字当成 Claude 的额度显示。
  const dir = tempDir();
  const pool = agyPool();
  pool.accounts[0].quotas.anthropic = {
    remainingFraction: 1,
    weeklyFraction: 1,
    description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
    updatedAt: 1797574388704,
  };
  writeJson(join(dir, 'pool.json'), pool);
  const result = readAntigravityAccount({ DSH_AGY_POOL_FILE: join(dir, 'pool.json') }, { model: 'claude-sonnet-5-5' });
  assert.equal(result.ok, true);
  assert.equal(result.meta.family, 'anthropic');
  assert.equal(result.meta.shownFamily, 'anthropic');
  assert.equal(result.usage.family, 'anthropic');
  // 剩余 100% → 已用 0%；两条窗口都在，只是没有重置时间。
  assert.deepEqual(result.usage.windows.map((w) => w.key), ['5h', '7d']);
  assert.deepEqual(result.usage.windows.map((w) => w.percent), [0, 0]);
  assert.deepEqual(result.usage.windows.map((w) => w.resetsAt), [null, null]);
  // Gemini 族的读数不受影响，仍是夹具里的 google 数字。
  const gemini = readAntigravityAccount({ DSH_AGY_POOL_FILE: join(dir, 'pool.json') }, { model: 'gemini-4-neon' });
  assert.equal(gemini.usage.family, 'google');
  assert.ok(Math.abs(gemini.usage.windows[0].percent - 1.07329) < 0.01);
  // 模型名认不出（空）时没有 Claude 线索，走 google 主族。
  const unknown = readAntigravityAccount({ DSH_AGY_POOL_FILE: join(dir, 'pool.json') }, {});
  assert.equal(unknown.usage.family, 'google');
});

test('Antigravity：Claude 一系走 anthropic 族，读不到时回落 google', () => {
  assert.equal(antigravityFamilyOf('claude-opus-5-5'), 'anthropic');
  assert.equal(antigravityFamilyOf('claude-sonnet-5-5'), 'anthropic');
  assert.equal(antigravityFamilyOf('gemini-4-neon'), 'google');
  assert.equal(antigravityFamilyOf(''), 'google');

  const dir = tempDir();
  // anthropic 连一个有效的剩余比例都没有（只有组描述）→ 不可用，回落 google 的两个窗口。
  writeJson(join(dir, 'pool.json'), agyPool());
  const env = { DSH_AGY_POOL_FILE: join(dir, 'pool.json') };
  const result = readAntigravityAccount(env, { model: 'claude-opus-5-5' });
  assert.equal(result.ok, true);
  assert.equal(result.meta.family, 'anthropic');
  assert.equal(result.meta.shownFamily, 'google');
  assert.equal(result.usage.family, 'google');
  assert.deepEqual(result.usage.windows.map((w) => w.key), ['5h', '7d']);
  assert.ok(Math.abs(result.usage.windows[0].percent - 1.07329) < 0.01, '回落时应是 google 的数字');

  // anthropic 族有比例时优先用它自己的数（无论有没有重置时刻）。
  const dir2 = tempDir();
  const pool = agyPool();
  pool.accounts[0].quotas.anthropic = {
    remainingFraction: 0.5,
    resetTime: '2026-12-13T20:00:00Z',
    weeklyFraction: 0.25,
    weeklyResetTime: '2026-12-20T00:00:00Z',
  };
  writeJson(join(dir2, 'pool.json'), pool);
  const own = readAntigravityAccount({ DSH_AGY_POOL_FILE: join(dir2, 'pool.json') }, { model: 'claude-opus-5-5' });
  assert.equal(own.usage.family, 'anthropic');
  assert.equal(own.usage.windows[0].percent, 50);
  assert.equal(own.usage.windows[1].percent, 75);
});

test('Antigravity：未登录 / 配额不可用 / 缺文件分别给分类', () => {
  const authDir = tempDir();
  const authPool = agyPool();
  authPool.accounts[0].authRequired = true;
  writeJson(join(authDir, 'pool.json'), authPool);
  assert.deepEqual(
    readAntigravityAccount({ DSH_AGY_POOL_FILE: join(authDir, 'pool.json') }, { model: 'gemini-4-neon' }),
    { ok: false, code: 'agyAuthRequired' },
  );

  const unavailableDir = tempDir();
  const unavailablePool = agyPool();
  unavailablePool.accounts[0].quotas = {};
  unavailablePool.accounts[0].quotaUnavailable = { reason: 'validation_required', since: 1 };
  writeJson(join(unavailableDir, 'pool.json'), unavailablePool);
  assert.deepEqual(
    readAntigravityAccount({ DSH_AGY_POOL_FILE: join(unavailableDir, 'pool.json') }, { model: 'gemini-4-neon' }),
    { ok: false, code: 'agyQuotaUnavailable' },
  );

  const emptyDir = tempDir();
  assert.deepEqual(
    readAntigravityAccount({ DSH_AGY_POOL_FILE: join(emptyDir, 'pool.json') }, {}),
    { ok: false, code: LOCAL_MISSING },
  );

  const brokenDir = tempDir();
  writeJson(join(brokenDir, 'pool.json'), '[1,2');
  assert.deepEqual(
    readAntigravityAccount({ DSH_AGY_POOL_FILE: join(brokenDir, 'pool.json') }, {}),
    { ok: false, code: 'localShape' },
  );
});

test('Antigravity：真实号池（存在时）能解析出版本窗口', (t) => {
  const file = antigravityPoolFile(process.env);
  if (!existsSync(file)) {
    t.diagnostic(`跳过：本机没有 ${file}`);
    return;
  }
  const result = readAntigravityAccount(process.env, { model: 'gemini-4-neon' });
  assert.equal(result.ok, true, `号池应能解析：${JSON.stringify(result)}`);
  assert.ok(result.usage.windows.length >= 1);
  for (const w of result.usage.windows) {
    assert.ok(w.percent >= 0 && w.percent <= 100, `百分比应在 0..100：${JSON.stringify(w)}`);
  }
});
