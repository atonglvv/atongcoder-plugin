import test from 'node:test';
import assert from 'node:assert/strict';

import { zip } from '../../src/collections.js';

test('zip 按索引配对多个数组', () => {
  assert.deepEqual(zip([1, 2, 3], ['a', 'b', 'c']), [
    [1, 'a'],
    [2, 'b'],
    [3, 'c'],
  ]);
});

test('zip 按最短数组长度对齐', () => {
  assert.deepEqual(zip([1, 2, 3], ['a', 'b']), [[1, 'a'], [2, 'b']]);
  assert.deepEqual(zip(['a'], [1, 2, 3], [true]), [['a', 1, true]]);
});

test('zip 无参数返回空数组', () => {
  assert.deepEqual(zip(), []);
});

test('zip 含空数组则返回空数组', () => {
  assert.deepEqual(zip([1, 2], []), []);
  assert.deepEqual(zip([], [1, 2]), []);
});

test('zip 单个数组返回每项单独成组', () => {
  assert.deepEqual(zip([1, 2]), [[1], [2]]);
});

test('zip 不修改入参', () => {
  const a = [1, 2];
  const b = ['x', 'y'];
  zip(a, b);
  assert.deepEqual(a, [1, 2]);
  assert.deepEqual(b, ['x', 'y']);
});
