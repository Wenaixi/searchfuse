import { describe, expect, it } from 'vitest'
import fs from 'node:fs'

/**
 * 配置韧性与原子写的契约断言。
 *
 * 这些点都不改变正常路径的行为，只在「写盘没落地」「文件被改了一点点」
 * 「探测失败」这类边角上把沉默换成一句话。每一条都对着一个具体的失败形态，
 * 而不是泛泛地「加点防御」。
 */

const readSource = (relative: string): string =>
  fs.readFileSync(new URL(`../${relative}`, import.meta.url), 'utf-8')

describe('配置写入必须回读', () => {
  it('dsh 写配置后在 chmod 之后回读并比对', () => {
    // 旧实现只有 writeFileSync(tmp) → renameSync → chmodSync，之后不看一眼。
    // 一次没真正落盘的写入（配额、只读挂载、杀毒软件拦截）在卡片上显示
    // 「保存成功」，而配置文件还是旧的：用户以为密钥存进去了。
    const host = readSource('dsh/index.ts')
    const fn = host.match(/function writeConfigFile[\s\S]*?\n}/)?.[0] ?? ''
    expect(fn).not.toBe('')
    expect(fn).toContain('readFileSync')
  })
})

describe('配置轮询必须同时看 mtime 与大小', () => {
  it('dsh 的 config watcher 把 size 纳入判据', () => {
    // 只比 mtimeMs 时，「内容变了但长度没变」的保存会漏判：Windows 的时间戳
    // 粒度较粗，同一毫秒内的两次写入拿到相同 mtime。原先测试用 utimesSync
    // 前推 2 秒来规避这件事，等于测试在替产品掩盖缺陷。
    const host = readSource('dsh/index.ts')
    const fn = host.match(/function watchModsearchConfigFile[\s\S]*?\n}/)?.[0] ?? ''
    expect(fn).not.toBe('')
    expect(fn).toContain('size')
  })
})

describe('设置路由的错误码要诚实', () => {
  it('GET 摘要失败返回 500 而不是 409', () => {
    // 409 Conflict 意思是「你的请求与资源当前状态冲突」，把服务端读文件失败
    // 报成 409 会让排查者去查自己的请求，而不是查这台机器上的配置。
    const host = readSource('dsh/index.ts')
    expect(host).not.toContain('send(409')
  })
})

describe('readiness 缓存必须有回收', () => {
  it('dsh 的模块级 readinessCache 在 ctx 卸载时被清空', () => {
    // 全文件唯一的模块级可变状态，写在 apply 之外的模块作用域里。
    // 没有 effect 回收时，它会带着上一代实例的判定活过 fiber 的销毁。
    const host = readSource('dsh/index.ts')
    expect(host).toMatch(/ctx\.effect\(\(\) => \(\) => \{\s*readinessCache = null/)
  })
})

describe('/config 的引擎清单必须与 engineSettings 同判据', () => {
  it('serve.ts 不用裸 enabled !== false 绕开 OFF_UNLESS_ENABLED', () => {
    // 同一业务规则在两个出口不一致是这批插件的复发缺陷。
    // src/config.ts 的 engineSettings 会给默认关闭的引擎补 enabled=false，
    // 而 /config 直接遍历原始条目只判 enabled !== false，于是它列出一个
    // 其实永远不会被自动路由使用的引擎。
    const serve = readSource('src/serve.ts')
    const fn = serve.match(/function enabledEngines[\s\S]*?\n}/)?.[0] ?? ''
    expect(fn).not.toBe('')
    expect(fn).not.toContain('settings.enabled !== false')
  })
})

describe('hosts 写盘必须原子', () => {
  it('hosts.ts 不直接 writeFileSync 目标文件', () => {
    // 直写目标文件时，进程在写到一半被杀掉会留下半份 JSON，而 DSH / omp /
    // Claude Code 都会去读这份文件。decideWrite 只做了备份，没有让写入本身
    // 成为一次替换。
    const hosts = readSource('src/hosts.ts')
    const direct = [...hosts.matchAll(/fs\.writeFileSync\((file|target), /g)].map((m) => m[0])
    expect(direct).toEqual([])
  })
})