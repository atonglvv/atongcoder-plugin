import test from 'node:test';
import assert from 'node:assert/strict';

import { pick } from '../../src/objects.js';

test('pick 只挑选存在的键，缺失键不出现在结果中', () => {
  const result = pick({ a: 1, b: 2 }, ['a', 'c']);
  assert.deepEqual(result, { a: 1 });
  assert.equal('c' in result, false);
});

test('pick 在 obj 为 null/undefined 时返回空对象', () => {
  assert.deepEqual(pick(null, ['a']), {});
  assert.deepEqual(pick(undefined, ['a', 'b']), {});
});

test('pick 不修改入参且返回普通对象', () => {
  const obj = { a: 1, b: 2 };
  const result = pick(obj, ['a']);
  assert.notEqual(result, obj);
  assert.equal(Object.getPrototypeOf(result), Object.prototype);
  assert.deepEqual(obj, { a: 1, b: 2 });
});

test('pick 只读取自身属性，不读取原型链上的键', () => {
  const proto = { inherited: 'x' };
  const obj = Object.create(proto);
  obj.own = 'y';
  const result = pick(obj, ['own', 'inherited']);
  assert.deepEqual(result, { own: 'y' });
  assert.equal('inherited' in result, false);
});

test('pick 保留值为 undefined 的自身键', () => {
  const result = pick({ a: undefined }, ['a', 'b']);
  assert.deepEqual(result, { a: undefined });
  assert.equal('b' in result, false);
});
