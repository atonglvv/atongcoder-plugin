import test from 'node:test';
import assert from 'node:assert/strict';

import { groupBy } from '../../src/arrays.js';

test('groupBy 按 keyFn 返回值分组并保持原顺序', () => {
  const result = groupBy([1, 2, 3, 4, 5], (n) => n % 2);
  assert.deepEqual(result, { 1: [1, 3, 5], 0: [2, 4] });
});

test('groupBy 的键是字符串化的 keyFn 结果', () => {
  const result = groupBy(
    [
      { k: 1, v: 'a' },
      { k: 2, v: 'b' },
      { k: 1, v: 'c' },
    ],
    (item) => item.k,
  );
  assert.deepEqual(result, {
    1: [
      { k: 1, v: 'a' },
      { k: 1, v: 'c' },
    ],
    2: [{ k: 2, v: 'b' }],
  });
  assert.deepEqual(groupBy(['x', 'y'], () => null), { null: ['x', 'y'] });
});

test('groupBy 返回普通对象而不是 Map', () => {
  const result = groupBy(['aa', 'ab', 'b'], (s) => s[0]);
  assert.equal(result instanceof Map, false);
  assert.equal(Array.isArray(result), false);
  assert.equal(Object.getPrototypeOf(result), Object.prototype);
});

test('groupBy 空数组返回空对象', () => {
  assert.deepEqual(groupBy([], (x) => x), {});
});

test('groupBy 的 keyFn 接收元素与下标', () => {
  const result = groupBy(['a', 'b', 'c', 'd'], (item, index) =>
    index % 2 === 0 ? 'even' : 'odd',
  );
  assert.deepEqual(result, { even: ['a', 'c'], odd: ['b', 'd'] });
});
