/**
 * dsh-deepseek-usage — 本地账户读数（豆包驿站 / WorkBuddy 桥）。
 *
 * 这两家都不在「用 API Key 查余额」的体系里：豆包驿站（dsh-doubao-dock）把浏览器
 * 登录换来的额度写在自己的 state.json 里，WorkBuddy 桥（workbuddy-to-dsh）把余额
 * 快照与每次请求的积分账本写在自己的数据目录里。两者都不是公开端点，也拿不到
 * API Key —— 因此这里不联网、不读凭据，只**只读**解析那两个插件已经落盘的文件。
 *
 * 设计约束（与本插件其余取数器一致）：
 *   · 解析不出数字就报分类（missing / empty / shape），绝不显示 0 冒充"没钱了"；
 *   · 不写任何文件，不触发对方插件的刷新；文件不存在不视为错误，视为"还没数据"；
 *   · 路径按对方插件的口径解析（DOUBAO_DOCK_HOME / WORKBUDDY_DATA_DIR 等），
 *     用户在同一个宿主进程里设过的环境变量对这里同样生效；
 *   · 账本只读尾部一段（文件可能很大），且只保留最近 7 天的行。
 */

import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

/** 本地文件不存在（对方插件还没写过状态）。 */
export const LOCAL_MISSING = 'localMissing';
/** 文件存在，但里面还没有余额读数（登录了没刷新过额度）。 */
export const LOCAL_EMPTY = 'localEmpty';
/** 文件存在但内容不认得（JSON 坏了 / 版本变了）。 */
export const LOCAL_SHAPE = 'localShape';

/** state.json 的上限：豆包驿站自己的状态上限是 6MB，留一倍余量。 */
const STATE_MAX_BYTES = 8 * 1024 * 1024;
/** 账本 / 快照文件读尾部的上限：超出时只读最后这一段，不整文件读进内存。 */
const LEDGER_MAX_BYTES = 8 * 1024 * 1024;
/** 尾部解析的行数上限（一次心跳大约只会用到最后几十行）。 */
const LEDGER_MAX_ROWS = 20000;

const DAY_MS = 24 * 60 * 60 * 1000;

/** 豆包驿站的状态文件：与其 `configDirectory()` 同口径。 */
export function doubaoStateFile(env = process.env) {
  const home = typeof env.DOUBAO_DOCK_HOME === 'string' ? env.DOUBAO_DOCK_HOME.trim() : '';
  if (home !== '') return join(home, 'state.json');
  const base = env.APPDATA || env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'dsh-doubao-dock', 'state.json');
}

/** WorkBuddy 桥的数据目录：与其 `RUNTIME_DATA_DIR` 同口径。 */
export function workbuddyDir(env = process.env) {
  const raw = typeof env.WORKBUDDY_DATA_DIR === 'string' ? env.WORKBUDDY_DATA_DIR.trim() : '';
  if (raw !== '') return isAbsolute(raw) ? raw : join(process.cwd(), raw);
  return join(homedir(), '.workbuddy-bridge');
}

/** 余额快照账本：与其 `quotaHistoryFile()` 同口径。 */
export function workbuddyQuotaHistoryFile(env = process.env) {
  const raw = typeof env.WORKBUDDY_QUOTA_HISTORY_FILE === 'string' ? env.WORKBUDDY_QUOTA_HISTORY_FILE.trim() : '';
  return raw !== '' ? raw : join(workbuddyDir(env), 'quota-history.jsonl');
}

/** 请求账本：与其 `usageFile()` 同口径。 */
export function workbuddyUsageFile(env = process.env) {
  const raw = typeof env.WORKBUDDY_USAGE_FILE === 'string' ? env.WORKBUDDY_USAGE_FILE.trim() : '';
  return raw !== '' ? raw : join(workbuddyDir(env), 'usage.jsonl');
}

