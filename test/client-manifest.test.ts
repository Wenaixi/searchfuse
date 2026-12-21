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
 *
 * react 不豁免：它由宿主模块表提供，但仍然是运行期 require 的包，必须
 * 以 peerDependency 的形式给出区间契约（见 package.json 的 optional peer）。
 */

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

type PackageManifest = {
  dsh?: { client?: { inject?: string[] } }
  peerDependencies?: Record<string, string>
  peerDependenciesMeta?: Record<string, { optional?: boolean }>
  dependencies?: Record<string, string>
}

/** 能向宿主模块表声明依赖的三个来源。 */
function declaredModules(pkg: PackageManifest): Set<string> {
  return new Set([
    ...(pkg.dsh?.client?.inject ?? []),
    ...Object.keys(pkg.peerDependencies ?? {}),
    ...Object.keys(pkg.dependencies ?? {}),
  ])
}

/** 一段代码里 require('字面量') 的包名，去重。 */
function requiredModules(source: string): string[] {
  return [
    ...new Set(
      [...source.matchAll(/require\((['"])([^'"]+)\1\)/g)].map((match) => match[2] as string),
    ),
  ]
}

/** 未声明的 require 目标；空数组表示全部已声明。 */
function missingDeclarations(source: string, pkg: PackageManifest): string[] {
  const declared = declaredModules(pkg)
  return requiredModules(source).filter((name) => !declared.has(name))
}

describe('client manifest', () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(rootDir, 'package.json'), 'utf-8'),
  ) as PackageManifest

  it('dsh/client.js 的 require 目标全部已在 dsh.client.inject / peer / deps 中声明', () => {
    const artifactPath = path.join(rootDir, 'dsh', 'client.js')
    if (!fs.existsSync(artifactPath)) {
      throw new Error('缺少 dsh/client.js 产物，请先 npm run build:dsh')
    }

    const missing = missingDeclarations(fs.readFileSync(artifactPath, 'utf-8'), pkg)
    expect(
      missing,
      `以下包被 dsh/client.js require 但未声明（补进 dsh.client.inject 或 peerDependencies）：${missing.join(', ')}`,
    ).toEqual([])
  })

  it('dsh/client.ts 的 require 目标全部已声明（源码级，不依赖构建产物）', () => {
    const sourcePath = path.join(rootDir, 'dsh', 'client.ts')
    const missing = missingDeclarations(fs.readFileSync(sourcePath, 'utf-8'), pkg)
    expect(
      missing,
      `以下包被 dsh/client.ts require 但未声明（补进 dsh.client.inject 或 peerDependencies）：${missing.join(', ')}`,
    ).toEqual([])
  })

  it('react 是 optional peer：宿主提供它，pnpm 不应再自动装一份', () => {
    expect(pkg.peerDependencies?.react).toBe('^19.3.1')
    expect(pkg.peerDependenciesMeta?.react?.optional).toBe(true)
  })
})
