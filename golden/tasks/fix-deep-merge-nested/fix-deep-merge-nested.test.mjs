import test from 'node:test';
import assert from 'node:assert/strict';

import { deepMerge } from '../../src/objects.js';

test('deepMerge 递归合并嵌套普通对象', () => {
  const result = deepMerge(
    { a: { b: 1, c: 2 }, d: 4 },
    { a: { c: 3, e: 5 } },
  );
  assert.deepEqual(result, { a: { b: 1, c: 3, e: 5 }, d: 4 });
});

test('deepMerge 对数组整体替换而不是拼接', () => {
  const result = deepMerge({ list: [1, 2, 3] }, { list: [4] });
  assert.deepEqual(result, { list: [4] });
});

test('deepMerge 把 null 视为普通值替换', () => {
  const result = deepMerge({ a: { b: 1 }, c: 2 }, { a: null, c: null });
  assert.deepEqual(result, { a: null, c: null });
});

test('deepMerge 不修改 base 与 patch', () => {
  const base = { a: { b: 1 }, list: [1, 2] };
  const patch = { a: { c: 2 }, list: [3] };
  const baseSnapshot = structuredClone(base);
  const patchSnapshot = structuredClone(patch);
  const result = deepMerge(base, patch);
  assert.notEqual(result, base);
  assert.notEqual(result, patch);
  assert.deepEqual(base, baseSnapshot);
  assert.deepEqual(patch, patchSnapshot);
});

test('deepMerge 中 patch 的普通对象覆盖 base 的非对象值', () => {
  const result = deepMerge({ a: 1 }, { a: { b: 2 } });
  assert.deepEqual(result, { a: { b: 2 } });
});

test('deepMerge 保留 base 中未出现在 patch 的嵌套对象键', () => {
  const result = deepMerge(
    { user: { name: 'a', address: { city: 'x', zip: 1 } } },
    { user: { address: { zip: 2 } } },
  );
  assert.deepEqual(result, {
    user: { name: 'a', address: { city: 'x', zip: 2 } },
  });
});