/** 整文件 JSON 解析缓存：`file → { mtimeMs, ctimeMs, size, ino, value }`。 */
const WHOLE_JSON_CACHE = new Map();

/** 只在是普通文件且不超上限时整读并解析 JSON；未变化时直接命中缓存。 */
function readWholeJson(file, maxBytes) {
  let stat;
  try {
    stat = statSync(file);
  } catch {
    WHOLE_JSON_CACHE.delete(file);
    return { missing: true, value: null };
  }
  if (!stat.isFile() || stat.size > maxBytes) {
    WHOLE_JSON_CACHE.delete(file);
    return { missing: true, value: null };
  }
  const cached = WHOLE_JSON_CACHE.get(file);
  if (
    cached !== undefined
    && cached.mtimeMs === stat.mtimeMs
    && cached.ctimeMs === stat.ctimeMs
    && cached.size === stat.size
    && cached.ino === stat.ino
  ) {
    return { missing: false, value: cached.value };
  }
  try {
    const text = readFileSync(file, 'utf8');
    const value = parseJson(text);
    WHOLE_JSON_CACHE.set(file, {
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      size: stat.size,
      ino: stat.ino,
      value,
    });
    return { missing: false, value };
  } catch {
    WHOLE_JSON_CACHE.delete(file);
    return { missing: true, value: null };
  }
}

