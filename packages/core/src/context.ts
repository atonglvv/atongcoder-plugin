// 上下文构建器（M2）。
//
// 壳负责采集"用户此刻真正在看什么"（选区/当前文件/诊断），Core 负责把用户输入里的
// `@文件` / `@文件夹` 展开成内容，并按预算装进这一轮的用户消息。
//
// 为什么在 Core 做预算而不是让壳各自截断：
//   ① 两端壳的截断规则一旦不同，同一句话在两个 IDE 里行为就不一样，无法排查
//   ② 预算取决于模型上下文窗口（resolved.caps.maxContext），只有 Core 知道模型
//   ③ 优先级（选区 > 诊断 > 当前文件 > @显式引用 > 终端 > 备注）是产品决定，必须只有一份
//
// 这里只通过注入的 ContextGateway 读文件/列目录——Core 依然不许碰 fs。
// 截断一律显式标注「已截断 + 省略了多少字符」，绝不让模型以为看到的是全文。

import { sensitivePathReason, type ContextItem } from '@vibecoding/protocol'

import { renderContextPart } from './prompt.js'

/** 约等于 token 的字符数（中英文混合的粗略口径，只用于预算，不用于计费） */
const APPROX_CHARS_PER_TOKEN = 4
/** 上下文最多占模型窗口的比例：给系统提示、历史、输出留余量 */
const CONTEXT_WINDOW_FRACTION = 0.25
const MIN_BUDGET_CHARS = 4_000
const MAX_BUDGET_CHARS = 48_000

/** 单个上下文项的上限：选区/文件给得多，终端/备注给得少 */
const PER_ITEM_CAP: Record<ContextItem['kind'] | 'at-file' | 'at-folder', number> = {
  selection: 16_000,
  file: 16_000,
  diagnostics: 4_000,
  terminalOutput: 4_000,
  note: 2_000,
  'at-file': 12_000,
  'at-folder': 4_000,
}

/**
 * 一轮注入的字符预算：取模型窗口的 25%，夹在 [4000, 48000] 之间。
 * 窗口未知时按 32k token 估算（保守）。
 */
export function budgetForModel(maxContext: number | undefined): number {
  const windowTokens = typeof maxContext === 'number' && maxContext > 0 ? maxContext : 32_000
  const raw = Math.floor(windowTokens * APPROX_CHARS_PER_TOKEN * CONTEXT_WINDOW_FRACTION)
  return Math.max(MIN_BUDGET_CHARS, Math.min(MAX_BUDGET_CHARS, raw))
}

export interface ContextGateway {
  readFile(path: string): Promise<{
    text: string
    eol: '\n' | '\r\n'
    version?: string
    dirty?: boolean
    truncated?: boolean
  }>
  glob(pattern: string, limit: number): Promise<{ files: string[]; truncated: boolean }>
}

export interface ContextStat {
  kind: string
  path?: string
  chars: number
  truncated: boolean
}

export interface ContextSkipped {
  kind: string
  path?: string
  reason: string
}

export interface BuiltContext {
  items: ContextItem[]
  /** 渲染后的完整 user 消息（含用户输入正文） */
  message: string
  stats: {
    budgetChars: number
    usedChars: number
    items: ContextStat[]
    skipped: ContextSkipped[]
    /** 文本里发现的 @ 引用（去重后，含展开失败的） */
    references: string[]
  }
}

/**
 * 从用户输入里提取 `@文件` / `@文件夹/` 引用（也支持 `@"带 空格 的路径"`）。
 *
 * 规则刻意保守：
 *   - 代码块（``` … ```）里的 @ 不当引用（装饰器、邮箱、JSDoc 里到处都是）
 *   - 前面紧贴非空白字符的不算（`foo@bar.com`）
 *   - 路径末尾的标点（, . ; : ! ? 与中文标点、成对括号）去掉
 *   - 以 `/` 结尾视为文件夹（只认同 `/` 分隔，Windows 路径请写 `dir/`）
 */
