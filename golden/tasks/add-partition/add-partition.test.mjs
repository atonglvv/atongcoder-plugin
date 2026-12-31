import test from 'node:test';
import assert from 'node:assert/strict';

import { partition } from '../../src/collections.js';

test('partition 返回通过和不通过两组且保持原顺序', () => {
  assert.deepEqual(partition([1, 2, 3, 4], (n) => n % 2 === 0), [[2, 4], [1, 3]]);
  assert.deepEqual(partition(['a', 'bb', 'c'], (s) => s.length > 1), [['bb'], ['a', 'c']]);
});

test('partition 的 predicate 接收 (item, index)', () => {
  const calls = [];
  const result = partition(['a', 'b', 'c', 'd'], (item, index) => {
    calls.push([item, index]);
    return index % 2 === 0;
  });
  assert.deepEqual(calls, [['a', 0], ['b', 1], ['c', 2], ['d', 3]]);
  assert.deepEqual(result, [['a', 'c'], ['b', 'd']]);
});

test('partition 空数组返回两个空数组', () => {
  assert.deepEqual(partition([], () => true), [[], []]);
});

test('partition 按 predicate 的真假值分组', () => {
  assert.deepEqual(partition([0, 1, '', 'x', null], (v) => v), [[1, 'x'], [0, '', null]]);
});

test('partition 不修改入参', () => {
  const list = [1, 2, 3];
  const result = partition(list, (n) => n > 1);
  assert.deepEqual(list, [1, 2, 3]);
  assert.notEqual(result[0], list);
});
