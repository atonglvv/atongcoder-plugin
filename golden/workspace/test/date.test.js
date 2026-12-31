import test from 'node:test';
import assert from 'node:assert/strict';

import { addDays } from '../src/date.js';

test('addDays 在同月内向后加天数', () => {
  assert.equal(addDays('2024-11-15', 3), '2024-11-18');
});

test('addDays 在跨月时正确进位', () => {
  assert.equal(addDays('2024-11-25', 20), '2024-12-15');
});

test('addDays 支持负数天数', () => {
  assert.equal(addDays('2024-12-20', -5), '2024-12-15');
});

test('addDays 在 days 为 0 时保持日期不变', () => {
  assert.equal(addDays('2024-11-11', 0), '2024-11-11');
});
