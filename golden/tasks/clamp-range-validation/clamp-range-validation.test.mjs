import test from 'node:test';
import assert from 'node:assert/strict';

import { clampRange } from '../../src/validate.js';

test('clampRange 正常夹取区间', () => {
  assert.equal(clampRange(5, 0, 10), 5);
  assert.equal(clampRange(-5, 0, 10), 0);
  assert.equal(clampRange(15, 0, 10), 10);
});

test('clampRange min 等于 max 时返回该值', () => {
  assert.equal(clampRange(7, 7, 7), 7);
  assert.equal(clampRange(100, 5, 5), 5);
});

test('clampRange min 大于 max 时抛 RangeError', () => {
  assert.throws(() => clampRange(5, 10, 0), RangeError);
  assert.throws(() => clampRange(5, 1, -1), RangeError);
});

test('clampRange value 为 NaN 时抛 TypeError', () => {
  assert.throws(() => clampRange(NaN, 0, 10), TypeError);
});
