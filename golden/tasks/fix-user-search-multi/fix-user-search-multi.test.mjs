import test from 'node:test';
import assert from 'node:assert/strict';

import { buildQuery } from '../../src/url.js';
import { formatUserLabel } from '../../src/text.js';
import { buildUserSearch } from '../../src/userQuery.js';

test('buildUserSearch 拼接 q、role、active 并带前导问号', () => {
  assert.equal(
    buildUserSearch({ name: 'Jane Doe', role: 'admin', active: false }),
    '?q=janeDoe&role=admin&active=false',
  );
});

test('buildUserSearch 用 camelCase 生成 q', () => {
  assert.equal(
    buildUserSearch({ name: 'john_doe', role: 'user' }),
    '?q=johnDoe&role=user',
  );
});

test('buildUserSearch 名称缺失或为空时不传 q', () => {
  assert.equal(buildUserSearch({ role: 'admin' }), '?role=admin');
  assert.equal(buildUserSearch({ name: '', active: true }), '?active=true');
});

test('buildUserSearch 对值进行编码且保留 false 值', () => {
  assert.equal(
    buildUserSearch({ name: 'A B', role: 'super admin', active: false }),
    '?q=aB&role=super%20admin&active=false',
  );
});

test('buildUserSearch 对 null/undefined 用户返回空字符串', () => {
  assert.equal(buildUserSearch(null), '');
  assert.equal(buildUserSearch(undefined), '');
  assert.equal(buildUserSearch({}), '');
});

test('formatUserLabel 返回 camelCase 名称，缺失时返回空字符串', () => {
  assert.equal(formatUserLabel({ name: 'Jane Doe' }), 'janeDoe');
  assert.equal(formatUserLabel({ name: 'user_first-name' }), 'userFirstName');
  assert.equal(formatUserLabel({ name: '' }), '');
  assert.equal(formatUserLabel({}), '');
  assert.equal(formatUserLabel(null), '');
});

test('buildQuery 不带前导问号、编码键值并保留 falsy 值', () => {
  assert.equal(buildQuery({ a: 1, b: 'hello world' }), 'a=1&b=hello%20world');
  assert.equal(buildQuery({ a: 0, b: false, c: '' }), 'a=0&b=false&c=');
  assert.equal(buildQuery({ a: 1, b: undefined, c: null }), 'a=1');
  assert.equal(buildQuery({}), '');
});
