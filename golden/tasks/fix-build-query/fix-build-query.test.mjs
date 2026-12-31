import test from 'node:test';
import assert from 'node:assert/strict';

import { buildQuery } from '../../src/url.js';

test('buildQuery 返回不带前导问号的查询串并编码键值', () => {
  assert.equal(buildQuery({ a: 1, b: 'hello world' }), 'a=1&b=hello%20world');
  assert.equal(buildQuery({ 'a b': 'c&d' }), 'a%20b=c%26d');
});

test('buildQuery 保留 0、false 与空字符串', () => {
  assert.equal(buildQuery({ a: 0, b: false, c: '' }), 'a=0&b=false&c=');
});

test('buildQuery 跳过 undefined 与 null 的键', () => {
  assert.equal(
    buildQuery({ a: 1, b: undefined, c: null, d: 'x' }),
    'a=1&d=x',
  );
});

test('buildQuery 空对象或空入参返回空字符串', () => {
  assert.equal(buildQuery({}), '');
  assert.equal(buildQuery(null), '');
  assert.equal(buildQuery(undefined), '');
});

test('buildQuery 保持键的插入顺序', () => {
  assert.equal(buildQuery({ z: 1, a: 2, m: 3 }), 'z=1&a=2&m=3');
});

test('buildQuery 对值做字符串化后再编码', () => {
  assert.equal(buildQuery({ n: 0.5, t: true }), 'n=0.5&t=true');
});
