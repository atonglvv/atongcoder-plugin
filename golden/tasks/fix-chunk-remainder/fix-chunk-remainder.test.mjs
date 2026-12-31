import test from 'node:test';
import assert from 'node:assert/strict';

import { chunk } from '../../src/collections.js';

test('chunk 保留最后不足 size 的余数', () => {
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(chunk([1, 2, 3, 4, 5, 6, 7], 3), [[1, 2, 3], [4, 5, 6], [7]]);
});

test('chunk 整除时返回完整块', () => {
  assert.deepEqual(chunk([1, 2, 3, 4], 2), [[1, 2], [3, 4]]);
});

test('chunk 空数组返回空数组', () => {
  assert.deepEqual(chunk([], 3), []);
});

test('chunk size 非正整数抛 RangeError', () => {
  for (const size of [0, -1, 1.5, NaN]) {
    assert.throws(() => chunk([1, 2, 3], size), RangeError);
  }
});

test('chunk 不修改入参', () => {
  const list = [1, 2, 3, 4, 5];
  const result = chunk(list, 2);
  assert.deepEqual(list, [1, 2, 3, 4, 5]);
  assert.notEqual(result[0], list);
});

test('chunk size 为 1 时每项单独成块', () => {
  assert.deepEqual(chunk([1, 2], 1), [[1], [2]]);
});
