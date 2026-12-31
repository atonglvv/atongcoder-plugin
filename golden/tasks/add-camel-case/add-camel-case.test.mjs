import test from 'node:test';
import assert from 'node:assert/strict';

import { camelCase } from '../../src/text.js';

test('camelCase 处理空格分隔的词', () => {
  assert.equal(camelCase('Hello World'), 'helloWorld');
  assert.equal(camelCase('User Name Here'), 'userNameHere');
});

test('camelCase 处理下划线与连字符', () => {
  assert.equal(camelCase('user_first-name'), 'userFirstName');
  assert.equal(camelCase('user_first-name'), 'userFirstName');
});

test('camelCase 连续分隔符不产生空词', () => {
  assert.equal(camelCase('a__b--c  d'), 'aBCD');
  assert.equal(camelCase('  hello   world  '), 'helloWorld');
});

test('camelCase 空字符串或只有分隔符时返回空字符串', () => {
  assert.equal(camelCase(''), '');
  assert.equal(camelCase('_- '), '');
});

test('camelCase 非分隔符标点保留并随所在词小写', () => {
  assert.equal(camelCase('hello, world'), 'hello,World');
  assert.equal(camelCase('FOO! bar'), 'foo!Bar');
});

test('camelCase 单词内大写字母全部转小写后仅后续词首字母大写', () => {
  assert.equal(camelCase('HTTP_response'), 'httpResponse');
  assert.equal(camelCase('AlreadyCamel'), 'alreadycamel');
});
