import test from 'node:test';
import assert from 'node:assert/strict';

import { pick } from '../../src/objects.js';
import { escapeHtml } from '../../src/text.js';
import { buildUserRow } from '../../src/report.js';

test('buildUserRow 按格式拼接名称、邮箱与标签', () => {
  assert.equal(
    buildUserRow({ name: 'Ann', email: 'a@b.c' }, ['x', 'y']),
    'Ann a@b.c [x,y]',
  );
});

test('buildUserRow 对名称、邮箱与标签做 HTML 转义', () => {
  assert.equal(
    buildUserRow({ name: '<A>', email: 'a&b@c' }, ['"q"', "it's"]),
    '&lt;A&gt; a&amp;b@c [&quot;q&quot;,it&#39;s]',
  );
});

test('buildUserRow 缺失字段按空字符串处理', () => {
  assert.equal(buildUserRow({ name: 'Ann' }), 'Ann  []');
  assert.equal(buildUserRow({}), '  []');
});

test('buildUserRow 支持 null/undefined 用户与缺失标签', () => {
  assert.equal(buildUserRow(null), '  []');
  assert.equal(buildUserRow(undefined, ['t']), '  [t]');
  assert.equal(buildUserRow({ name: 'A', email: 'e' }, []), 'A e []');
});

test('pick 只挑选存在的键且兼容 null/undefined', () => {
  const result = pick({ a: 1 }, ['a', 'missing']);
  assert.deepEqual(result, { a: 1 });
  assert.equal('missing' in result, false);
  assert.deepEqual(pick(null, ['a']), {});
});

test('escapeHtml 转义五个特殊字符', () => {
  assert.equal(escapeHtml('&<>"\''), '&amp;&lt;&gt;&quot;&#39;');
});
