import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeOmpExtension, syncOmp } from './hosts.ts'
import { setConfigValue } from './config.ts'
import { tempConfigPath, tempDir, withTempHome } from './testing/helpers.ts'

const { fsFault } = vi.hoisted(() => ({
  fsFault: { renameTarget: '', renameReplacement: '', unlinkCode: '' },
}))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    renameSync(from: unknown, to: unknown) {
      actual.renameSync(from as never, to as never)
      if (fsFault.renameTarget !== '' && String(to) === fsFault.renameTarget) {
        actual.writeFileSync(fsFault.renameTarget, fsFault.renameReplacement)
      }
    },
    unlinkSync(target: unknown) {
      if (fsFault.unlinkCode !== '' && String(target).endsWith('searchfuse.ts')) {
        throw Object.assign(new Error('EBUSY'), { code: fsFault.unlinkCode })
      }
      return actual.unlinkSync(target as never)
    },
  }
})
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    renameSync(from: unknown, to: unknown) {
      actual.renameSync(from as never, to as never)
      if (fsFault.renameTarget !== '' && String(to) === fsFault.renameTarget) {
        actual.writeFileSync(fsFault.renameTarget, fsFault.renameReplacement)
      }
    },
    unlinkSync(target: unknown) {
      if (fsFault.unlinkCode !== '' && String(target).endsWith('searchfuse.ts')) {
        throw Object.assign(new Error('EBUSY'), { code: fsFault.unlinkCode })
      }
      return actual.unlinkSync(target as never)
    },
  }
})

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
    //
    // 断言真正的表达式而不是裸 'size'：函数里的注释就写着 mtimeMs + size，
    // 把实现改回只比 mtimeMs、注释保留，裸 'size' 依然命中，这条门禁就是假绿。
    const host = readSource('dsh/index.ts')
    const fn = host.match(/function watchModsearchConfigFile[\s\S]*?\n}/)?.[0] ?? ''
    expect(fn).not.toBe('')
    expect(fn).toContain('${stat.mtimeMs}:${stat.size}')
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
    // 代次号与清空必须成对出现：在飞的探测回来时靠代次发现自己已过期，
    // 否则它会在卸载之后把结果写回缓存。
    const host = readSource('dsh/index.ts')
    const block =
      host.match(/ctx\.effect\(\(\) => \(\) => \{[\s\S]*?\}, 'modsearch: readiness cache'\)/)?.[0] ?? ''
    expect(block).not.toBe('')
    expect(block).toContain('readinessEpoch += 1')
    expect(block).toContain('readinessCache = null')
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

  it('临时文件写不进去时目标文件一个字节都不变', () => {
    // 上一条按变量名扫正则：把 `file` 改名成 `destination`、或换一个 fs API，
    // 它就静默失守了。真正的契约是行为：写入失败时目标保持原样。
    // 做法是占住 writeAtomic 将要用的临时路径（固定 Date.now/Math.random
    // 让它可预测），写入必然失败；若实现退化成直写目标，这里就会看到内容已被改掉。
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'searchfuse-atomic-'))
    try {
      const target = path.join(dir, 'config.yml')
      const original = 'modelRoles:\n  web: web/searxng\n'
      fs.writeFileSync(target, original, 'utf-8')

      const now = 1_700_000_000_000
      const random = 0.5
      const tmp = path.join(
        dir,
        `.config.yml.${process.pid}.${now}.${random.toString(36).slice(2)}.tmp`,
      )
      // 同名目录占位：writeFileSync 打开它必然失败（EISDIR/EPERM）。
      fs.mkdirSync(tmp)

      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now)
      const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(random)
      try {
        expect(() => syncOmp(undefined, target)).toThrow()
      } finally {
        nowSpy.mockRestore()
        randomSpy.mockRestore()
      }

      expect(fs.readFileSync(target, 'utf-8')).toBe(original)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('写入回读与卸载错误的真实行为', () => {
  afterEach(() => {
    fsFault.renameTarget = ''
    fsFault.renameReplacement = ''
    fsFault.unlinkCode = ''
  })

  it('setConfigValue 写入后回读不一致时抛错，不假装保存成功', () => {
    const p = tempConfigPath()
    fs.writeFileSync(p, JSON.stringify({ engine: 'exa' }))
    fsFault.renameTarget = p
    fsFault.renameReplacement = '{"engine":"STALE-CORRUPTED"}'
    expect(() => setConfigValue('engine', 'firecrawl', p)).toThrow(
      /read-back|Write verification|回读/i,
    )
    expect(fs.readFileSync(p, 'utf-8')).toBe('{"engine":"STALE-CORRUPTED"}')
  })

  it('hosts.writeAtomic 写入后回读不一致时抛错，不返回 changed:true', () => {
    const file = path.join(tempDir('sf-readback-'), 'config.yml')
    fs.writeFileSync(file, 'searxng:\n  endpoint: http://old\n')
    fsFault.renameTarget = file
    fsFault.renameReplacement = '# STALE-CORRUPTED\n'
    expect(() =>
      syncOmp(
        { endpoint: 'http://127.0.0.1:9', token: 'dummy', webRole: 'web/searxng' },
        file,
      ),
    ).toThrow(/read-back|Write verification|回读/i)
    expect(fs.readFileSync(file, 'utf-8')).toBe('# STALE-CORRUPTED\n')
  })

  it('removeOmpExtension 只把 ENOENT 当没有可删，其它错误原样抛出', () => {
    const { restore } = withTempHome()
    try {
      fsFault.unlinkCode = 'EACCES'
      expect(() => removeOmpExtension()).toThrow(/EBUSY/)
      fsFault.unlinkCode = 'ENOENT'
      expect(removeOmpExtension()).toBe(false)
    } finally {
      restore()
    }
  })
})
