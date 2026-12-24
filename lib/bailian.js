/**
 * dsh-deepseek-usage — 千问 / 百炼 Token Plan 读数（CLI 取数）。
 *
 * Token Plan 的 Credits 额度没有「用 sk-sp- Key 查用量」的公开 HTTP 接口：
 * 官方只给了控制台网页，以及阿里云百炼 CLI 的
 * `bl usage token-plan --output json`。后者要阿里云控制台登录态，而登录凭据
 * 由 CLI 自己保管在 `<HOME>/.bailian/` 下，与本插件的凭据 seam 无关。
 *
 * 所以这里不联网、不读 DSH 凭据，只 spawn CLI 一次，把它返回的 JSON 归一成
 *   usage: { plan: null, windows: [{ key: 'cycle', percent, resetsAt }] }
 * 与本插件其它订阅制读数（Kimi Coding / MiniMax 等）完全同形，卡片因此能直接
 * 复用横向进度条，不需要改前端。
 *
 * CLI 位置、node 解释器与它使用的 HOME 都可以覆盖：
 *   DSH_BAILIAN_SCRIPT  CLI 的 JS 入口；默认 ~/.dsh/bailian/node_modules/bailian-cli/dist/bailian.mjs
 *   DSH_NODE_BIN        node 解释器；缺省按 宿主自身 → /opt/homebrew/bin → /usr/local/bin → /usr/bin 探测
 *   DSH_BAILIAN_HOME    CLI 使用的 HOME；默认 ~/.dsh/bailian-home（OAuth 凭据落在其 .bailian/）
 * 把 bailian-cli 装在任意位置后，用 DSH_BAILIAN_SCRIPT 指向它的 dist/bailian.mjs 即可。
 *
 * 失败分类（宿主逐条转成用户文案）：cliMissing / cliAuth / cliFailed /
 * cliShape / cliEmpty。任何读不到都不显示成 0%。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const CLI_MISSING = 'cliMissing';
export const CLI_AUTH = 'cliAuth';
export const CLI_FAILED = 'cliFailed';
export const CLI_SHAPE = 'cliShape';
export const CLI_EMPTY = 'cliEmpty';

const DSH_HOME = join(homedir(), '.dsh');
/**
 * CLI 的 JS 入口（不是 `.bin/bl` 那个符号链接）。用 node 直接跑入口的原因：
 * `.bin/bl` 的 shebang 是 `#!/usr/bin/env node`，而从 Finder 启动的宿主进程
 * PATH 里往往没有 node（`env -i PATH=/usr/bin:/bin bl ...` 直接报
 * `env: node: No such file or directory`），所以不能依赖 shebang。
 */
const DEFAULT_SCRIPT = join(
  DSH_HOME,
  'bailian',
  'node_modules',
  'bailian-cli',
  'dist',
  'bailian.mjs',
);
const DEFAULT_HOME = join(DSH_HOME, 'bailian-home');
const DEFAULT_TIMEOUT_MS = 15000;

/** node 解释器候选：显式覆盖 → 宿主自身（非 Electron 时）→ 常见安装位置。 */
function resolveNodeBin(env) {
  const candidates = [
    env.DSH_NODE_BIN,
    process.execPath && !/Electron/i.test(process.execPath) ? process.execPath : undefined,
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node',
    '/usr/bin/node',
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate !== '' && existsSync(candidate)) return candidate;
  }
  return 'node';
}

/** 取数命令行：`bl usage token-plan --output json`。 */
const ARGS = ['usage', 'token-plan', '--output', 'json'];

/** 有限数或 NaN（字符串也接受，接口改口径时仍能读）。 */
function toNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

/**
 * 解析时间戳：13 位毫秒 / 10 位秒 / ISO 字符串 → ms 或 null。
 * 拿不准的量级不当时间戳，宁可让界面只显示百分比。
 */
