import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 客户端产物与包声明的契约测试。
 *
 * 起因：`dsh/client.js` require 了 `@deepseek-ai/dsh-client-ui-primitives`，
 * 而 `package.json` 的 `dsh.client.inject` 是空的。在宿主收窄的模块表里
 * 那次 require 会抛 `missed the module table`，整张设置卡片静默消失——
 * 只剩一行 console.error，界面看起来像「这个插件没有设置」。
 *
 * 同一缺陷在 ponytail / superpower / prompt-history 上都复现过，所以每条
 * 浏览器半边的 require 目标都必须被声明。这里守的是「声明」这件事本身。
 *
 * 注意 inject 实际起什么作用：在本版本的 dsh-client-modules 里，
 * `dsh.client.inject` 只被写进模块图的 `entry.inject` 字段作排序提示，
 * 真正决定顺序的 `orderByModuleGraph` 只看 `entry.external`。也就是说
 * 这道门禁守的不是「factory 一定先到」，而是「这个包名进入了宿主的模块
 * 解析白名单」。包行是否出现在组合里由宿主 bundle 决定（dsh-web-app 的
 * patch 无条件列了 ui-primitives），不归本仓管。
 */

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

/** react 及其子路径由宿主全局提供，不在 inject 体系内，属正常。 */
function isHostGlobals(name: string): boolean {
  return name === 'react' || name.startsWith('react/')
}

describe('client manifest', () => {
  it('dsh/client.js 的 require 目标全部已在 dsh.client.inject / peer / deps 中声明', () => {
    const pkgPath = path.join(rootDir, 'package.json')
    const artifactPath = path.join(rootDir, 'dsh', 'client.js')
    if (!fs.existsSync(artifactPath)) {
      throw new Error('缺少 dsh/client.js 产物，请先 npm run build:dsh')
    }

    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'))
    const declared = new Set<string>([
      ...((pkg.dsh?.client?.inject ?? []) as string[]),
      ...Object.keys(pkg.peerDependencies ?? {}),
      ...Object.keys(pkg.dependencies ?? {}),
    ])

    const artifact = fs.readFileSync(artifactPath, 'utf-8')
    const required = [...artifact.matchAll(/require\((['"])([^'"]+)\1\)/g)]
      .map((m) => m[2] as string)
      .filter((name) => !isHostGlobals(name))

    const missing = [...new Set(required)].filter((name) => !declared.has(name))
    expect(
      missing,
      `以下包被 dsh/client.js require 但未声明（补进 dsh.client.inject 或 peerDependencies）：${missing.join(', ')}`,
    ).toEqual([])
  })
})
