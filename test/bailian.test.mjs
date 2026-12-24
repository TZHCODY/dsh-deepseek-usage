/**
 * lib/bailian.js 的离线用例：只测纯解析与失败分类，不联网、不 spawn 真实 CLI。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLI_AUTH,
  CLI_EMPTY,
  CLI_FAILED,
  CLI_MISSING,
  CLI_SHAPE,
  parseTokenPlanUsage,
  readBailianTokenPlan,
} from '../lib/bailian.js';

test('真实 CLI 形状：0~1 比例换算成百分比 + 毫秒重置时间', () => {
  const result = parseTokenPlanUsage(
    '{"per1MonthPercentage":0.00009835466666666667,"per1MonthResetTime":1799942400000,"hasQuotaData":true}',
  );
  assert.equal(result.ok, true);
  assert.equal(result.usage.windows.length, 1);
  const [window] = result.usage.windows;
  assert.equal(window.key, 'cycle');
  assert.ok(Math.abs(window.percent - 0.009835466666666667) < 1e-12);
  assert.equal(window.resetsAt, 1799942400000);
});

test('百分比口径（>100%）与 ISO 重置时间也能读', () => {
  const result = parseTokenPlanUsage(
    '{"per1MonthPercentage":42.5,"per1MonthResetTime":"2027-01-15T00:00:00+08:00"}',
  );
  assert.equal(result.ok, true);
  assert.equal(result.usage.windows[0].percent, 42.5);
  assert.equal(result.usage.windows[0].resetsAt, Date.parse('2027-01-15T00:00:00+08:00'));
});

test('百分比超过 100 时钳到 100，不把界面画爆', () => {
  const result = parseTokenPlanUsage('{"per1MonthPercentage":150,"per1MonthResetTime":1799942400000}');
  assert.equal(result.ok, true);
  assert.equal(result.usage.windows[0].percent, 100);
});

test('CLI 在 JSON 前后打提示行时仍能截出对象', () => {
  const raw = 'Warning: something\n{"per1MonthPercentage":0,"per1MonthResetTime":1799942400000}\n';
  const result = parseTokenPlanUsage(raw);
  assert.equal(result.ok, true);
  assert.equal(result.usage.windows[0].percent, 0);
});

test('没有配额数据与格式不认得分得开', () => {
  assert.deepEqual(parseTokenPlanUsage('{"hasQuotaData":false}'), { ok: false, code: CLI_EMPTY });
  assert.deepEqual(parseTokenPlanUsage('not json'), { ok: false, code: CLI_SHAPE });
  assert.deepEqual(parseTokenPlanUsage('{"per1MonthPercentage":"abc"}'), { ok: false, code: CLI_SHAPE });
  assert.deepEqual(parseTokenPlanUsage('[]'), { ok: false, code: CLI_SHAPE });
});

test('重置时间量级不认识时只丢时间，不丢百分比', () => {
  const result = parseTokenPlanUsage('{"per1MonthPercentage":0.5,"per1MonthResetTime":12345}');
  assert.equal(result.ok, true);
  assert.equal(result.usage.windows[0].percent, 50);
  assert.equal(result.usage.windows[0].resetsAt, null);
});

test('找不到 node 时给 cliMissing，而不是当成"没有额度"', async () => {
  const result = await readBailianTokenPlan(process.env, { nodeBin: '/nonexistent/node' });
  assert.equal(result.ok, false);
  assert.equal(result.code, CLI_MISSING);
});

test('stdout 出现第二个 JSON 对象（如 warning）时仍能提取用量对象', () => {
  const raw = '{"per1MonthPercentage":0.25,"per1MonthResetTime":1799942400000,"hasQuotaData":true}\n'
    + '{"warning":{"code":"AUTO_UPDATE_FAILED","message":"boom"}}\n';
  const result = parseTokenPlanUsage(raw);
  assert.equal(result.ok, true);
  assert.equal(result.usage.windows[0].percent, 25);
  assert.equal(result.usage.windows[0].resetsAt, 1799942400000);
});

test('spawn CLI 时注入 NO_UPDATE_NOTIFIER=1，避免触发自动更新拖慢或超时', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bailian-env-'));
  const script = join(dir, 'fake-bl.mjs');
  writeFileSync(
    script,
    `const pct = process.env.NO_UPDATE_NOTIFIER === '1' ? 0.35 : 0.99;
console.log(JSON.stringify({ per1MonthPercentage: pct, per1MonthResetTime: 1799942400000, hasQuotaData: true }));\n`,
  );
  try {
    const result = await readBailianTokenPlan(
      { ...process.env, NO_UPDATE_NOTIFIER: '0' },
      { script, home: dir },
    );
    assert.equal(result.ok, true);
    assert.equal(result.usage.windows[0].percent, 35);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
