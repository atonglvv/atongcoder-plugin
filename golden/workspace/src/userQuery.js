import { buildQuery } from './url.js';
import { formatUserLabel } from './text.js';

/**
 * 构造用户搜索查询串。
 *
 * 契约：用 `formatUserLabel(user)` 生成显示名作为 `q`；把 `user.role` 作为 `role`、
 * `user.active` 作为 `active` 一并交给 `buildQuery`；`q` 为空字符串时不传 `q`；
 * 返回以 `?` 开头的查询串；没有任何参数时返回空字符串 `''`。
 * 查询串中值的编码与 `undefined`/`null` 的跳过规则遵循 `buildQuery` 的契约。
 *
 * @param {{ name?: string, role?: string, active?: boolean } | null | undefined} user 用户对象。
 * @returns {string} 形如 `'?q=janeDoe&role=admin&active=false'` 的查询串，或 `''`。
 * @example
 * buildUserSearch({ name: 'Jane Doe', role: 'admin', active: false });
 * // '?q=janeDoe&role=admin&active=false'
 */
export function buildUserSearch(user) {
  const label = formatUserLabel(user);
  const params = {};
  if (label !== '') {
    params.q = label;
  }
  params.role = user?.role;
  params.active = user?.active;
  const query = buildQuery(params);
  return query === '' ? '' : `?${query}`;
}
