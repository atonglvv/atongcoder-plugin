// MCP server 的核心逻辑（不依赖 IDE API）。
//
// 为什么独立于 Core 二进制：MCP stdio 客户端要的是「进程直接读写工作区」；
// 而 Core 的架构护栏禁止 fs/child_process。这里把它放在独立包里，既保持
// Core 纯净，也不污染 Core 的 JSON-RPC 协议流。
//
// 安全边界：
//   - 默认只读；--allow-write 才暴露 write_file
//   - 所有路径限制在 --workspace 根目录内（含符号链接逃逸检查）
//   - 写入现有文件必须提供 read_file 返回的 baseVersion（乐观锁，防盲覆盖）
//   - 不提供 terminal：MCP 没有人类审批通道，执行命令必须 fail closed

import { createHash } from 'node:crypto'
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

import {
  effectivePolicyTools,
  sensitivePathReason,
  type Policy,
  type ToolName,
} from '@vibecoding/protocol'

export const MCP_SERVER_VERSION = '0.1.0'
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-19', '2024-11-05']
const MAX_READ_BYTES = 2_000_000
const MAX_SEARCH_FILE_BYTES = 1_000_000
const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.cache',
  'dist',
  'out',
  'build',
  'coverage',
  '.next',
  '.idea',
])

export interface McpServerOptions {
  workspace: string
  allowWrite?: boolean
  /** 由入口加载并校验后的企业策略；Server 本身不读文件 */
  policy?: Policy
  policySource?: string
  /** 实际策略文件路径，仅用于禁止 write_file 改写该文件 */
  policyPath?: string
}

export interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: unknown
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

class ToolError extends Error {}

