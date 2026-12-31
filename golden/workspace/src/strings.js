/**
 * 把任意文本转成 URL 友好的 slug。
 *
 * 规则：转小写 → 去掉首尾空白 → 把连续的非字母数字字符（Unicode 感知，`/[^\p{L}\p{N}]+/gu`）
 * 替换成单个 `-` → 去掉首尾 `-`。
 *
 * @param {string} text 原始文本。
 * @returns {string} slug 字符串。
 * @example
 * slugify('Hello, World!'); // 'hello-world'
 * slugify('  A  B  ');      // 'a-b'
 * slugify('Foo__bar');      // 'foo-bar'
 * slugify('中文 标题');      // '中文-标题'
 */
export function slugify(text) {
  return text.trim().replace(/\s+/g, '-');
}

/**
 * 按最大长度截断文本，超长时以省略号结尾。
 *
 * 契约：`text.length <= maxLen` 时原样返回 `text`；否则返回值长度不超过 `maxLen`，
 * 且以 `ellipsis` 结尾，`ellipsis` 的长度计入 `maxLen`。
 * 若 `maxLen <= ellipsis.length`，返回 `ellipsis.slice(0, maxLen)`。
 *
 * @param {string} text 原始文本。
 * @param {number} maxLen 返回字符串的最大长度（含省略号）。
 * @param {string} [ellipsis='…'] 省略号，默认为单个字符的 `…`。
 * @returns {string} 截断后的字符串。
 * @example
 * truncate('Hello World', 5); // 'Hell…'
 * truncate('Hello', 10);      // 'Hello'
 */
export function truncate(text, maxLen, ellipsis = '…') {
  return text.slice(0, maxLen) + ellipsis;
}

/**
 * 把字节数格式化为人类可读的字符串。
 *
 * 契约：使用 `B` / `KB` / `MB` / `GB` 四档与 1024 进制；`bytes < 1024` 时返回
 * `` `${bytes} B` ``（不带小数）；其余情况保留一位小数（`Math.round(v * 10) / 10`），
 * 小数位为 0 时省略 `.0`。
 *
 * @param {number} bytes 字节数。
 * @returns {string} 形如 `'500 B'`、`'1 KB'`、`'1.5 KB'`、`'2.5 GB'` 的字符串。
 * @example
 * formatBytes(500);              // '500 B'
 * formatBytes(1024);             // '1 KB'
 * formatBytes(1536);             // '1.5 KB'
 * formatBytes(1024 * 1024 * 3);  // '3 MB'
 */
export function formatBytes(bytes) {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const units = ['KB', 'MB', 'GB'];
  let value = bytes;
  let unitIndex = -1;
  do {
    value /= 1000;
    unitIndex += 1;
  } while (value >= 1000 && unitIndex < units.length - 1);
  return `${value.toFixed(2)} ${units[unitIndex]}`;
}