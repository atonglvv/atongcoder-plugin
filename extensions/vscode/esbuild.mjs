// 用 esbuild 打成单文件，因为 VS Code 扩展宿主是 CommonJS，
// 而我们的源码是 ESM（协议包也是 ESM）。打包后无需随扩展带 node_modules。
//
// 关键：`vscode` 必须 external —— 它由扩展宿主在运行时注入，不能被 bundle。

import { build, context } from 'esbuild'

const watch = process.argv.includes('--watch')

/** @type {import('esbuild').BuildOptions} */
const options = {
  entryPoints: ['src/extension.ts'],
  bundle: true,
  outfile: 'out/extension.cjs',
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