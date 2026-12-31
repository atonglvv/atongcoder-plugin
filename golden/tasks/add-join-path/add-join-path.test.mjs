import test from 'node:test';
import assert from 'node:assert/strict';

import { joinPath } from '../../src/url.js';

test('joinPath 用单个斜杠拼接片段', () => {
  assert.equal(joinPath(['a', 'b', 'c']), 'a/b/c');
});

test('joinPath 规范片段首尾多余斜杠', () => {
  assert.equal(joinPath(['/a/', '/b/', 'c/']), 'a/b/c');
  assert.equal(joinPath(['a//', '//b']), 'a/b');
});

test('joinPath 忽略空字符串片段', () => {
  assert.equal(joinPath(['a', '', 'b']), 'a/b');
  assert.equal(joinPath(['', '/a/', '']), 'a');
});

test('joinPath 保留协议前缀中的 //', () => {
  assert.equal(
    joinPath(['https://example.com', 'a', 'b']),
    'https://example.com/a/b',
  );
  assert.equal(
    joinPath(['https://example.com/', '/a/']),
    'https://example.com/a',
  );
});

test('joinPath 空数组或全空片段返回空字符串', () => {
  assert.equal(joinPath([]), '');
  assert.equal(joinPath(['', '', '/']), '');
});

test('joinPath 单个片段也规范首尾斜杠', () => {
  assert.equal(joinPath(['/only/']), 'only');
  assert.equal(joinPath(['plain']), 'plain');
});
