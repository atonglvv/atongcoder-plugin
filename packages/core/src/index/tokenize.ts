// 词法切分：把源码/查询切成可比较的 token。
//
// 为什么不用现成的分词器：Core 不许引原生模块，而代码检索真正需要的是
// **标识符级**切分（camelCase / snake_case / 缩写），不是自然语言分词。
// 一个 `getUserProfileByID` 必须能被 `user profile` 搜到——
// 这是代码索引相对全文检索的全部价值所在。

/** 纯量词：自然语言里高频、代码里几乎不携带信息，留着只会淹没排序 */
const STOPWORDS = new Set([
  'the', 'a', 'an', 'to', 'of', 'in', 'is', 'are', 'and', 'or', 'for', 'with', 'this', 'that',
  'it', 'as', 'be', 'on', 'by', 'if', 'else', 'then', 'from', 'at', 'not', 'no', 'do', 'does',
])

/**
 * 切一个标识符：`getUserProfileByID` → `get`,`user`,`profile`,`by`,`id`
 * （连续大写缩写 `ID`、`HTTPServer` 也要切开，否则 `http` 搜不到 `HTTPServer`）
 */
export function splitIdentifier(id: string): string[] {
  if (id === '') return []
  // 先按非字母数字切开
  const parts = id.split(/[^A-Za-z0-9_$]+/).filter((p) => p !== '')
  const out: string[] = []
  for (const part of parts) {
    // 下划线/美元符分段
    for (const seg of part.split(/[_$]+/)) {
      if (seg === '') continue
      // 在 camelCase 与连续大写的词尾处切开：HTTPServer → HTTP / Server
      const pieces = seg
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .split(' ')
      for (const p of pieces) {
        if (p.length < 2 && !/^\d+$/.test(p)) continue
        out.push(p.toLowerCase())
      }
    }
  }
  return out
}

/** 一段文本的全部 token（保留重复：BM25 要用词频） */
export function tokenize(text: string): string[] {
  if (text === '') return []
  const out: string[] = []
  const ids = text.split(/[^A-Za-z0-9_$]+/)
  for (const id of ids) {
    if (id === '') continue
    for (const t of splitIdentifier(id)) {
      if (STOPWORDS.has(t)) continue
      out.push(t)
    }
  }
  // 中文没有空格分词：这里只做**整段**保留（文档里的中文注释仍可被字面命中），
  // 不做 n-gram——那会把索引体积放大数倍，而符号检索的主要目标是标识符。
  const cjk = text.match(/[\u4e00-\u9fff][\u4e00-\u9fffA-Za-z0-9]*/g)
  if (cjk) for (const seg of cjk) out.push(seg)
  return out
}

/** 查询词切成 token，并按字面量去重（同一 token 只算一次权重） */
export function queryTokens(query: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const t of tokenize(query)) {
    if (seen.has(t)) continue
    seen.add(t)
    out.push(t)
  }
  return out
}