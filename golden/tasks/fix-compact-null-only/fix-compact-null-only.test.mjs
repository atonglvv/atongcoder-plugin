import test from 'node:test';
import assert from 'node:assert/strict';

import { compact } from '../../src/collections.js';

test('compact 只移除 null 与 undefined', () => {
  assert.deepEqual(compact([0, 1, false, null, '', undefined, NaN]), [0, 1, false, '', NaN]);
});

test('compact 保留 falsy 值', () => {
  assert.deepEqual(compact([0, false, '']), [0, false, '']);
});

test('compact 移除所有 null/undefined 后返回空数组', () => {
  assert.deepEqual(compact([null, undefined, null]), []);
});

test('compact 保持其余元素顺序', () => {
  assert.deepEqual(compact(['b', null, 'a', undefined, 'c']), ['b', 'a', 'c']);
});

test('compact 不修改入参', () => {
  const list = [1, null, 2];
  const result = compact(list);
  assert.deepEqual(list, [1, null, 2]);
  assert.notEqual(result, list);
});
