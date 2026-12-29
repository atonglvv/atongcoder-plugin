/**
 * 协议帧契约测试 —— 与 Kotlin 壳共用同一批 fixture。
 *
 * 为什么需要：`framing.ts` 与 `Framing.kt` 是两份手写实现（见 ADR-0002 的取舍），
 * 两边的单元测试各自都能通过，但只要有一端改了分隔符、长度语义或编码，
 * 真实通信就会静默失效——而且是"面板一片空白、日志没有异常"那种最难查的故障。
 *
 * 契约就是 `fixtures/protocol/*.frame` 里的**精确字节**：
 *   - 解码：喂 .frame 给解码器，必须吐出与 .json 完全一致的正文；
 *   - 编码：把 .json 正文编成帧，必须与 .frame 逐字节相同。
 *
 * Kotlin 侧的对等校验见 `extensions/jetbrains/tools/ProtocolFixtureCheck.kt`
 * （由 `scripts/check-protocol-fixtures.sh` 驱动）。
 */

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { FrameDecoder, encodeFrame } from './framing.js'

const FIXTURE_DIR = fileURLToPath(new URL('../../../fixtures/protocol', import.meta.url))

const names = readdirSync(FIXTURE_DIR)
  .filter((f) => f.endsWith('.frame'))
  .map((f) => f.replace(/\.frame$/, ''))
  .sort()

function decodeAll(bytes: Uint8Array): unknown[] {
  return new FrameDecoder().push(bytes)
}

describe('协议帧契约（与 Kotlin 共用 fixture）', () => {
  it('fixture 目录非空（防止路径写错导致"零用例通过"）', () => {
    expect(names.length).toBeGreaterThanOrEqual(8)
  })

  for (const name of names) {
    describe(name, () => {
      const frame = readFileSync(join(FIXTURE_DIR, `${name}.frame`))
      const bodyText = readFileSync(join(FIXTURE_DIR, `${name}.json`), 'utf8')

      it('解码：帧 → 正文逐字节一致', () => {
        const decoded = decodeAll(new Uint8Array(frame))
        expect(decoded).toHaveLength(1)

        // 比语义更严格：先按 JSON 语义相等，再要求重新序列化后字节相等，
        // 这样键序被改动（两端序列化顺序不同）也会被抓到。
        expect(decoded[0]).toEqual(JSON.parse(bodyText))
        expect(JSON.stringify(decoded[0])).toBe(bodyText)
      })

      it('编码：正文 → 帧逐字节一致', () => {
        const encoded = encodeFrame(JSON.parse(bodyText))
        expect(Buffer.from(encoded).equals(frame)).toBe(true)
      })

      it('Content-Length 声明的是 UTF-8 字节数', () => {
        const headerEnd = frame.indexOf('\r\n\r\n')
        const header = frame.subarray(0, headerEnd).toString('latin1')
        const declared = Number(header.slice('Content-Length: '.length))
        const actualBody = frame.subarray(headerEnd + 4)
        expect(declared).toBe(actualBody.byteLength)
        // 字符数 ≠ 字节数：这条断言专门盯"按字符算长度"的实现错误
        expect(actualBody.byteLength).toBe(Buffer.byteLength(bodyText, 'utf8'))
      })
    })
  }

  it('逐字节喂入：一次一字节也能完整解出（半包处理）', () => {
    const frame = readFileSync(join(FIXTURE_DIR, `${names[0]}.frame`))
    const decoder = new FrameDecoder()
    const out: unknown[] = []
    for (const byte of frame) {
      out.push(...decoder.push(new Uint8Array([byte])))
    }
    expect(out).toHaveLength(1)
    expect(decoder.pending).toBe(0)
  })

  it('两个帧粘在一起也能分开解出', () => {
    const a = readFileSync(join(FIXTURE_DIR, `${names[0]}.frame`))
    const b = readFileSync(join(FIXTURE_DIR, `${names[1]}.frame`))
    const decoded = decodeAll(new Uint8Array(Buffer.concat([a, b])))
    expect(decoded).toHaveLength(2)
  })
})