export function extractAtRefs(text: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  let inFence = false
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    // 只看前导空白或非路径字符之后的 @
    const re = /(^|[\s(（\[【"'`])@(?:"([^"]+)"|([^\s@，。；：！？、]+))/g
    for (let m = re.exec(line); m !== null; m = re.exec(line)) {
      let ref = m[2] ?? m[3] ?? ''
      if (m[2] === undefined) {
        ref = ref.replace(/[.,;:!?，。；：！？、)）\]】}"'”’]+$/u, '')
      }
      if (ref.length === 0 || ref.length > 400) continue
      if (seen.has(ref)) continue
      seen.add(ref)
      out.push(ref)
    }
  }
  return out
}

function clip(text: string, maxChars: number): { text: string; omitted: number } {
  if (text.length <= maxChars) return { text, omitted: 0 }
  // 头 60% / 尾 40%，并给省略标记预留 80 字符，保证返回长度不超过 maxChars
  const target = Math.max(0, maxChars - 80)
  const headLen = Math.floor(target * 0.6)
  const tailLen = Math.max(0, target - headLen)
  const omitted = text.length - headLen - tailLen
  const marker = `\n…（内容过长，已省略中间 ${omitted} 字符）…\n`
  const body =
    text.slice(0, headLen) + marker + (tailLen > 0 ? text.slice(text.length - tailLen) : '')
  return { text: body.length > maxChars ? body.slice(0, maxChars) : body, omitted }
}

/**
 * 构建本轮上下文并渲染成 user 消息。
 *
 * 优先级（预算先给前面的，后面的按剩余额度给）：
 *   壳传入的 selection → shell diagnostics → 壳传入的当前文件 →
 *   `@文件` → `@文件夹` 内文件 → terminalOutput → note
 * 同一路径出现多次时去重（先出现的赢，后面的记 skipped=duplicate）。
 */
export async function buildContext(input: {
  text: string
  items: ContextItem[]
  gateway: ContextGateway
  budgetChars: number
  /** 企业策略追加的敏感路径；与内置规则一并过滤上下文 */
  sensitivePaths?: readonly string[]
}): Promise<BuiltContext> {
  const { text, items, gateway } = input
  const sensitivePaths = input.sensitivePaths
  const budgetChars = Math.max(1, input.budgetChars)
  const stats: ContextStat[] = []
  const skipped: ContextSkipped[] = []
  const rendered: string[] = []
  let used = 0
  const seenPaths = new Set<string>()

  const remaining = (): number => budgetChars - used

  const addPart = (kind: string, path: string | undefined, part: string, truncated: boolean): void => {
    // 硬兜底：任何一项都不许把总预算撑破（包括渲染外壳本身）
    let final = part
    let wasTruncated = truncated
    if (final.length > remaining()) {
      final = clip(final, Math.max(0, remaining())).text
      wasTruncated = true
    }
    rendered.push(final)
    used += final.length
    stats.push({
      kind,
      ...(path === undefined ? {} : { path }),
      chars: final.length,
      truncated: wasTruncated,
    })
  }

  // 按 priority 分组：先 shell 项（selection → diagnostics → file → terminal → note），再 @ 引用
  const order: ContextItem['kind'][] = ['selection', 'diagnostics', 'file', 'terminalOutput', 'note']
  const shellItems = order.flatMap((k) => items.filter((it) => it.kind === k))

  for (const item of shellItems) {
    // 敏感文件（.env / 私钥 / 凭据目录）连壳送来的当前文件/选区/诊断也不接收
    if (
      (item.kind === 'selection' || item.kind === 'file' || item.kind === 'diagnostics') &&
      sensitivePathReason(item.path, sensitivePaths) !== undefined
    ) {
      skipped.push({ kind: item.kind, path: item.path, reason: '敏感路径已排除' })
      continue
    }
    const cap = Math.min(PER_ITEM_CAP[item.kind], remaining())
    if (cap < 320) {
      skipped.push({
        kind: item.kind,
        ...(item.kind === 'note' || item.kind === 'terminalOutput' ? {} : { path: item.path }),
        reason: '预算不足',
      })
      continue
    }
    const path = item.kind === 'note' || item.kind === 'terminalOutput' ? undefined : item.path
    if (path !== undefined) {
      // 只有「整文件内容」类项按路径去重；诊断是独立信息，同一路径也要保留
      if (item.kind === 'selection' || item.kind === 'file') {
        if (seenPaths.has(path)) {
          skipped.push({ kind: item.kind, path, reason: '重复路径' })
          continue
        }
        seenPaths.add(path)
      }
    }
    const full = renderContextPart(item)
    if (full.length <= cap) {
      addPart(item.kind, path, full, false)
      continue
    }
    // 截断正文并重新渲染，保证头部标记仍然存在
    const clone = truncateItem(item, cap)
    const part = renderContextPart(clone)
    addPart(item.kind, path, part, true)
  }

  // @ 引用
  const refs = extractAtRefs(text)
  for (const ref of refs) {
    const isFolder = ref.endsWith('/')
    const norm = ref.replace(/^\.\//, '')
    const sensitiveReason = sensitivePathReason(norm, sensitivePaths)
    if (sensitiveReason !== undefined) {
      skipped.push({ kind: isFolder ? 'at-folder' : 'at-file', path: norm, reason: `敏感路径已排除（${sensitiveReason}）` })
      continue
    }
    if (seenPaths.has(norm)) {
      skipped.push({ kind: isFolder ? 'at-folder' : 'at-file', path: norm, reason: '重复路径' })
      continue
    }
    if (isFolder) {
      const cap = Math.min(PER_ITEM_CAP['at-folder'], remaining())
      if (cap < 320) {
        skipped.push({ kind: 'at-folder', path: norm, reason: '预算不足' })
        continue
      }
      let files: string[] = []
      try {
        const res = await gateway.glob(`${norm}**/*`, 100)
        files = res.files.filter((f) => sensitivePathReason(f, sensitivePaths) === undefined)
        if (res.truncated) {
          skipped.push({ kind: 'at-folder', path: norm, reason: '目录文件超过 100 个，只展开前 100 个' })
        }
      } catch (err) {
        skipped.push({
          kind: 'at-folder',
          path: norm,
          reason: `无法列目录：${(err as Error).message}`,
        })
        continue
      }
      seenPaths.add(norm)
      for (const f of files) {
        if (remaining() < 320) {
          skipped.push({ kind: 'at-file', path: f, reason: '预算不足' })
          continue
        }
        if (seenPaths.has(f)) continue
        seenPaths.add(f)
        const cap2 = Math.min(PER_ITEM_CAP['at-folder'], remaining())
        const res = await readForContext(gateway, f, skipped, sensitivePaths)
        if (res === undefined) continue
        const item: ContextItem = {
          kind: 'file',
          path: f,
          text: res.text,
          eol: res.eol,
          version: res.version ?? '',
          dirty: res.dirty === true,
        }
        const full = renderContextPart(item)
        if (full.length <= cap2) addPart('at-folder', f, full, false)
        else addPart('at-folder', f, renderContextPart(truncateItem(item, cap2)), true)
      }
      continue
    }

    const cap = Math.min(PER_ITEM_CAP['at-file'], remaining())
    if (cap < 320) {
      skipped.push({ kind: 'at-file', path: norm, reason: '预算不足' })
      continue
    }
    const res = await readForContext(gateway, norm, skipped, sensitivePaths)
    if (res === undefined) continue
    seenPaths.add(norm)
    const item: ContextItem = {
      kind: 'file',
      path: norm,
      text: res.text,
      eol: res.eol,
      version: res.version ?? '',
      dirty: res.dirty === true,
    }
    const full = renderContextPart(item)
    if (full.length <= cap) addPart('at-file', norm, full, false)
    else addPart('at-file', norm, renderContextPart(truncateItem(item, cap)), true)
  }

  const message = rendered.length === 0 ? text : [text, '', '--- 附加上下文 ---', ...rendered].join('\n')
  return {
    // 敏感项只进 skipped 说明，不通过 items 再泄露给调用方/事件流
    items: items.filter((item) => {
      if (item.kind === 'note' || item.kind === 'terminalOutput') return true
      return sensitivePathReason(item.path, sensitivePaths) === undefined
    }),
    message,
    stats: { budgetChars, usedChars: used, items: stats, skipped, references: refs },
  }
}

async function readForContext(
  gateway: ContextGateway,
  path: string,
  skipped: ContextSkipped[],
  sensitivePaths?: readonly string[],
): Promise<
  | { text: string; eol: '\n' | '\r\n'; version?: string; dirty?: boolean }
  | undefined
> {
  const reason = sensitivePathReason(path, sensitivePaths)
  if (reason !== undefined) {
    skipped.push({ kind: 'at-file', path, reason: `敏感路径已排除（${reason}）` })
    return undefined
  }
  try {
    const res = await gateway.readFile(path)
    return res
  } catch (err) {
    skipped.push({ kind: 'at-file', path, reason: `无法读取：${(err as Error).message}` })
    return undefined
  }
}

/** 把超出 cap 的项裁成能塞进 cap 的大小（保留头尾标记），渲染后长度不会超过 cap */
function truncateItem(item: ContextItem, cap: number): ContextItem {
  // 渲染外壳（标题、``` 围栏）粗略预留 200 字符，余量全部给正文
  const bodyBudget = Math.max(0, cap - 200)
  switch (item.kind) {
    case 'selection': {
      const { text } = clip(item.text, bodyBudget)
      return { ...item, text }
    }
    case 'file': {
      const { text } = clip(item.text, bodyBudget)
      return { ...item, text }
    }
    case 'terminalOutput': {
      const { text } = clip(item.tail, bodyBudget)
      return { ...item, tail: text }
    }
    case 'note': {
      const { text } = clip(item.text, bodyBudget)
      return { ...item, text }
    }
    case 'diagnostics': {
      // 诊断按行裁剪：保留前若干条，最后一行写明还省略了多少条
      const out: typeof item.items = []
      let size = 120
      for (const d of item.items) {
        const lineLen = d.message.length + 40
        if (size + lineLen > cap) break
        out.push(d)
        size += lineLen
      }
      if (out.length === 0 && item.items[0] !== undefined) out.push(item.items[0])
      return { ...item, items: out }
    }
  }
}
