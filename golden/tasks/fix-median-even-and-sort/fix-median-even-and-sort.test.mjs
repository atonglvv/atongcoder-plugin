import test from 'node:test';
import assert from 'node:assert/strict';

import { median } from '../../src/math.js';

test('median 按数值大小排序而非字符串顺序', () => {
  assert.equal(median([10, 2, 1]), 2);
  assert.equal(median([100, 20, 3, 1, 50]), 20);
});

test('median 偶数个元素时取中间两数的平均值', () => {
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.equal(median([4, 1, 3, 2]), 2.5);
});

test('median 结果与输入顺序无关', () => {
  assert.equal(median([5, 1, 3]), median([1, 3, 5]));
  assert.equal(median([9, 1, 5, 3]), 4);
});

test('median 空数组返回 null', () => {
  assert.equal(median([]), null);
});

test('median 支持负数与重复值', () => {
  assert.equal(median([-5, -1, -3]), -3);
  assert.equal(median([2, 2, 2, 2]), 2);
});

test('median 不修改入参', () => {
  const nums = [3, 1, 2];
  median(nums);
  assert.deepEqual(nums, [3, 1, 2]);
});
