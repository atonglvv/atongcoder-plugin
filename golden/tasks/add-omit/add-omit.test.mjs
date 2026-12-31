import test from 'node:test';
import assert from 'node:assert/strict';

import { omit } from '../../src/objects.js';

test('omit 返回排除指定键后的新对象', () => {
  assert.deepEqual(omit({ a: 1, b: 2, c: 3 }, ['b']), { a: 1, c: 3 });
});

test('omit 排除多个键', () => {
  assert.deepEqual(omit({ a: 1, b: 2, c: 3, d: 4 }, ['a', 'c']), { b: 2, d: 4 });
});

test('omit 在 obj 为 null/undefined 时返回空对象', () => {
  assert.deepEqual(omit(null, ['a']), {});
  assert.deepEqual(omit(undefined, []), {});
});

test('omit 不修改入参且返回普通对象', () => {
  const obj = { a: 1, b: 2 };
  const result = omit(obj, ['a']);
  assert.notEqual(result, obj);
  assert.equal(Object.getPrototypeOf(result), Object.prototype);
  assert.deepEqual(obj, { a: 1, b: 2 });
});

test('omit 忽略不存在的键', () => {
  assert.deepEqual(omit({ a: 1 }, ['missing']), { a: 1 });
  assert.deepEqual(omit({ a: 1 }, []), { a: 1 });
});
