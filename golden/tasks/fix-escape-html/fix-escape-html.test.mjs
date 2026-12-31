import test from 'node:test';
import assert from 'node:assert/strict';

import { escapeHtml } from '../../src/text.js';

test('escapeHtml 转义五个 HTML 特殊字符', () => {
  assert.equal(escapeHtml('&<>"\''), '&amp;&lt;&gt;&quot;&#39;');
});

test('escapeHtml 转义标签与属性示例', () => {
  assert.equal(
    escapeHtml('<a href="x">A & B</a>'),
    '&lt;a href=&quot;x&quot;&gt;A &amp; B&lt;/a&gt;',
  );
});

test('escapeHtml 只对 & 转义一次', () => {
  assert.equal(escapeHtml('&<'), '&amp;&lt;');
  assert.equal(escapeHtml('&amp;'), '&amp;amp;');
});

test('escapeHtml 不需要转义的文本原样返回', () => {
  assert.equal(escapeHtml('hello world 123'), 'hello world 123');
});

test('escapeHtml 非字符串入参先转成字符串', () => {
  assert.equal(escapeHtml(123), '123');
  assert.equal(escapeHtml(null), 'null');
  assert.equal(escapeHtml('Tom\'s'), 'Tom&#39;s');
});
