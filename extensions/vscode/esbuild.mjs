// 用 esbuild 打成单文件，因为 VS Code 扩展宿主是 CommonJS，
// 而我们的源码是 ESM（协议包也是 ESM）。打包后无需随扩展带 node_modules。
//
// 关键：`vscode` 必须 external —— 它由扩展宿主在运行时注入，不能被 bundle。

import { build, context } from 'esbuild'

const watch = process.argv.includes('--watch')

/**
 * 两个产物：
 *   out/extension.cjs  —— 扩展本体（VS Code 扩展宿主是 CJS）
 *   out/fileOps.cjs    —— 列目录/检索的可测试单元，用 node --test 直接测逻辑本身
 *                          （它只 import 类型，运行时零依赖）
 *   out/approval.cjs   —— 审批决策的纯逻辑，同样直接测
 *   out/diagnostics.cjs —— 诊断聚合的纯逻辑（等待窗口/跳过/截断），同样直接测
 */
/** @type {import('esbuild').BuildOptions} */
const options = {
  entryPoints: ['src/extension.ts', 'src/fileOps.ts', 'src/approval.ts', 'src/checkpoints.ts', 'src/diagnostics.ts', 'src/terminal.ts', 'src/context.ts', 'src/inlineEdit.ts', 'src/policy.ts'],
  bundle: true,
  outdir: 'out',
  // entryPoints 两个，outbase 保证输出 out/extension.cjs 与 out/fileOps.cjs
  outExtension: { '.js': '.cjs' },
  entryNames: '[name]',
  // 扩展宿主是 CJS：格式必须是 cjs，platform 必须是 node
  format: 'cjs',
  platform: 'node',
  // 对齐 VS Code 1.90 的 Electron/Node 版本（Node 20）
  target: 'node20',
  external: ['vscode'],
  sourcemap: true,
  minify: !watch,
  logLevel: 'info',
}

if (watch) {
  const ctx = await context(options)
  await ctx.watch()
  console.log('[esbuild] watching src/extension.ts ...')
} else {
  await build(options)
}