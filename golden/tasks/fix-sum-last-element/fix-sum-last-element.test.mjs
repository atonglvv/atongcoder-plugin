import test from 'node:test';
import assert from 'node:assert/strict';

import { sum } from '../../src/math.js';

test('sum 计算包含最后一个元素的总和', () => {
  assert.equal(sum([1, 2, 3]), 6);
  assert.equal(sum([10, 20, 30, 40]), 100);
});

test('sum 空数组返回 0', () => {
  assert.equal(sum([]), 0);
});

test('sum 单元素数组返回该元素', () => {
  assert.equal(sum([7]), 7);
  assert.equal(sum([-3]), -3);
});

test('sum 支持负数与小数', () => {
  assert.equal(sum([-1, 1, 2.5, 0.5]), 3);
});

test('sum 不修改入参', () => {
  const nums = [1, 2, 3];
  sum(nums);
  assert.deepEqual(nums, [1, 2, 3]);
});
