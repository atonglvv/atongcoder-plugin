// `.gitignore` 的最小实现，供工作区文件枚举使用。
//
// VS Code 的 workspace.findFiles 在本地（非 remote）不会读取工作区的 .gitignore，
// 所以索引/检索如果要尊重 ignore，必须由壳在遍历时自己应用规则。
// 这里只支持工作区内根与嵌套 .gitignore；全局 gitignore、.git/info/exclude
// 与 IDE 自身的 exclusion 配置不在范围内。

interface IgnoreRule {
  base: string
  regex: RegExp
  negated: boolean
  dirOnly: boolean
  matches(rel: string, isDirectory: boolean): boolean
}

export class GitIgnore {
  private constructor(private readonly rules: readonly IgnoreRule[]) {}

  static empty(): GitIgnore {
    return new GitIgnore([])
  }

  withFile(text: string, base: string): GitIgnore {
    const additions = parseRules(text, base)
    if (additions.length === 0) return this
    return new GitIgnore([...this.rules, ...additions])
  }

  isIgnored(rel: string, isDirectory: boolean): boolean {
    let ignored = false
    for (const rule of this.rules) {
      if (rule.matches(rel, isDirectory)) ignored = !rule.negated
    }
    return ignored
  }
}

function parseRules(text: string, base: string): IgnoreRule[] {
  const rules: IgnoreRule[] = []
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.replace(/[ ]+$/, '')
    if (line === '' || line.startsWith('#')) continue
    let negated = false
    if (line.startsWith('!')) {
      negated = true
      line = line.slice(1)
    }
    if (line.startsWith('\\#') || line.startsWith('\\!')) line = line.slice(1)
    if (line === '') continue
    let dirOnly = false
    if (line.endsWith('/')) {
      dirOnly = true
      line = line.slice(0, -1)
    }
    const anchored = line.startsWith('/')
    if (anchored) line = line.slice(1)
    if (line === '') continue
    const hasSlash = line.includes('/')
    const prefix = !anchored && !hasSlash ? '(?:.*/)?' : ''
    const body = ignoreGlobBody(line)
    const regex = new RegExp(`^${prefix}${body}$`, 'i')
    rules.push({
      base,
      regex,
      negated,
      dirOnly,
      matches(rel: string, isDirectory: boolean): boolean {
        if (dirOnly && !isDirectory) return false
        if (base !== '' && rel !== base && !rel.startsWith(`${base}/`)) return false
        const sub = base === '' ? rel : rel.slice(base.length + 1)
        return regex.test(sub)
      },
    })
  }
  return rules
}

function ignoreGlobBody(glob: string): string {
  let out = ''
  let i = 0
  while (i < glob.length) {
    const c = glob[i]!
    if (c === '\\' && i + 1 < glob.length) {
      out += escapeRegex(glob[i + 1]!)
      i += 2
    } else if (c === '*' && glob[i + 1] === '*') {
      i += 2
      if (glob[i] === '/') {
        out += '(?:.*/)?'
        i += 1
      } else {
        out += '.*'
      }
    } else if (c === '*') {
      out += '[^/]*'
      i += 1
    } else if (c === '?') {
      out += '[^/]'
      i += 1
    } else if (c === '[') {
      const end = glob.indexOf(']', i + 1)
      if (end < 0) {
        out += '\\['
        i += 1
      } else {
        let content = glob.slice(i + 1, end)
        if (content.startsWith('!')) content = `^${content.slice(1)}`
        out += `[${content}]`
        i = end + 1
      }
    } else {
      out += escapeRegex(c)
      i += 1
    }
  }
  return out
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
