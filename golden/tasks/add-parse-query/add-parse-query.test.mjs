import test from 'node:test';
import assert from 'node:assert/strict';

import { parseQuery } from '../../src/url.js';

test('parseQuery 解析键值并处理 + 与百分号编码', () => {
  assert.deepEqual(parseQuery('a=1&b=hello+world&c=%E4%B8%AD'), {
    a: '1',
    b: 'hello world',
    c: '中',
  });
});

test('parseQuery 支持前导问号', () => {
  assert.deepEqual(parseQuery('?a=1&b=2'), { a: '1', b: '2' });
});

test('parseQuery 同名键后者覆盖前者', () => {
  assert.deepEqual(parseQuery('x=1&x=2&x=3'), { x: '3' });
});

test('parseQuery 空值得到空字符串，无等号片段值为空字符串', () => {
  assert.deepEqual(parseQuery('a=&b=2'), { a: '', b: '2' });
  assert.deepEqual(parseQuery('flag'), { flag: '' });
});

test('parseQuery 空输入返回空对象', () => {
  assert.deepEqual(parseQuery(''), {});
  assert.deepEqual(parseQuery('?'), {});
});

test('parseQuery 非法百分号编码按字面量保留而不抛错', () => {
  assert.deepEqual(parseQuery('bad=%E4%ZZ&ok=1'), { bad: '%E4%ZZ', ok: '1' });
});

test('parseQuery 返回普通对象', () => {
  const result = parseQuery('a=1');
  assert.equal(Object.getPrototypeOf(result), Object.prototype);
});
