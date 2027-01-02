import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const {
  buildInlineEditRequest,
  canApplyInlineEdit,
  normalizeInlineInstruction,
  normalizeReplacementForDocument,
  replaceSelection,
} = createRequire(import.meta.url)('../out/inlineEdit.cjs')

const snapshot = {
  path: 'src\\math.ts',
  documentText: 'if (x) {\r\n  return 1\r\n}\r\n',
  selectionStart: 'if (x) {\r\n'.length,
  selectionEnd: 'if (x) {\r\n  return 1'.length,
  eol: '\r\n',
  version: '7',
  languageId: 'typescript',
}

test('构造请求：路径统一斜杠、指令 trim、带选区下标与语言', () => {
  const req = buildInlineEditRequest(snapshot, '  改成空值检查  ', 'inline-1')
  assert.equal(req.path, 'src/math.ts')
  assert.equal(req.instruction, '改成空值检查')
  assert.equal(req.selectionStart, 10)
  assert.equal(req.selectionEnd, 20)
  assert.equal(req.languageId, 'typescript')
  assert.equal(req.requestId, 'inline-1')
  assert.equal('eol' in req, false)
  assert.equal('version' in req, false)
})

test('空选区、越界选区、空指令、过长指令与超大选区都拒绝', () => {
  assert.throws(() => buildInlineEditRequest({ ...snapshot, selectionEnd: snapshot.selectionStart }, '改'), /选中/)
  assert.throws(() => buildInlineEditRequest({ ...snapshot, selectionEnd: 999 }, '改'), /超出/)
  assert.throws(() => normalizeInlineInstruction('   '), /指令/)
  assert.throws(() => normalizeInlineInstruction('x'.repeat(2001)), /过长/)
  assert.throws(
    () => buildInlineEditRequest({ ...snapshot, documentText: 'x'.repeat(60001), selectionStart: 0, selectionEnd: 60001 }, '改'),
    /选区过大/,
  )
})

test('替换选区保留文档 EOL，模型返回 LF 也不把整份 CRLF 文档打乱', () => {
  const replacement = normalizeReplacementForDocument('if (x == null) {\n  return 0\n}', '\r\n')
  assert.equal(replacement, 'if (x == null) {\r\n  return 0\r\n}')
  const out = replaceSelection(snapshot.documentText, snapshot.selectionStart, snapshot.selectionEnd, replacement, '\r\n')
  assert.equal(out, 'if (x) {\r\nif (x == null) {\r\n  return 0\r\n}\r\n}\r\n')
})

test('LF 文档直接使用 LF', () => {
  assert.equal(normalizeReplacementForDocument('a\r\nb\rc', '\n'), 'a\nb\nc')
})

test('版本或关闭状态变化时拒绝应用', () => {
  assert.equal(canApplyInlineEdit('7', '7', false), true)
  assert.equal(canApplyInlineEdit('7', '8', false), false)
  assert.equal(canApplyInlineEdit('7', '7', true), false)
})
