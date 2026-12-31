import test from 'node:test';
import assert from 'node:assert/strict';

import { paginate } from '../../src/arrays.js';

test('paginate 中间页返回完整 perPage 条切片', () => {
  const result = paginate([1, 2, 3, 4, 5], 2, 2);
  assert.deepEqual(result.items, [3, 4]);
  assert.equal(result.page, 2);
  assert.equal(result.totalPages, 3);
  assert.equal(result.hasNext, true);
});

test('paginate 最后一页可能不足 perPage', () => {
  const result = paginate([1, 2, 3, 4, 5], 3, 2);
  assert.deepEqual(result.items, [5]);
  assert.equal(result.page, 3);
  assert.equal(result.totalPages, 3);
  assert.equal(result.hasNext, false);
});

test('paginate 正好整除时最后一页完整', () => {
  const result = paginate([1, 2, 3, 4], 2, 2);
  assert.deepEqual(result.items, [3, 4]);
  assert.equal(result.page, 2);
  assert.equal(result.totalPages, 2);
  assert.equal(result.hasNext, false);
});

test('paginate 页码过小时夹取到第一页', () => {
  for (const page of [0, -1, -100]) {
    const result = paginate([1, 2, 3, 4, 5], page, 2);
    assert.deepEqual(result.items, [1, 2]);
    assert.equal(result.page, 1);
    assert.equal(result.hasNext, true);
  }
});

test('paginate 页码过大时夹取到最后一页', () => {
  const result = paginate([1, 2, 3, 4, 5], 99, 2);
  assert.deepEqual(result.items, [5]);
  assert.equal(result.page, 3);
  assert.equal(result.totalPages, 3);
  assert.equal(result.hasNext, false);
});

test('paginate 空数组夹取到第一页', () => {
  const result = paginate([], 5, 10);
  assert.deepEqual(result.items, []);
  assert.equal(result.page, 1);
  assert.equal(result.totalPages, 1);
  assert.equal(result.hasNext, false);
});
