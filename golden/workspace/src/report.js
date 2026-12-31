import { pick } from './objects.js';
import { escapeHtml } from './text.js';

/**
 * 把用户信息格式化为一行展示文本。
 *
 * 契约：从 `user` 中用 `pick(user, ['name', 'email'])` 取出 `name` 与 `email`；
 * 两者缺失时按空字符串处理，并使用 `escapeHtml` 转义；`tags` 数组中的每个标签也转义后
 * 用 `,` 连接（不加空格）；返回 `<name> <email> [tag1,tag2]` 形式的字符串。
 * 当 `tags` 为空或缺失时方括号内为空，即 `<name> <email> []`。
 *
 * @param {{ name?: string, email?: string } | null | undefined} user 用户对象。
 * @param {Array<string>} [tags] 标签数组。
 * @returns {string} 格式化后的文本。
 * @example
 * buildUserRow({ name: 'Ann', email: 'a@b.c' }, ['x', 'y']);
 * // 'Ann a@b.c [x,y]'
 */
export function buildUserRow(user, tags) {
  const { name = '', email = '' } = pick(user, ['name', 'email']);
  const list = Array.isArray(tags) ? tags : [];
  const tagText = list.map((tag) => escapeHtml(tag)).join(',');
  return `${escapeHtml(name)} ${escapeHtml(email)} [${tagText}]`;
}
