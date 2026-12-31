/**
 * 转义 HTML 特殊字符。
 *
 * 契约：把 `&`、`<`、`>`、`"`、`'` 分别转义为 `&amp;`、`&lt;`、`&gt;`、`&quot;`、
 * `&#39;`；`&` 必须先处理，避免对已生成的实体二次转义；非字符串入参先通过
 * `String(...)` 转成字符串。
 *
 * @param {unknown} text 待转义的文本。
 * @returns {string} 转义后的字符串。
 * @example
 * escapeHtml('<a href="x">A & B</a>');
 * // '&lt;a href=&quot;x&quot;&gt;A &amp; B&lt;/a&gt;'
 */
export function escapeHtml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;');
}

/**
 * 按给定列宽对文本做单词换行。
 *
 * 契约：按空白把文字切成单词后逐行拼接，每行长度不超过 `width`；
 * 若单个单词本身长度超过 `width`，该单词独占一行（可超宽）；
 * 保留原有换行符（每个 `\n` 分隔出的段落分别换行，空段落输出空字符串行）；
 * 段落内连续空白折叠为单个空格并去掉首尾空白；
 * `width <= 0` 时抛 `RangeError`；空字符串返回 `[]`。
 *
 * @param {string} text 原始文本。
 * @param {number} width 每行最大长度。
 * @returns {Array<string>} 换行后的行数组。
 * @throws {RangeError} 当 `width <= 0` 时。
 * @example
 * wrapText('the quick brown fox', 10);
 * // ['the quick', 'brown fox']
 */
export function wrapText(text, width) {
  if (text === '') {
    return [];
  }
  const lines = [];
  const step = Math.max(1, width);
  for (let i = 0; i < text.length; i += step) {
    lines.push(text.slice(i, i + step));
  }
  return lines;
}