function toEpochMs(value) {
  const n = toNumber(value);
  if (Number.isFinite(n)) {
    if (n > 1e11) return n;
    if (n > 1e8) return n * 1000;
    return null;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const t = Date.parse(value);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

/**
 * 从 CLI 的 stdout 里截出所有顶层 JSON 对象（按花括号配对，跳过字符串里的括号）。
 * CLI 可能在 JSON 前后打提示行，或附带 `{"warning":...}` 等第二个对象；
 * 逐个提取后由调用方挑选真正的用量对象，避免 `indexOf..lastIndexOf` 被拼成非法 JSON。
 */
function extractJsonObjects(raw) {
  const text = String(raw ?? '');
  const objects = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start !== -1) {
        objects.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return objects;
}

/**
 * 把 `bl usage token-plan --output json` 的输出归一成 usage 形态。
 *
 * 实测（bl 2.22.0）：
 *   { "per1MonthPercentage": 0.0000983, "per1MonthResetTime": 1799942400000, "hasQuotaData": true }
 * `per1MonthPercentage` 是 0~1 的比例；为兼容可能的百分比口径，> 1.5 时按
 * 已经是百分数处理。`hasQuotaData: false` 表示确实没有配额数据，与解析失败区分。
 *
 * @param {string} raw CLI stdout
 */
export function parseTokenPlanUsage(raw) {
  const candidates = extractJsonObjects(raw);
  if (candidates.length === 0) return { ok: false, code: CLI_SHAPE };
  let fallback = null;
  let data = null;
  for (const snippet of candidates) {
    let parsed;
    try {
      parsed = JSON.parse(snippet);
    } catch {
      continue;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    if ('per1MonthPercentage' in parsed || 'hasQuotaData' in parsed) {
      data = parsed;
      break;
    }
    if (fallback === null) fallback = parsed;
  }
  data = data ?? fallback;
  if (data === null) return { ok: false, code: CLI_SHAPE };
  if (data.hasQuotaData === false) return { ok: false, code: CLI_EMPTY };
  const rawPercent = toNumber(data.per1MonthPercentage);
  if (!Number.isFinite(rawPercent)) return { ok: false, code: CLI_SHAPE };
  const fraction = rawPercent > 1.5 ? rawPercent / 100 : rawPercent;
  const percent = Math.max(0, Math.min(100, fraction * 100));
  const resetsAt = toEpochMs(data.per1MonthResetTime);
  return {
    ok: true,
    usage: {
      // 个人版 / 团队版由路由 id 区分，接口本身不回报套餐名，这里不编一个。
      plan: null,
      windows: [{ key: 'cycle', percent, resetsAt }],
    },
  };
}

/**
 * spawn 一次 CLI。永远 resolve，不抛：失败用分类码表达。
 * 有超时保护（默认 15s），超时直接 SIGKILL。
 */
function runCli(nodeBin, script, home, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let child;
    try {
      child = spawn(nodeBin, [script, ...ARGS], {
        // 禁止 bailian-cli 在每次查额度时检查更新、跑 `npm install -g` 与 `bl skill update --all`：
        // 否则发现新版本后每次调用会从 ~0.7s 拖到 5~20s，超过 15s 被 SIGKILL 并报 cliFailed。
        env: { ...process.env, HOME: home, NO_UPDATE_NOTIFIER: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      done({ ok: false, code: err && err.code === 'ENOENT' ? CLI_MISSING : CLI_FAILED });
      return;
    }
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // 进程可能已经退出，忽略。
      }
      done({ ok: false, code: CLI_FAILED });
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      done({ ok: false, code: err && err.code === 'ENOENT' ? CLI_MISSING : CLI_FAILED });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      done({ ok: true, code, stdout, stderr });
    });
  });
}

/**
 * 读取千问 / 百炼 Token Plan 的本月配额用量。
 *
 * 注意：stderr / stdout 只在本地判类，不向上抛原文——CLI 的提示里可能带
 * 登录链接或凭据片段，卡片只应显示一句人能看懂的话。
 *
 * @param {NodeJS.ProcessEnv} env 进程环境（支持 DSH_BAILIAN_SCRIPT / DSH_NODE_BIN / DSH_BAILIAN_HOME 覆盖）
 * @param {{ bin?: string, home?: string, timeoutMs?: number }} [options]
 * @returns {Promise<{ ok: true, usage: object } | { ok: false, code: string }>}
 */
export async function readBailianTokenPlan(env = process.env, options = {}) {
  const script = options.script ?? env.DSH_BAILIAN_SCRIPT ?? DEFAULT_SCRIPT;
  const nodeBin = options.nodeBin ?? resolveNodeBin(env);
  const home = options.home ?? env.DSH_BAILIAN_HOME ?? DEFAULT_HOME;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const result = await runCli(nodeBin, script, home, timeoutMs);
  if (!result.ok) return { ok: false, code: result.code };
  if (result.code !== 0) {
    const text = `${result.stderr ?? ''}\n${result.stdout ?? ''}`;
    if (/no console access token|auth login|not authenticated|未登录/i.test(text)) {
      return { ok: false, code: CLI_AUTH };
    }
    return { ok: false, code: CLI_FAILED };
  }
  return parseTokenPlanUsage(result.stdout);
}
