import test from 'node:test';
import assert from 'node:assert/strict';

import { slugify } from '../../src/strings.js';

test('slugify 转小写并处理标点', () => {
  assert.equal(slugify('Hello, World!'), 'hello-world');
  assert.equal(slugify('Café au Lait'), 'café-au-lait');
});

test('slugify 折叠连续的非字母数字字符', () => {
  assert.equal(slugify('Foo__bar'), 'foo-bar');
  assert.equal(slugify('a---b...c'), 'a-b-c');
  assert.equal(slugify('  A  B  '), 'a-b');
});

test('slugify 去掉首尾分隔符', () => {
  assert.equal(slugify('--Hello--World--'), 'hello-world');
  assert.equal(slugify('!!!Hello!!!'), 'hello');
});

test('slugify 保留 Unicode 字母并折叠空白', () => {
  assert.equal(slugify('中文 标题'), '中文-标题');
  assert.equal(slugify('Über Straße'), 'über-straße');
});

test('slugify 全为符号或空白时返回空字符串', () => {
  assert.equal(slugify('   '), '');
  assert.equal(slugify('!!!'), '');
});
