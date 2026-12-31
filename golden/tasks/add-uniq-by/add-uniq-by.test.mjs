import test from 'node:test';
import assert from 'node:assert/strict';

import { uniqBy } from '../../src/arrays.js';

test('uniqBy 按 keyFn 去重并保留首次出现', () => {
  const result = uniqBy(
    [
      { id: 1, name: 'a' },
      { id: 2, name: 'b' },
      { id: 1, name: 'c' },
    ],
    (item) => item.id,
  );
  assert.deepEqual(result, [
    { id: 1, name: 'a' },
    { id: 2, name: 'b' },
  ]);
});

test('uniqBy 保持原顺序', () => {
  assert.deepEqual(uniqBy(['b', 'a', 'b', 'c', 'a'], (x) => x), ['b', 'a', 'c']);
});

test('uniqBy 的键会字符串化后比较', () => {
  assert.deepEqual(uniqBy([1, '1', 2, '2', 3], (x) => x), [1, 2, 3]);
});

test('uniqBy 的 keyFn 接收元素与下标', () => {
  const result = uniqBy(['a', 'b', 'c', 'd'], (value, index) =>
    index < 2 ? 'first' : 'second',
  );
  assert.deepEqual(result, ['a', 'c']);
});

test('uniqBy 空数组返回空数组', () => {
  assert.deepEqual(uniqBy([], (x) => x), []);
});

test('uniqBy 不修改原数组', () => {
  const input = [3, 1, 3, 2];
  const copy = [...input];
  const result = uniqBy(input, (x) => x);
  assert.deepEqual(input, copy);
  assert.deepEqual(result, [3, 1, 2]);
});