function sha256(content: Buffer | string): string {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`
}

function isWithin(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

export class McpServer {
  private readonly root: string
  private readonly allowWrite: boolean
  private policy: Policy | undefined
  private policySource: string | undefined
  private policyPath: string | undefined
  private policyRealPath: string | undefined
  private initialized = false

  constructor(options: McpServerOptions) {
    this.root = realpathSync(resolve(options.workspace))
    this.allowWrite = options.allowWrite === true
    this.setPolicy(options.policy, options.policySource, options.policyPath)
  }

  /** 入口检测到策略文件变化后替换策略；后续工具列表与调用立即使用新策略 */
  setPolicy(policy: Policy | undefined, source?: string, path?: string): void {
    this.policy = policy
    this.policySource = source
    this.policyPath = path === undefined ? undefined : resolve(path)
    try {
      this.policyRealPath = this.policyPath === undefined ? undefined : realpathSync(this.policyPath)
    } catch {
      this.policyRealPath = this.policyPath
    }
  }

  hasPolicy(): boolean {
    return this.policy !== undefined
  }

  private policyAllows(tool: ToolName): boolean {
    if (this.policy === undefined) return true
    if (!effectivePolicyTools(this.policy).includes(tool)) return false
    // MCP 没有显式 mode；write_file 视为写操作，只在策略允许 act/yolo 时保留
    if (
      tool === 'write_file' &&
      this.policy.allowedModes !== undefined &&
      !this.policy.allowedModes.some((m) => m !== 'plan')
    ) {
      return false
    }
    return true
  }

  private isPolicyFile(path: string): boolean {
    const rel = relative(this.root, path).split(sep).join('/')
    if (rel === '.vibecoding/policy.json' || rel.endsWith('/.vibecoding/policy.json')) return true
    if (this.policyPath === undefined) return false
    return path === this.policyPath || path === this.policyRealPath
  }

  private denySensitive(path: string, label: string, includePolicy = true): void {
    const reason = sensitivePathReason(path, includePolicy ? this.policy?.sensitivePaths : undefined)
    if (reason !== undefined) {
      throw new ToolError(`敏感路径禁止访问：${label}（${reason}）`)
    }
  }

  /** 解析工作区内的路径；已存在的路径额外做 realpath，防符号链接逃逸与敏感路径绕过 */
  private resolvePath(input: string): string {
    const lexical = isAbsolute(input) ? resolve(input) : resolve(this.root, input)
    if (!isWithin(this.root, lexical)) {
      throw new ToolError(`路径越界：${input}（必须位于工作区 ${this.root} 内）`)
    }
    // 策略追加路径只按工作区相对路径匹配：绝对路径可能包含宿主机目录（如 macOS
    // 的 /private/var），否则策略里的 private 会误伤整个工作区；内置硬规则仍检查绝对路径。
    this.denySensitive(relative(this.root, lexical).split(sep).join('/'), input)
    this.denySensitive(lexical, input, false)
    let real: string
    try {
      real = realpathSync(lexical)
      if (!isWithin(this.root, real)) {
        throw new ToolError(`路径越界（符号链接指向工作区外）：${input}`)
      }
      this.denySensitive(relative(this.root, real).split(sep).join('/'), input)
      this.denySensitive(real, input, false)
      return real
    } catch (err) {
      if (err instanceof ToolError) throw err
      // 目标还不存在（write_file 新建文件）：检查最近的已存在父目录
      let parent = resolve(lexical, '..')
      while (parent !== this.root && isWithin(this.root, parent)) {
        try {
          const parentReal = realpathSync(parent)
          if (!isWithin(this.root, parentReal)) {
            throw new ToolError(`路径越界（父目录符号链接指向工作区外）：${input}`)
          }
          this.denySensitive(relative(this.root, parentReal).split(sep).join('/'), input)
          this.denySensitive(parentReal, input)
          break
        } catch (e) {
          if (e instanceof ToolError) throw e
          const next = resolve(parent, '..')
          if (next === parent) break
          parent = next
        }
      }
      return lexical
    }
  }

  private tools(): Array<Record<string, unknown>> {
    const list: Array<Record<string, unknown>> = [
      {
        name: 'read_file',
        description:
          '读取工作区内的文本文件。返回文本前带一行 [version sha256:...]，写入现有文件时把该 version 作为 baseVersion。',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '相对工作区根目录的路径（也接受工作区内绝对路径）' },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
      {
        name: 'list_dir',
        description: '列出工作区目录内容和类型（目录以 / 结尾），最多 500 项。',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '相对工作区根目录的目录，默认根目录' },
          },
          additionalProperties: false,
        },
      },
      {
        name: 'search_files',
        description:
          '在工作区内按正则搜索文本文件（跳过 .git/node_modules/dist 及敏感路径），返回 path:line: 文本。',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '正则表达式（ literal ? 用转义）' },
            path: { type: 'string', description: '限制搜索的目录或文件（相对工作区）' },
            caseSensitive: { type: 'boolean', description: '是否区分大小写，默认 false' },
            maxResults: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
          },
          required: ['query'],
          additionalProperties: false,
        },
      },
    ]
    if (this.allowWrite && this.policyAllows('write_file')) {
      list.push({
        name: 'write_file',
        description:
          '写入工作区内的文本文件。覆写已存在文件时必须提供 read_file 返回的 baseVersion（乐观锁）；新建文件可不传。',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '相对工作区根目录的路径' },
            content: { type: 'string', description: '完整的新内容（整文件写）' },
            baseVersion: { type: 'string', description: 'sha256:...，来自 read_file 的首行' },
          },
          required: ['path', 'content'],
          additionalProperties: false,
        },
      })
    }
    return list.filter((t) => this.policyAllows(t['name'] as ToolName))
  }

  async handle(raw: unknown): Promise<JsonRpcResponse | null> {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return this.error(null, -32600, 'Invalid Request')
    }
    const msg = raw as Record<string, unknown>
    if (msg['jsonrpc'] !== '2.0' || typeof msg['method'] !== 'string') {
      return this.error(msg['id'] ?? null, -32600, 'Invalid Request')
    }
    const id = msg['id']
    const isNotification = id === undefined
    const method = msg['method']
    const params = msg['params']

    // 通知（notifications/initialized 等）不回复
    if (isNotification) {
      if (method === 'notifications/initialized') this.initialized = true
      return null
    }

    try {
      if (method === 'initialize') {
        this.initialized = true
        const requested = (params as { protocolVersion?: unknown } | undefined)?.protocolVersion
        const version =
          typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
            ? requested
            : SUPPORTED_PROTOCOL_VERSIONS[0]
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: version,
            capabilities: { tools: {} },
            serverInfo: { name: 'vibecoding-mcp', version: MCP_SERVER_VERSION },
            instructions:
              (this.allowWrite
                ? '工作区只读/写入工具已就绪（写入需 baseVersion）。不提供终端执行。'
                : '工作区只读工具已就绪（未开启 --allow-write）。不提供终端执行。') +
              (this.policy === undefined
                ? ''
                : ` 企业策略已生效（${this.policySource ?? 'unknown'}）：工具和敏感路径可能受限。`),
          },
        }
      }
      if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
      if (!this.initialized) {
        return this.error(id, -32002, 'Server not initialized')
      }
      if (method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: this.tools() } }
      }
      if (method === 'tools/call') {
        const p = (params ?? {}) as { name?: unknown; arguments?: unknown }
        if (typeof p.name !== 'string') return this.error(id, -32602, 'tools/call 缺少 name')
        const args = (p.arguments ?? {}) as Record<string, unknown>
        try {
          const text = await this.callTool(p.name, args)
          return {
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text }] },
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          return {
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: message }], isError: true },
          }
        }
      }
      return this.error(id, -32601, `Method not found: ${method}`)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return this.error(id, -32603, message)
    }
  }

  private error(id: unknown, code: number, message: string): JsonRpcResponse {
    return { jsonrpc: '2.0', id, error: { code, message } }
  }

  private async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    const known: readonly string[] = ['read_file', 'list_dir', 'search_files', 'write_file']
    if (!known.includes(name)) throw new ToolError(`未知工具：${name}`)
    if (name === 'write_file' && !this.allowWrite) {
      throw new ToolError('write_file 未启用：启动 MCP server 时加 --allow-write 才会暴露')
    }
    if (!this.policyAllows(name as ToolName)) {
      throw new ToolError(`企业策略禁止使用工具：${name}`)
    }
    if (name === 'read_file') return this.readFile(args)
    if (name === 'list_dir') return this.listDir(args)
    if (name === 'search_files') return this.searchFiles(args)
    if (name === 'write_file') return this.writeFile(args)
    throw new ToolError(`未知工具：${name}`)
  }

  private requireString(args: Record<string, unknown>, key: string): string {
    const v = args[key]
    if (typeof v !== 'string' || v === '') throw new ToolError(`参数 ${key} 必须是非空字符串`)
    return v
  }

  private readFile(args: Record<string, unknown>): string {
    const path = this.resolvePath(this.requireString(args, 'path'))
    const stat = statSync(path)
    if (!stat.isFile()) throw new ToolError('read_file 只能读普通文件')
    if (stat.size > MAX_READ_BYTES) {
      throw new ToolError(`文件过大（${stat.size} 字节，上限 ${MAX_READ_BYTES}）`)
    }
    const bytes = readFileSync(path)
    return `[version ${sha256(bytes)}]\n${bytes.toString('utf8')}`
  }

  private listDir(args: Record<string, unknown>): string {
    const path = this.resolvePath(typeof args['path'] === 'string' ? args['path'] : '.')
    const stat = statSync(path)
    if (!stat.isDirectory()) throw new ToolError('list_dir 只能列目录')
    const dirRel = relative(this.root, path).split(sep).join('/')
    const entries = readdirSync(path, { withFileTypes: true })
      .filter(
        (e) =>
          sensitivePathReason(
            dirRel === '' ? e.name : `${dirRel}/${e.name}`,
            this.policy?.sensitivePaths,
          ) === undefined,
      )
      .sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
        return a.name.localeCompare(b.name)
      })
    const lines = entries.slice(0, 500).map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
    if (entries.length > 500) lines.push(`…（共 ${entries.length} 项，已截断到 500）`)
    return lines.join('\n')
  }

  private searchFiles(args: Record<string, unknown>): string {
    const query = this.requireString(args, 'query')
    let regex: RegExp
    try {
      regex = new RegExp(query, typeof args['caseSensitive'] === 'boolean' && args['caseSensitive'] ? 'g' : 'gi')
    } catch (err) {
      throw new ToolError(`query 不是合法正则：${(err as Error).message}`)
    }
    const base = this.resolvePath(typeof args['path'] === 'string' ? args['path'] : '.')
    const maxResultsRaw = typeof args['maxResults'] === 'number' ? args['maxResults'] : 100
    const maxResults = Math.min(Math.max(Math.trunc(maxResultsRaw), 1), 500)

    const results: string[] = []
    const visitFile = (file: string): void => {
      if (results.length >= maxResults) return
      try {
        const stat = statSync(file)
        if (!stat.isFile() || stat.size > MAX_SEARCH_FILE_BYTES) return
        const bytes = readFileSync(file)
        if (bytes.includes(0)) return // 二进制文件
        const lines = bytes.toString('utf8').split(/\r?\n/)
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i] ?? ''
          regex.lastIndex = 0
          if (regex.test(line)) {
            results.push(`${relative(this.root, file).split(sep).join('/')}:${i + 1}: ${line.slice(0, 500)}`)
            if (results.length >= maxResults) return
          }
        }
      } catch {
        // 单个文件读失败不终止整个搜索（权限/瞬态）
      }
    }
    const visit = (dir: string): void => {
      if (results.length >= maxResults) return
      let entries
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (results.length >= maxResults) return
        if (entry.isSymbolicLink()) continue
        const full = join(dir, entry.name)
        const rel = relative(this.root, full).split(sep).join('/')
        if (sensitivePathReason(rel, this.policy?.sensitivePaths) !== undefined) continue
        if (entry.isDirectory()) {
          if (IGNORED_DIRS.has(entry.name)) continue
          if (!isWithin(this.root, full)) continue
          visit(full)
        } else if (entry.isFile()) {
          visitFile(full)
        }
      }
    }

    if (statSync(base).isDirectory()) visit(base)
    else visitFile(base)

    if (results.length === 0) return '（无匹配）'
    if (results.length >= maxResults) {
      results.push(`…（已达上限 ${maxResults}，可能还有更多匹配）`)
    }
    return results.join('\n')
  }

  private writeFile(args: Record<string, unknown>): string {
    const pathArg = this.requireString(args, 'path')
    const content = args['content']
    if (typeof content !== 'string') throw new ToolError('参数 content 必须是字符串')
    const path = this.resolvePath(pathArg)
    if (this.isPolicyFile(path)) {
      throw new ToolError('策略文件不允许由 Agent 改写')
    }
    let exists = false
    let existingBytes: Buffer | null = null
    try {
      const stat = statSync(path)
      if (!stat.isFile()) throw new ToolError('write_file 目标不是普通文件')
      exists = true
      existingBytes = readFileSync(path)
    } catch (err) {
      if (err instanceof ToolError) throw err
      exists = false
    }
    if (exists && existingBytes) {
      const current = sha256(existingBytes)
      const base = args['baseVersion']
      if (typeof base !== 'string' || base === '') {
        throw new ToolError(`目标已存在，必须传 baseVersion（当前 ${current}，先用 read_file 读取）`)
      }
      if (base !== current) {
        throw new ToolError(`版本冲突：baseVersion=${base} 当前=${current}，请重新读取后再写`)
      }
    } else {
      const base = args['baseVersion']
      if (typeof base === 'string' && base !== '' && base !== 'absent') {
        throw new ToolError(`目标不存在：baseVersion 应为 absent 或不传（收到 ${base}）`)
      }
    }
    mkdirSync(resolve(path, '..'), { recursive: true })
    writeFileSync(path, content, 'utf8')
    return `已写入 ${relative(this.root, path).split(sep).join('/')}（version=${sha256(content)}）`
  }
}
