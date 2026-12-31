import test from 'node:test';
import assert from 'node:assert/strict';

import { paginate } from '../src/arrays.js';

test('paginate 计算总页数', () => {
  assert.equal(paginate([1, 2, 3, 4, 5], 2, 2).totalPages, 3);
  assert.equal(paginate([1, 2, 3], 1, 10).totalPages, 1);
});

test('paginate 回传请求页码与 hasNext', () => {
  const middle = paginate([1, 2, 3, 4, 5], 2, 2);
  assert.equal(middle.page, 2);
  assert.equal(middle.hasNext, true);

  const last = paginate([1, 2, 3, 4, 5], 3, 2);
  assert.equal(last.page, 3);
  assert.equal(last.hasNext, false);
});

test('paginate 单页能容纳全部元素时返回完整切片', () => {
  const result = paginate([1, 2, 3], 1, 10);
  assert.deepEqual(result.items, [1, 2, 3]);
  assert.equal(result.page, 1);
  assert.equal(result.hasNext, false);
});

test('paginate 空数组返回单页且没有下一页', () => {
  const result = paginate([], 1, 10);
  assert.deepEqual(result.items, []);
  assert.equal(result.totalPages, 1);
  assert.equal(result.hasNext, false);
});
