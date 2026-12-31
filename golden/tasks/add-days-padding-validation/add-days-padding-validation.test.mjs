import test from 'node:test';
import assert from 'node:assert/strict';

import { addDays } from '../../src/date.js';

test('addDays 跨月与跨年正确', () => {
  assert.equal(addDays('2024-01-31', 1), '2024-02-01');
  assert.equal(addDays('2024-12-31', 1), '2025-01-01');
  assert.equal(addDays('2024-01-01', -1), '2023-12-31');
});

test('addDays 正确处理闰年', () => {
  assert.equal(addDays('2024-03-01', -1), '2024-02-29');
  assert.equal(addDays('2023-03-01', -1), '2023-02-28');
  assert.equal(addDays('2024-02-28', 1), '2024-02-29');
  assert.equal(addDays('2024-02-29', 365), '2025-02-28');
});

test('addDays 月和日补零', () => {
  assert.equal(addDays('2024-01-05', 0), '2024-01-05');
  assert.equal(addDays('2024-09-09', 23), '2024-10-02');
  assert.equal(addDays('2024-10-01', -1), '2024-09-30');
});

test('addDays 负数天数跨月跨年', () => {
  assert.equal(addDays('2024-03-01', -31), '2024-01-30');
  assert.equal(addDays('2025-01-01', -1), '2024-12-31');
});

test('addDays 结果始终匹配 YYYY-MM-DD', () => {
  const result = addDays('2024-01-05', 2);
  assert.match(result, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(result, '2024-01-07');
});

test('addDays 日期格式不合法时抛 RangeError', () => {
  for (const bad of [
    '2024-1-5',
    '2024/01/05',
    '20240105',
    'not-a-date',
    '2024-01-05T00:00:00',
  ]) {
    assert.throws(() => addDays(bad, 1), RangeError);
  }
});

test('addDays days 非整数时抛 TypeError', () => {
  for (const bad of [1.5, NaN, Infinity, -0.5, '2', undefined]) {
    assert.throws(() => addDays('2024-01-05', bad), TypeError);
  }
});