/** 文件很大时只读尾部 `maxBytes`（按行边界裁掉第一行半截）。 */
function readTail(file, maxBytes) {
  let fd;
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size === 0) return null;
    const length = Math.min(stat.size, maxBytes);
    const offset = stat.size - length;
    const buffer = Buffer.allocUnsafe(length);
    fd = openSync(file, 'r');
    readSync(fd, buffer, 0, length, offset);
    const text = buffer.toString('utf8');
    if (offset === 0) return text;
    // 从文件中间开始读时，第一行多半是被截断的半行，丢掉。
    const firstNewline = text.indexOf('\n');
    return firstNewline === -1 ? '' : text.slice(firstNewline + 1);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* 关闭失败不影响读数 */ }
    }
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** 数字或 null。`Number(null)` 是 0，会把"读不到"变成"余额 0"，这里显式挡掉。 */
function finite(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** ISO 时间串 → 毫秒；认不出返回 null（界面显示占位符，不猜）。 */
function msOf(value) {
  if (typeof value !== 'string' || value === '') return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

function sumOrNull(values) {
  let total = null;
  for (const value of values) {
    if (value === null) continue;
    total = (total ?? 0) + value;
  }
  return total;
}

/**
 * JSONL 解析缓存：`file → { mtimeMs, size, rows }`。
 *
 * 卡片每 30 秒心跳一次，而请求账本只会追加；文件没变时重复解析同一段尾部纯属浪费
 * （WorkBuddy 的账本可能到几 MB）。按 mtime + size 命中，改动了就重新解析。
 */
const JSONL_CACHE = new Map();

/** 解析 JSONL 尾部：坏行跳过，返回最后 `maxRows` 条对象。 */
function readJsonl(file) {
  let stat;
  try {
    stat = statSync(file);
  } catch {
    JSONL_CACHE.delete(file);
    return null;
  }
  if (!stat.isFile()) return null;
  const cached = JSONL_CACHE.get(file);
  if (
    cached !== undefined
    && cached.mtimeMs === stat.mtimeMs
    && cached.ctimeMs === stat.ctimeMs
    && cached.size === stat.size
    && cached.ino === stat.ino
  ) {
    return cached.rows;
  }
  const text = readTail(file, LEDGER_MAX_BYTES);
  if (text === null) return null;
  const rows = [];
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const row = parseJson(line);
    if (row !== null && typeof row === 'object' && !Array.isArray(row)) rows.push(row);
  }
  const trimmed = rows.length > LEDGER_MAX_ROWS ? rows.slice(-LEDGER_MAX_ROWS) : rows;
  JSONL_CACHE.set(file, {
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    size: stat.size,
    ino: stat.ino,
    rows: trimmed,
  });
  return trimmed;
}

/** 豆包驿站的一个额度窗口 → 归一化 `{ name, total, used, remaining, resetsAt }`。 */
function doubaoWindow(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const total = finite(raw.total);
  const used = finite(raw.used);
  let remaining = finite(raw.remaining);
  if (remaining === null && total !== null && used !== null) remaining = total - used;
  if (total === null && used === null && remaining === null) return null;
  return {
    name: typeof raw.name === 'string' ? raw.name : '',
    total,
    used,
    remaining,
    resetsAt: msOf(raw.resetAt),
  };
}

/**
 * 豆包驿站的账户读数。
 *
 * 数据来源：`<DOUBAO_DOCK_HOME|~/.config>/dsh-doubao-dock/state.json` 的
 * `quota[activeAccountId]`（豆包驿站自己在刷新额度时写入）。`available` 是剩余
 * 积分；`windows` 是每个额度包的明细（总数 / 已用 / 剩余 / 重置时间）。
 * 没有按天账本，所以 `usedToday` / `used7d` 为 null —— 不拿窗口里的"已用"冒充今日。
 */
export function readDoubaoAccount(env = process.env) {
  const file = doubaoStateFile(env);
  const loaded = readWholeJson(file, STATE_MAX_BYTES);
  if (loaded.missing) return { ok: false, code: LOCAL_MISSING };
  const state = loaded.value;
  if (state === null || typeof state !== 'object' || Array.isArray(state)) {
    return { ok: false, code: LOCAL_SHAPE };
  }
  const accounts = Array.isArray(state.accounts) ? state.accounts.filter((a) => a !== null && typeof a === 'object') : [];
  const activeId = typeof state.activeAccountId === 'string' ? state.activeAccountId : '';
  const active = accounts.find((a) => typeof a.id === 'string' && a.id === activeId) ?? accounts[0] ?? null;
  const accountId = active !== null && typeof active.id === 'string' && active.id !== '' ? active.id : activeId;
  const quotas = state.quota !== null && typeof state.quota === 'object' && !Array.isArray(state.quota) ? state.quota : {};
  const quota = accountId !== '' ? quotas[accountId] : undefined;
  if (quota === null || quota === undefined || typeof quota !== 'object' || Array.isArray(quota)) {
    return { ok: false, code: LOCAL_EMPTY };
  }

  const windows = (Array.isArray(quota.windows) ? quota.windows : [])
    .map(doubaoWindow)
    .filter((w) => w !== null);
  const available = finite(quota.available);
  const windowTotal = sumOrNull(windows.map((w) => w.total));
  const windowUsed = sumOrNull(windows.map((w) => w.used));
  const remaining = available ?? (windowTotal !== null && windowUsed !== null ? windowTotal - windowUsed : null);
  const total = windowTotal;
  const used = windowUsed ?? (total !== null && remaining !== null ? total - remaining : null);
  const label = active === null
    ? null
    : (typeof active.label === 'string' && active.label !== ''
      ? active.label
      : (active.identity !== null && typeof active.identity === 'object'
        && typeof active.identity.nickname === 'string' && active.identity.nickname !== ''
        ? active.identity.nickname
        : null));

  return {
    ok: true,
    local: {
      source: 'doubao',
      unit: 'credits',
      remaining,
      total,
      used,
      usedToday: null,
      used7d: null,
      plan: typeof quota.planName === 'string' && quota.planName !== '' ? quota.planName : null,
      account: label,
      updatedAt: msOf(quota.updatedAt),
      windows,
    },
  };
}

/** WorkBuddy 的一个额度包 → 归一化窗口（`size` 是包容量，`remain` 是剩余）。 */
function workbuddyWindow(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const total = finite(raw.size);
  const remaining = finite(raw.remain);
  if (total === null && remaining === null) return null;
  return {
    name: typeof raw.name === 'string' ? raw.name : '',
    total,
    used: total !== null && remaining !== null ? total - remaining : null,
    remaining,
    resetsAt: msOf(raw.expiresAt),
  };
}

/** 本地零点（毫秒）。"今日用量"按用户所在时区的自然日算，不按 UTC。 */
function startOfLocalDay(now) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * WorkBuddy 桥的账户读数。
 *
 * 数据来源（都是桥自己写的，本插件只读）：
 *   · `quota-history.jsonl` —— 每次 `/v1/quota` 成功时按小时留的余额快照，
 *     最后一条的 `total` 就是当前剩余积分，`packages` 是额度包明细；
 *   · `usage.jsonl` —— 每次请求一行，`credit` 是这次扣掉的积分（上游没回报时缺省）。
 *     `usedToday` / `used7d` 只统计有这个字段的行；一次都没回报时给 null，不写 0。
 *
 * 两个文件都不存在才算 `localMissing`；只要有一个能读出数字就出卡片。
 */
export function readWorkbuddyAccount(env = process.env, now = Date.now()) {
  const history = readJsonl(workbuddyQuotaHistoryFile(env));
  const usageRows = readJsonl(workbuddyUsageFile(env));
  if (history === null && usageRows === null) return { ok: false, code: LOCAL_MISSING };
  if (history !== null && history.length === 0 && usageRows !== null && usageRows.length === 0) {
    return { ok: false, code: LOCAL_EMPTY };
  }

  // 最后一条带数字的余额快照：桥可能中途写了半截行，从后往前找第一条能用的。
  let snapshot = null;
  if (history !== null) {
    for (let i = history.length - 1; i >= 0; i -= 1) {
      const row = history[i];
      const total = finite(row.total);
      if (total === null || total < 0) continue; // -1 = 不限量账号，没有可比较的余额
      snapshot = row;
      break;
    }
  }

  const remaining = snapshot === null ? null : finite(snapshot.total);
  const windows = snapshot !== null && Array.isArray(snapshot.packages)
    ? snapshot.packages.map(workbuddyWindow).filter((w) => w !== null)
    : [];
  const total = sumOrNull(windows.map((w) => w.total));
  const used = total !== null && remaining !== null ? total - remaining : null;

  let usedToday = null;
  let used7d = null;
  let creditsReported = false;
  let callsToday = 0;
  if (usageRows !== null) {
    const dayStart = startOfLocalDay(now);
    const weekStart = now - 7 * DAY_MS;
    for (const row of usageRows) {
      const t = finite(row.t);
      if (t === null || t < weekStart || t > now + DAY_MS) continue;
      const credit = finite(row.credit);
      if (credit !== null) {
        creditsReported = true;
        used7d = (used7d ?? 0) + credit;
        if (t >= dayStart) usedToday = (usedToday ?? 0) + credit;
      }
      if (t >= dayStart && row.ok !== false) callsToday += 1;
    }
  }
  if (!creditsReported) {
    usedToday = null;
    used7d = null;
  }

  if (remaining === null && used7d === null) return { ok: false, code: LOCAL_EMPTY };

  return {
    ok: true,
    local: {
      source: 'workbuddy',
      unit: 'credits',
      remaining,
      total,
      used,
      usedToday,
      used7d,
      callsToday: callsToday > 0 ? callsToday : null,
      plan: null,
      account: snapshot !== null && typeof snapshot.account === 'string' && snapshot.account !== '' ? snapshot.account : null,
      updatedAt: snapshot === null ? null : finite(snapshot.t),
      windows,
    },
  };
}

/** Antigravity 账号需要重新登录（OAuth 失效 / 需要人工验证）。 */
export const LOCAL_AGY_AUTH = 'agyAuthRequired';
/** Antigravity 配额接口暂时不返回数据（账号被上游标成不可用）。 */
export const LOCAL_AGY_UNAVAILABLE = 'agyQuotaUnavailable';

/**
 * Antigravity（dsh-agy-link）的号池文件：闸门插件把每个账号的 5h / 7d 配额
 * 写在这里（`quotas.<family>.remainingFraction` 是**剩余比例**，不是已用）。
 * 路径与它自己的口径一致：`~/.dsh/agy-accounts/pool.json`。
 */
export function antigravityPoolFile(env = process.env) {
  const explicit = typeof env.DSH_AGY_POOL_FILE === 'string' ? env.DSH_AGY_POOL_FILE.trim() : '';
  if (explicit !== '') return explicit;
  const home = typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim() !== ''
    ? env.DSH_HOME.trim()
    : join(homedir(), '.dsh');
  return join(home, 'agy-accounts', 'pool.json');
}

/**
 * 模型 id → 配额族。agy-link 把 Gemini 一系（google）与 Claude 一系（anthropic）
 * 分开计额；拿不到模型时按 google 算——它是主族，所有账号都有这一档。
 */
export function antigravityFamilyOf(model) {
  const id = typeof model === 'string' ? model.trim().toLowerCase() : '';
  if (id === '') return 'google';
  return /(^|[-_/])(claude|sonnet|opus|haiku)/.test(id) ? 'anthropic' : 'google';
}

/** 剩余比例（0..1）→ 已用百分比（0..100）。0/1 之外的脏值按边界夹紧。 */
function usedPercentOf(fraction) {
  if (typeof fraction !== 'number' || !Number.isFinite(fraction)) return null;
  const left = Math.max(0, Math.min(1, fraction));
  return (1 - left) * 100;
}

/**
 * 一个配额族是否"有可展示的读数"：只要有一个有效的剩余比例就算。
 * 重置时刻是可选信息：agy-link 写进来的 Claude（anthropic）族常常只有
 * remainingFraction / weeklyFraction、没有 resetTime / weeklyResetTime；
 * 这种读数照常展示百分比，只是不显示重置倒计时——不能因为缺重置时刻就把它
 * 当成"读不到"而回落到 google 族（那会把 Gemini 的数字当成 Claude 的显示）。
 */
function antigravityQuotaUsable(quota) {
  if (quota === null || quota === undefined || typeof quota !== 'object' || Array.isArray(quota)) return false;
  return usedPercentOf(quota.remainingFraction) !== null || usedPercentOf(quota.weeklyFraction) !== null;
}

/**
 * Antigravity 的用量读数。
 *
 * 数据来源：`~/.dsh/agy-accounts/pool.json`（dsh-agy-link 自己按小时轮询官方配额
 * 后落盘）。它给的是**剩余比例**，本插件的 usage 形态要的是"已用百分比"，这里
 * 换算成 `{ key: '5h'|'7d', percent, resetsAt }`，直接复用订阅卡片的 D 形仪表盘。
 *
 * 账号选择与 agy-link 的当前路由一致：`activeAccountIds[family]` → 最近活跃账号 →
 * 第一个启用账号。配额族按当前模型 id 判断（Claude 一系走 anthropic，其余走
 * google）；只有当前族连一个有效的剩余比例都没有时才回落 google 族。
 * 实际展示的是哪个族写进 `usage.family`（供悬浮说明标注这是 Claude 还是
 * Gemini 的额度）。
 */
export function readAntigravityAccount(env = process.env, options = {}) {
  const file = antigravityPoolFile(env);
  const loaded = readWholeJson(file, STATE_MAX_BYTES);
  if (loaded.missing) return { ok: false, code: LOCAL_MISSING };
  const pool = loaded.value;
  if (pool === null || typeof pool !== 'object' || Array.isArray(pool)) {
    return { ok: false, code: LOCAL_SHAPE };
  }
  const accounts = Array.isArray(pool.accounts)
    ? pool.accounts.filter((a) => a !== null && typeof a === 'object' && !Array.isArray(a))
    : [];
  if (accounts.length === 0) return { ok: false, code: LOCAL_EMPTY };

  const family = antigravityFamilyOf(options.model);
  const activeIds = pool.activeAccountIds !== null && typeof pool.activeAccountIds === 'object'
    ? pool.activeAccountIds
    : {};
  const preferred = typeof activeIds[family] === 'string' && activeIds[family] !== ''
    ? activeIds[family]
    : (typeof pool.lastActiveAccountId === 'string' ? pool.lastActiveAccountId : '');
  const account = accounts.find((a) => typeof a.id === 'string' && a.id === preferred)
    ?? accounts.find((a) => a.enabled === true)
    ?? accounts[0];

  if (account.authRequired === true) return { ok: false, code: LOCAL_AGY_AUTH };

  const quotas = account.quotas !== null && typeof account.quotas === 'object' && !Array.isArray(account.quotas)
    ? account.quotas
    : {};
  // 先看当前族的配额；当前族连一个有效的剩余比例都没有时，才回落 google
  // （主族，所有账号都有）。重置时刻缺不影响可用性（Claude 一族常常没有）。
  let quota = null;
  let shownFamily = family;
  if (antigravityQuotaUsable(quotas[family])) {
    quota = quotas[family];
  } else if (family !== 'google' && antigravityQuotaUsable(quotas.google)) {
    quota = quotas.google;
    shownFamily = 'google';
  }
  if (quota === null) {
    return { ok: false, code: account.quotaUnavailable ? LOCAL_AGY_UNAVAILABLE : LOCAL_EMPTY };
  }

  const windows = [];
  const five = usedPercentOf(quota.remainingFraction);
  if (five !== null) windows.push({ key: '5h', percent: five, resetsAt: msOf(quota.resetTime) });
  const week = usedPercentOf(quota.weeklyFraction);
  if (week !== null) windows.push({ key: '7d', percent: week, resetsAt: msOf(quota.weeklyResetTime) });
  if (windows.length === 0) return { ok: false, code: LOCAL_EMPTY };

  const alias = typeof account.alias === 'string' && account.alias !== '' ? account.alias : null;
  const planTier = typeof account.planTier === 'string' && account.planTier !== '' ? account.planTier : null;
  return {
    ok: true,
    usage: {
      // 订阅卡片的 plan 字段不直接上屏，保留给诊断与后续展示。
      plan: planTier,
      // 实际展示的配额族（anthropic = Claude / google = Gemini）：回落 google 后
      // 这里也是 google，悬浮说明据此标注数字属于哪个族。
      family: shownFamily,
      windows,
    },
    meta: {
      source: 'antigravity',
      family,
      shownFamily,
      account: alias,
      plan: planTier,
      updatedAt: finite(quota.updatedAt),
    },
  };
}

/** capability id → 本地读数函数。没有登记的能力返回 null。 */
const LOCAL_READERS = new Map([
  ['doubao', (env) => readDoubaoAccount(env)],
  ['workbuddy', (env) => readWorkbuddyAccount(env)],
  ['workbuddy-native', (env) => readWorkbuddyAccount(env)],
  ['antigravity', (env, options) => readAntigravityAccount(env, options)],
]);

/**
 * 取某个本地能力 id 的读数函数（`null` = 该 id 不是本地能力）。
 * 调用方据此决定走"读本地文件"还是"用 API Key 查上游"。
 */
export function localReaderFor(capabilityId) {
  if (typeof capabilityId !== 'string') return null;
  const reader = LOCAL_READERS.get(capabilityId.trim().toLowerCase());
  return reader === undefined ? null : reader;
}

/** 是否是本地能力 id（能力表/诊断用）。 */
export function isLocalCapability(capabilityId) {
  return localReaderFor(capabilityId) !== null;
}
