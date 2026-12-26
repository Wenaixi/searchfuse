import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { createRequire } from 'module';
import { Context } from '@deepseek-ai/cordis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SEARCH_RESULT_SCHEMA } from './schema.ts';
import { aggregateMode, exposeOf, type ModsearchConfig } from './config.ts';
import { enginesForRole } from './providers/index.ts';
import { identityOf } from './serveIdentity.ts';
import { listenOnSafePort } from './testing/helpers.ts';
// 预热迁移视图模块：引擎工具的初始注册改为异步迁移后，测试在应用插件后
// 刷几轮微任务即可看到注册结果（不依赖会被 fake timers 拦下的计时器）。
import '../dist/config-view.js';

async function flushAsyncReload(): Promise<void> {
  for (let round = 0; round < 16; round += 1) {
    await Promise.resolve();
  }
}

// 创建 symlink 需要平台能力：Windows 未开开发者模式、且非管理员时必然 EPERM。
// 这个差异必须显式建模，否则该用例在 Windows 上硬失败、只在能建链接的环境里
// 才真正执行。探测在临时目录里做一次，用完即删，不影响任何用例。
const CAN_SYMLINK = (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modsearch-symlink-probe-'));
  try {
    const target = path.join(dir, 'target');
    fs.writeFileSync(target, '');
    fs.symlinkSync(target, path.join(dir, 'link'));
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})();

const SEARCH_SCHEMA_PATH = new URL('../dsh/search-schema.json', import.meta.url);

/**
 * 判一次版本区间的取真值函数。
 *
 * 宿主判定兼容性用的是 `semver.satisfies(runtime, range, { includePrerelease: true })`，
 * 所以「这条区间放不放行 0.3.0-alpha.1」必须用同一个函数问，不能靠读字符串。
 * semver 是 devDependency（另外也尝试全局 DSH 自带的那份）；**找不到就直接抛错**，
 * 不再静默回退到下面那份内联实现：复制品只能自证，一旦与真 semver 漂移，
 * 兼容性用例会全绿而实际判定已经错了。
 */
const satisfiesRange: (version: string, range: string) => boolean = (() => {
  const resolve = createRequire(import.meta.url);
  const candidates = [
    'semver',
    path.join(process.env.APPDATA ?? '', 'npm/node_modules/@deepseek-ai/dsh/node_modules/semver'),
    path.join(process.execPath, '..', '..', 'node_modules/@deepseek-ai/dsh/node_modules/semver'),
    '/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/semver',
  ];
  for (const candidate of candidates) {
    try {
      const semver = resolve(candidate) as {
        satisfies: (v: string, r: string, o?: { includePrerelease?: boolean }) => boolean;
      };
      if (typeof semver.satisfies === 'function') {
        return (version, range) => semver.satisfies(version, range, { includePrerelease: true });
      }
    } catch {
      // 换下一份
    }
  }
  throw new Error(
    'semver is unavailable: run `pnpm install` (it is a devDependency) so compatibility checks use the real implementation',
  );
})();

/**
 * 找到并加载宿主的兼容性判定函数 `evaluatePluginCompatibility`。
 *
 * 这是宿主装插件时真正用的那一段代码（`dsh-app-boot`），比任何自写的
 * semver 判断都贴近事实。找不到（CI、干净机器、桌面版）返回 null，
 * 调用方据此跳过，而不是假装验过。
 */
async function loadHostCompatGate(): Promise<{
  evaluatePluginCompatibility: (
    manifest: unknown,
    exemptions?: Record<string, unknown>,
    runtimeVersion?: string,
  ) => unknown;
} | null> {
  // 显式指定宿主 dsh-app-boot 入口（验收/隔离环境用；优先于全局安装探测）。
  const fromEnv = process.env.DSH_APP_BOOT;
  if (fromEnv && fs.existsSync(fromEnv)) {
    try {
      const mod = (await import(new URL('file:///' + fromEnv.split('\\').join('/')).href)) as {
        evaluatePluginCompatibility?: unknown;
      };
      if (typeof mod.evaluatePluginCompatibility === 'function') {
        return mod as { evaluatePluginCompatibility: () => unknown };
      }
    } catch {
      // 环境入口加载失败时继续探测常规安装位置
    }
  }
  const roots = [
    path.join(process.env.APPDATA ?? '', 'npm/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai'),
    '/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai',
    '/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai',
  ];
  for (const root of roots) {
    const entry = path.join(root, 'dsh-app-boot', 'lib', 'index.js');
    if (!fs.existsSync(entry)) continue;
    try {
      const mod = (await import(new URL(`file:///${entry.replace(/\\/g, '/')}`).href)) as {
        evaluatePluginCompatibility?: unknown;
      };
      if (typeof mod.evaluatePluginCompatibility === 'function') {
        return mod as { evaluatePluginCompatibility: () => unknown };
      }
    } catch {
      // 换下一处
    }
  }
  return null;
}

interface ParsedVersion {
  main: number[];
  pre: string[];
}

function parseVersion(text: string): ParsedVersion {
  const body = text.trim().replace(/^[v=]/, '');
  const dash = body.indexOf('-');
  const main = dash === -1 ? body : body.slice(0, dash);
  const pre = dash === -1 ? '' : body.slice(dash + 1);
  return { main: main.split('.').map(Number), pre: pre === '' ? [] : pre.split('.') };
}

/** semver 的比较规则：主版本逐位比，然后「有预发布 < 无预发布」，再比标识。 */
function compareVersions(left: string, right: string): number {
  const a = parseVersion(left);
  const b = parseVersion(right);
  for (let i = 0; i < 3; i += 1) {
    const diff = (a.main[i] ?? 0) - (b.main[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  if (a.pre.length === 0 && b.pre.length === 0) return 0;
  if (a.pre.length === 0) return 1;
  if (b.pre.length === 0) return -1;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i += 1) {
    const p = a.pre[i];
    const q = b.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pNumeric = /^\d+$/.test(p);
    const qNumeric = /^\d+$/.test(q);
    if (pNumeric && qNumeric) {
      const diff = Number(p) - Number(q);
      if (diff !== 0) return diff < 0 ? -1 : 1;
      continue;
    }
    // 数字标识低于字符串标识
    if (pNumeric) return -1;
    if (qNumeric) return 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

function inlineSatisfies(version: string, range: string, includePrerelease: boolean): boolean {
  const comparators = range.trim().split(/\s+/).filter(Boolean);
  if (!includePrerelease) {
    // 未开 includePrerelease 时，预发布版本只有在同主版本的比较符带着预发布时才放行
    const parsed = parseVersion(version);
    if (parsed.pre.length > 0) {
      const sameTuple = comparators.some((comparator) => {
        const operand = parseVersion(comparator.replace(/^[<>=]+/, ''));
        return (
          operand.pre.length > 0 &&
          operand.main.every((part, index) => part === (parsed.main[index] ?? 0))
        );
      });
      if (!sameTuple) return false;
    }
  }
  for (const comparator of comparators) {
    const operator = comparator.match(/^[<>=]+/)?.[0] ?? '=';
    const operand = comparator.slice(operator.length);
    const order = compareVersions(version, operand);
    const ok =
      (operator === '>' && order > 0) ||
      (operator === '>=' && order >= 0) ||
      (operator === '<' && order < 0) ||
      (operator === '<=' && order <= 0) ||
      (operator === '=' && order === 0);
    if (!ok) return false;
  }
  return true;
}

describe('dsh plugin bundle', () => {
  it('ships the search output schema in lockstep with the source of truth', () => {
    // dsh/index.js cannot import the TS source, so it carries a JSON copy;
    // this is the lockstep check that keeps the copy honest.
    const search = JSON.parse(fs.readFileSync(SEARCH_SCHEMA_PATH, 'utf-8'));
    expect(search.properties.summary).toEqual(SEARCH_RESULT_SCHEMA.properties.summary);
    expect(search.properties.items).toEqual(SEARCH_RESULT_SCHEMA.properties.items);
    expect(search.properties.uncertainty).toEqual(SEARCH_RESULT_SCHEMA.properties.uncertainty);
    expect(search.required).toEqual(
      expect.arrayContaining([...SEARCH_RESULT_SCHEMA.required, 'status', 'source']),
    );
  });

  it('keeps the card engine list in lockstep across the host and browser halves', () => {
    // dsh/index.js and dsh/client.js each carry their own copy of the engine
    // list: the browser half is a hand-written bundle that cannot import the
    // TypeScript source, so the duplication is structural rather than an
    // oversight. Nothing else guards it, and a new engine added to one half
    // only would show up in the card as an engine the host then refuses, or
    // as an engine the host accepts that the card never offers.
    const host = fs.readFileSync(new URL('../dsh/index.js', import.meta.url), 'utf-8');
    const client = fs.readFileSync(new URL('../dsh/client.js', import.meta.url), 'utf-8');
    const listFrom = (source: string, constant: string): string[] => {
      // The host half is a module using `const`; the browser half is a
      // hand-written bundle using `var`, so the pattern accepts both.
      const match = source.match(new RegExp(`(?:const|var) ${constant} = \\[([^\\]]+)\\]`));
      if (!match?.[1]) throw new Error(`${constant} not found`);
      return [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1] as string);
    };
    expect(listFrom(client, 'ENGINES')).toEqual(listFrom(host, 'CARD_ENGINES'));
  });

  it('keeps the registered engines in lockstep with the card list', () => {
    // A registered engine the card does not offer is unconfigurable from the
    // web UI; a card entry with no registration is a row that cannot work.
    const host = fs.readFileSync(new URL('../dsh/index.js', import.meta.url), 'utf-8');
    const card = host.match(/const CARD_ENGINES = \[([^\]]+)\]/)?.[1] ?? '';
    const offered = [...card.matchAll(/'([^']+)'/g)].map((m) => m[1] as string);
    // 只约束参与搜索的引擎：卡片上是密钥、二进制、端点这些搜索侧的设置。
    // 纯抓页引擎（native）没有任何可配置项——它内置、免密钥、无端点——
    // 在卡片上加一行空设置只会让用户以为那里有什么可调。native 是纯抓页
    // 引擎，不在 CARD_ENGINES 里，也不在 enginesForRole('search') 的返回里，
    // 所以两个方向都应当成立，不会被这条断言误伤。
    const registered = enginesForRole('search').map((engine) => engine.name);
    expect(registered.filter((name) => !offered.includes(name))).toEqual([]);
    expect(offered.filter((name) => !registered.includes(name))).toEqual([]);
  });

  it('keeps the default-off engine list in lockstep with the host half', () => {
    // 「默认不激活、但界面上可以打开」这条规则住在 src/config.ts 的
    // OFF_UNLESS_ENABLED，而宿主那半带着一份副本（它不能 import TypeScript
    // 源码）。副本漂移时卡片会显示一种状态而宿主执行另一种，用户看不到报错，
    // 只会发现「我明明打开过它」。
    const source = fs.readFileSync(new URL('./config.ts', import.meta.url), 'utf-8');
    const host = fs.readFileSync(new URL('../dsh/index.js', import.meta.url), 'utf-8');
    const block = source.match(/OFF_UNLESS_ENABLED[^=]*=\s*\{([^}]*)\}/s)?.[1] ?? '';
    // 键可能带引号（`'antigravity-cli'`）也可能不带（`youcom`），两种都要抓：
    // 只抓裸键名会静默漏掉带引号的那部分，于是断言比它看起来的更弱。
    const fromSource = [...block.matchAll(/['"]?([A-Za-z0-9_-]+)['"]?\s*:/g)].map((m) => m[1]);
    const listFrom = (text: string, name: string): string[] => {
      const m = text.match(new RegExp(`(?:const|var) ${name} = \\[([^\\]]+)\\]`));
      if (!m?.[1]) throw new Error(`${name} not found`);
      return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1] as string);
    };
    expect(fromSource.length).toBeGreaterThan(0);
    expect(listFrom(host, 'DEFAULT_OFF_ENGINES')).toEqual(fromSource);
  });

  it('starts the serve process with process.execPath and the child env', () => {
    // 同一个文件里有两条拉起子进程的路径：doctor 用 process.execPath +
    // childEnv()，而 serve --ensure 曾经用裸字符串 'node'、不传 env。在
    // Electron 桌面宿主里，宿主跑 Node 代码靠的是 ELECTRON_RUN_AS_NODE +
    // its own executable，而不是「PATH 上恰好有个 node」；裸 'node' 于是
    // 把「用哪个运行时」交给了一个宿主不保证存在的环境变量。
    //
    // 这条守的是「两处用同一套契约」，不是「桌面版必然起不来」——后者需要
    // 在桌面实例里取证，本仓测试给不出。
    const host = fs.readFileSync(new URL('../dsh/index.js', import.meta.url), 'utf-8');
    const call = host.match(/spawnHidden\(([^,]+), \[cliPath, 'serve', '--ensure'\]/);
    expect(call, 'serve --ensure 的 spawn 调用没找到').not.toBeNull();
    expect(call?.[1]?.trim()).toBe('process.execPath');
    // env 必须显式给出 childEnv()：spawnHidden 只补 windowsHide，不碰 env。
    const options = host.match(/spawnHidden\(process\.execPath, \[cliPath, 'serve', '--ensure'\], ({[\s\S]*?})\);/);
    expect(options?.[1] ?? '').toContain('env: childEnv()');
  });

  it('wires the bundle manifest to the patch and the patch to the plugin', () => {
    const pkg = JSON.parse(
      fs.readFileSync(new URL('../package.json', import.meta.url), 'utf-8'),
    ) as {
      dsh?: {
        bundle?: { patch?: string };
        client?: { inject?: string[]; platform?: string };
      };
      exports?: Record<string, string>;
      files?: string[];
    };
    expect(pkg.dsh?.bundle?.patch).toBe('./cordis.patch.yml');
    // The browser half rides the same manifest: without `dsh.client` the host
    // never loads dsh/client.js and the settings card silently never exists.
    // inject 必须列出浏览器半边 require 的每一个包。空数组曾让
    // `@deepseek-ai/dsh-client-ui-primitives` 落在宿主的模块表之外，
    // require 抛错、整张设置卡片静默消失。test/client-manifest.test.ts
    // 守同一件事，这里守住「声明本身还在」。
    expect(pkg.dsh?.client).toEqual({
      inject: ['@deepseek-ai/dsh-client-ui-primitives'],
      platform: 'web',
    });
    // immediately 只留给 stage-one 预取基础设施（宿主 packages/client/AGENTS.md）；
    // 设置卡片不是预取基础设施，声明它只会白占第一批预取。
    expect(Object.hasOwn(pkg.dsh?.client ?? {}, 'immediately')).toBe(false);
    expect(pkg.exports?.['.']).toBe('./dsh/index.js');
    expect(pkg.exports?.['./dsh']).toBe('./dsh/index.js');
    expect(pkg.exports?.['./client']).toBe('./dsh/client.js');
    // `files` 必须能把 dsh 目录下的编译产物带进包。写成 `dsh` 或
    // `dsh/*.js` 都算数：后者把 TypeScript 源码留在仓库里，只发 .js。
    // 这里断言的是「有覆盖 dsh 的条目」，不是某个具体写法。
    expect((pkg.files ?? []).some((entry) => entry === 'dsh' || entry.startsWith('dsh/'))).toBe(true);
    expect(pkg.files).toContain('cordis.patch.yml');
    const patch = fs.readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf-8');
    expect(patch).toContain("name: '@wenaixi/searchfuse'");
    expect(patch).toContain('searchProvider: modsearch');

    // engines.dsh 统一为 `>=0.4.0-alpha.1 <=0.4.99`：下界带实测到的最低版本
    // `0.4.0-alpha.1`，因为字面 `>=0.4.0` 在 includePrerelease 判定下会拒掉
    // 当前发布的 0.4.0-alpha.1（已实测）；上界 `<=0.4.99` 把支持域收在 0.4 线内，
    // 拒绝旧 0.3 线与 0.5.0 起版本。旧写法的教训：`<=0.2.3-alpha.4`（正好等于当时
    // 版本）在宿主发 alpha.5 时静默跳过插件；`<0.3.0-0` 在 semver 里把
    // `0.3.0-alpha.1` 判成不兼容；裸版本号只认那一个点。
    const range = (pkg as { engines?: { dsh?: string } }).engines?.dsh ?? '';
    expect(range).toMatch(/^>=0\.4\.0-alpha\.1\s+<=0\.4\.99$/);
    // 旧写法回归都要拦住：旧 0.3 区间、丢预发布后缀的下界与裸版本号单点。
    expect(range).not.toMatch(/>=0\.3\.0-0/);
    expect(range).not.toMatch(/<0\.4\.0-0/);
    expect(range).not.toMatch(/<=0\.3\.99/);
  });

  it('accepts the whole 0.4.0 line and rejects old 0.3 or anything above 0.4.99', () => {
    // 这条不是读字符串，而是拿真实 semver 判定（与宿主同源、带 includePrerelease）。
    // 把区间改回旧 0.3 线时，0.4.0-alpha.1/0.4.0 的放行断言与旧版本的拒绝断言
    // 都会变红——这正是 restore-old-behavior 检验（可失败检验）要看到的那一幕。
    const pkg = JSON.parse(
      fs.readFileSync(new URL('../package.json', import.meta.url), 'utf-8'),
    ) as { engines?: { dsh?: string } };
    const range = pkg.engines?.dsh ?? '';
    // 正向：0.4.0 整条预发布线与正式版都放行，最高到 0.4.99。
    for (const version of ['0.4.0-alpha.1', '0.4.0-alpha.2', '0.4.0-rc.1', '0.4.0', '0.4.99']) {
      expect(satisfiesRange(version, range), `${range} 必须放行 ${version}`).toBe(true);
    }
    // 反向：旧 0.3 线、低于 0.4.0-alpha.1 的预发布与 0.4.99 之上的一切都必须停住。
    for (const version of ['0.3.0-alpha.1', '0.3.0-rc.4', '0.3.0-rc.5', '0.3.0', '0.3.99', '0.4.0-0', '0.5.0-alpha.1', '0.5.0']) {
      expect(satisfiesRange(version, range), `${range} 必须拦住 ${version}`).toBe(false);
    }
  });

  it('inlineSatisfies 与真实 semver 在版本 × 区间表上逐格一致', () => {
    // inlineSatisfies 已不再作为运行时回退，但它仍是一份手写复制品：
    // 保留它就等于保留漂移风险。这里拿真 semver（includePrerelease）
    // 逐格对照，任何一格不同都说明这份复制品已经不能代表宿主判定。
    // 可失败检验：把预发布比较写错（例如把「有预发布 < 无预发布」反过来），
    // 0.3.0-alpha.1 与 0.3.0 那一列立刻不一致。
    const versions = [
      '0.2.2-rc.1',
      '0.2.2-rc.5',
      '0.2.3-alpha.4',
      '0.3.0-alpha.1',
      '0.3.0-alpha.2',
      '0.3.0-rc.1',
      '0.3.0-rc.2',
      '0.3.0',
      '0.3.1-alpha.1',
      '0.3.99',
      '0.3.100',
      '0.4.0-0',
      '0.4.0-alpha.1',
      '0.4.0-alpha.2',
      '0.4.0-rc.1',
      '0.4.0',
      '0.4.99',
      '0.5.0-alpha.1',
      '0.5.0',
      '1.0.0',
    ];
    const ranges = [
      '>=0.4.0-alpha.1 <=0.4.99',
      '>=0.4.0 <=0.4.99',
      '>=0.3.0-0 <=0.3.99',
      '>=0.2.2-rc.1 <=0.3.0-rc.3',
      '<0.3.0',
      '>=0.3.0',
      '0.3.0-rc.1',
      '>=0.3.0-alpha.1 <0.4.0',
    ];
    for (const range of ranges) {
      for (const version of versions) {
        expect(
          inlineSatisfies(version, range, true),
          `inlineSatisfies(${version}, ${range}) 与真实 semver 不一致`,
        ).toBe(satisfiesRange(version, range));
      }
    }
  });

  it('agrees with the host compatibility gate when a dsh install is present', async (ctx) => {
    // 上面那条用的是「与宿主同源的 semver 语义」。这条更硬一层：直接 import
    // 宿主自己的 evaluatePluginCompatibility，拿它的判据问同一个 manifest。
    // 两者一致才说明我们对上界的理解就是宿主的理解，而不是碰巧等价。
    // 找不到宿主安装时如实标记 skipped——CI 里没有全局 dsh 是常态，
    // 但「一条断言都没跑」不该在报告里显示为通过。
    const boot = await loadHostCompatGate();
    if (boot === null) {
      ctx.skip('没有 dsh 安装，宿主兼容性判定无法验证（CI 常态）');
      return;
    }
    const pkg = JSON.parse(
      fs.readFileSync(new URL('../package.json', import.meta.url), 'utf-8'),
    ) as { name: string; version: string; engines?: Record<string, string> };
    const manifest = { name: pkg.name, version: pkg.version, engines: pkg.engines };
    const verdicts: Array<[string, boolean]> = [
      ['0.4.0-alpha.1', true],
      ['0.4.0-alpha.2', true],
      ['0.4.0-rc.1', true],
      ['0.4.0', true],
      ['0.4.99', true],
      ['0.3.0-alpha.1', false],
      ['0.3.0-rc.4', false],
      ['0.3.0-rc.5', false],
      ['0.3.0', false],
      ['0.3.99', false],
      ['0.4.0-0', false],
      ['0.5.0-alpha.1', false],
      ['0.5.0', false],
    ];
    for (const [version, accepted] of verdicts) {
      const issue = boot.evaluatePluginCompatibility(manifest, {}, version);
      expect(issue === null || issue === undefined, `宿主在 ${version} 上的判定应${accepted ? '接受' : '拒绝'}本插件`).toBe(
        accepted,
      );
    }
  });

  it('keeps every key of the base web row when repointing search (#43)', () => {
    // A patch row replaces the target row's whole config. dsh-base ships the
    // web row as `searchProvider: deepseek-official` + `fetchProvider: http`,
    // so dropping fetchProvider leaves two usable fetch backends once the host
    // also registers deepseek-fetch-api, and web_fetch fails as ambiguous.
    const patch = fs.readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf-8');
    const webRow = /^- id: web\n {2}config:\n((?: {4}\S.*\n)+)/m.exec(patch);
    expect(webRow).not.toBeNull();
    const config = Object.fromEntries(
      webRow![1]
        .trim()
        .split('\n')
        .map((line) => line.trim().split(/:\s*/)),
    );
    expect(config).toEqual({ searchProvider: 'modsearch', fetchProvider: 'searchfuse' });
  });

  it('defaults web_fetch to searchfuse so the host native provider is not the one in use', () => {
    // 「默认替代」的落地动作就是这一行：patch 把 fetchProvider 指向我们。
    // 少了它，宿主原生的 http 与我们的 provider 同时在表里，未配 id 时
    // 宿主按 available() 选，谁被选中全看注册顺序——这正是要靠 patch 消灭的
    // 不确定性。这条用例是最廉价的可失败检验：把 patch 改回 http 就变红。
    const patch = fs.readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf-8');
    // 只看 web 行的配置块，不看注释：注释里提到宿主默认的 `http` 是解释，
    // 不是配置，扫全文会把解释当成回归。
    const webRow = /^- id: web\n {2}config:\n((?: {4}\S.*\n)+)/m.exec(patch);
    expect(webRow).not.toBeNull();
    expect(webRow![1]).toContain('fetchProvider: searchfuse');
    expect(webRow![1]).not.toContain('fetchProvider: http');
  });
});

interface RegisteredTool {
  name: string;
  /** 工具与执行目标机器的关系；省略等于只允许本地宿主。 */
  host?: string;
  parameters: unknown;
  output: {
    schema: unknown;
    render: (args: unknown, value: never) => Array<{ type: string; text: string }>;
    presentationMeta?: (args: unknown, value: never) => { sources: unknown[] };
  };
  presentResult?: (
    args: unknown,
    result: { content: unknown[]; isError: boolean; meta?: { sources: unknown[] } },
  ) => { card: string; kind: string; sources: unknown[] } | undefined;
  execute: (args: unknown, exec: { signal?: AbortSignal }) => Promise<Record<string, unknown>>;
}

interface RegisteredProvider {
  id: string;
  title?: string;
  available: () => boolean;
  search: (
    request: { query: string; maxResults?: number },
    signal?: AbortSignal,
  ) => Promise<{ content: string; sources: Array<Record<string, unknown>>; truncated: boolean }>;
}

async function load(config?: Record<string, unknown>) {
  // dsh/index.js 是 tsc 从 index.ts 编译出来的产物，类型就在同目录，
  // 所以这里不需要再压制任何东西。
  const plugin = (await import('../dsh/index.js')) as {
    apply: (ctx: unknown, config?: Record<string, unknown>) => void;
  };
  const tools = new Map<string, RegisteredTool>();
  const providers: RegisteredProvider[] = [];
  const fetchProviders: RegisteredProvider[] = [];
  const web = {
    registerSearchProvider: (provider: RegisteredProvider) => {
      providers.push(provider);
      return () => {
        const index = providers.indexOf(provider);
        if (index >= 0) providers.splice(index, 1);
      };
    },
    registerFetchProvider: (provider: RegisteredProvider) => {
      fetchProviders.push(provider);
      return () => {
        const index = fetchProviders.indexOf(provider);
        if (index >= 0) fetchProviders.splice(index, 1);
      };
    },
  };
  const ctx = {
    tools: {
      register: (definition: RegisteredTool) => {
        tools.set(definition.name, definition);
      },
    },
    web,
    // 0.4 宿主：web provider 注册必须挂在 ctx.inject(['web']) 的子作用域上。
    // 假宿主复现 scoped inject 与子作用域 effect，而不是只给一个裸 web。
    inject: (deps: string[], run: (scope: unknown) => void) => {
      if (deps.includes('web')) {
        run({
          web,
          effect: (execute: () => () => void) => execute(),
        });
      }
      return { dispose: () => {} };
    },
    // 真 cordis ctx 一定带 effect（是基础 API，不是可选服务）。
    // 插件用 ctx.effect 持有注册句柄，假宿主也必须提供，
    // 否则测试会在一个真实环境里不存在的形状上失败。
    effect: (execute: () => () => void) => execute(),
  };
  // 默认关掉 MCP：注册链路会去连真实的 context7/grep 默认端点，单元测试
  // 不该打真网络。要测 MCP 的用例显式传 mcp: true 并自己指一个本地服务。
  plugin.apply(ctx as never, { mcp: false, ...config });
  await flushAsyncReload();
  return { tools, providers, fetchProviders };
}

/** The named registered tool, or a loud failure when registration skipped it. */
function toolNamed(tools: Map<string, RegisteredTool>, name: string): RegisteredTool {
  const definition = tools.get(name);
  if (!definition) {
    throw new Error(`tool ${name} was not registered`);
  }
  return definition;
}

const created: string[] = [];
const originalElectronRunAsNode = process.env.ELECTRON_RUN_AS_NODE;
// 真实家目录的快照：多个用例会把 USERPROFILE 指向临时目录（插件按
// homedir() 找 runtime.json），所以每个用例结束时必须还原到这一份，而不是
// 「上一个用例碰巧留下的值」。
const INITIAL_HOME = process.env.USERPROFILE;

afterEach(async () => {
  if (stubServer !== undefined) {
    const server = stubServer;
    stubServer = undefined;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  stubServe = undefined;
  if (INITIAL_HOME === undefined) {
    delete process.env.USERPROFILE;
  } else {
    process.env.USERPROFILE = INITIAL_HOME;
  }
  originalUserProfile = undefined;
  if (originalHomeEnv === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = originalHomeEnv;
  }
  originalHomeEnv = undefined;
  delete process.env.MODSEARCH_DSH_CLI;
  if (originalElectronRunAsNode === undefined) {
    delete process.env.ELECTRON_RUN_AS_NODE;
  } else {
    process.env.ELECTRON_RUN_AS_NODE = originalElectronRunAsNode;
  }
  Reflect.deleteProperty(process.versions, 'electron');
  while (created.length > 0) {
    fs.rmSync(created.pop() as string, { recursive: true, force: true });
  }
});

/**
 * 起一个桩 HTTP 服务，并把它的端口与 token 写进临时 HOME 的 runtime.json。
 *
 * 插件现在走 `HTTP -> 唤醒 -> 重试` 的两级路径（曾经还有第三级「搜完就
 * spawn 一个一次性 kernel」，已移除），所以验证点从「CLI 的 stdout」挪到了
 * 「服务端的响应」。这个桩服务记录收到的每个请求，测试据此断言参数转发。
 */
interface StubServe {
  /** 插件会发到这个端口；未定义表示 runtime.json 刻意缺失。 */
  requests: Array<{ path: string; params: URLSearchParams; authorization: string | undefined }>;
  /** 改动下一次响应的行为。默认按已登记的响应表作答。 */
  respond: (status: number, body: string) => void;
  /** 业务端点（非 /identity）的应答延迟；用来制造「服务端还在跑」。 */
  setDelay: (ms: number) => void;
}

let stubServe: StubServe | undefined;
let stubServer: import('http').Server | undefined;
let originalUserProfile: string | undefined;
let originalHomeEnv: string | undefined;

/** 起桩服务并让插件指向它；测试只需要给一份响应。 */
async function serveWith(
  status: number,
  body: unknown,
  options: { delayMs?: number } = {},
): Promise<StubServe> {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  const stub = startStubServe({ path: '/v1/search', status, body: payload, delayMs: options.delayMs });
  stubServe = stub;
  await pointPluginAtStub();
  return stub;
}

/**
 * 服务身份指纹，与 dsh/index.js、src/serveIdentity.ts、claude 三处逐字一致：
 * sha256(realpathSync(stateDir).toLowerCase()).slice(0, 8)。
 *
 * 桩服务必须答得出这个指纹，否则 `locateServeRuntime()` 的文件分支会判定
 * 「端口被别的程序接手」而跳过 runtime.json——于是服务明明活着，插件却报
 * 不可达。这个缺陷在 2026-12 的指纹加固之后才暴露：加固本身是对的，桩没跟上。
 */
function identityFingerprintOfHome(home: string): string {
  const stateDir = path.join(home, '.searchfuse');
  let resolved: string;
  try {
    resolved = fs.realpathSync(stateDir);
  } catch {
    resolved = path.resolve(stateDir);
  }
  return crypto.createHash('sha256').update(resolved.toLowerCase()).digest('hex').slice(0, 8);
}

function startStubServe(endpoint: {
  path: string;
  status: number;
  body: string;
  delayMs?: number;
}): StubServe {
  const requests: StubServe['requests'] = [];
  const state = { status: endpoint.status, body: endpoint.body, delayMs: endpoint.delayMs ?? 0 };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    requests.push({
      path: url.pathname,
      params: url.searchParams,
      authorization: req.headers.authorization as string | undefined,
    });
    // 指纹端点是定位链的第一道关：`locateServeRuntime()` 先问服务「你是谁」，
    // 只有答出的指纹与当前 HOME 一致才认 runtime.json 里的地址。
    if (url.pathname === '/identity') {
      const home = process.env.USERPROFILE ?? process.env.HOME ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ fingerprint: identityFingerprintOfHome(home) }));
      return;
    }
    const answer = () => {
      // 客户端可能已经在延迟期间中止了：对着一个已销毁的响应写会抛。
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(state.status, { 'content-type': 'application/json' });
      res.end(state.body);
    };
    if (state.delayMs > 0) {
      setTimeout(answer, state.delayMs);
      return;
    }
    answer();
  });
  const stub: StubServe = {
    requests,
    respond: (status: number, body: string) => {
      state.status = status;
      state.body = body;
    },
    setDelay: (ms: number) => {
      state.delayMs = ms;
    },
  };
  stubServer = server;
  return stub;
}

/** 把桩服务的地址写进临时 HOME，让插件读得到。 */
async function pointPluginAtStub(): Promise<void> {
  const port = await listenOnSafePort(stubServer!);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'modsearch-dsh-home-'));
  created.push(home);
  fs.mkdirSync(path.join(home, '.searchfuse'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.searchfuse', 'runtime.json'),
    JSON.stringify({ port, token: 'test-token' }),
  );
  // 两个都要设：`os.homedir()` 在 POSIX 上读 HOME、在 Windows 上读
  // USERPROFILE。只设 USERPROFILE 的话，ubuntu 上的 CI 会去读 runner 真实的
  // ~/.searchfuse/runtime.json——如果那台机器上恰好有服务在跑，测试就打真实
  // 网络，拿到 13 条真结果，而不是桩里的 'What the web says.'。
  // 这个缺陷在 windows 的 CI 上永远看不见。
  originalUserProfile = process.env.USERPROFILE;
  originalHomeEnv = process.env.HOME;
  process.env.USERPROFILE = home;
  process.env.HOME = home;
}

/** Point MODSEARCH_DSH_CLI at a node script whose stdout is this envelope. */
function fakeCli(body: string): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modsearch-dsh-cli-'));
  created.push(dir);
  const file = path.join(dir, 'cli.js');
  fs.writeFileSync(file, body);
  process.env.MODSEARCH_DSH_CLI = file;
}

function envelopeCli(entry: Record<string, unknown>): void {
  fakeCli(`console.log(JSON.stringify({ results: [${JSON.stringify(entry)}] }))`);
}

/** 轮询直到 check 为真或超时；返回最后一次判定。 */
async function waitFor(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return check();
}

/**
 * 一个最小的 MCP 服务端。
 *
 * 第一次 `initialize` 故意拖延 `delayMs` 再回答，模拟真实握手（最长可达
 * 数十秒）；之后的握手立刻应答。`tools/list` 永远公布 `advertised` 里的
 * 工具。用它才能制造出「注册还在飞、配置已经改了」的那个窗口。
 */
async function startDelayedMcpServer(options: {
  delayMs: number;
  advertised: string[];
}): Promise<{ url: string; close: () => Promise<void> }> {
  let delayedOnce = false;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      let message: { method?: string; id?: unknown } = {};
      try {
        message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        // 通知也可能不带正文。
      }
      const answer = (body: string, status = 200): void => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(body);
      };
      if (message.method === 'initialize') {
        const reply = () =>
          answer(
            JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              result: {
                protocolVersion: '2025-06-18',
                capabilities: {},
                serverInfo: { name: 'delayed', version: '1' },
              },
            }),
          );
        if (!delayedOnce) {
          delayedOnce = true;
          setTimeout(reply, options.delayMs);
          return;
        }
        reply();
        return;
      }
      if (message.method === 'notifications/initialized') {
        answer('', 202);
        return;
      }
      if (message.method === 'tools/list') {
        answer(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              tools: options.advertised.map((name) => ({ name, inputSchema: { type: 'object' } })),
            },
          }),
        );
        return;
      }
      answer('{}', 400);
    });
  });
  const port = await listenOnSafePort(server);
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: () =>
      new Promise<void>((done) => {
        // keep-alive 的客户端连接会让 close 一直等；测试要的是立刻收场。
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

const okSearchEntry = {
  source: 'web',
  requestedSource: 'web',
  engine: 'antigravity-cli',
  status: 'ok',
  warnings: [],
  attempts: [{ engine: 'antigravity-cli', ok: true, durationSeconds: 3 }],
  durationSeconds: 3,
  summary: 'What the web says.',
  items: [
    { title: 'A', url: 'https://a.example', snippet: 'sa', published_at: '2026-08-01' },
    { title: 'B', url: 'https://b.example', snippet: 'sb' },
    { title: 'junk-without-url', snippet: 'dropped' },
  ],
  uncertainty: ['dates approximate'],
};

describe('dsh web search provider', () => {
  it('reaches the service over HTTP instead of spawning a one-off kernel', async () => {
    // 三级回退已收敛成两级：HTTP -> 唤醒 -> 重试。这条用例钉住第一级就命中，
    // 也就是服务在跑时不会再起任何子进程。
    const stub = await serveWith(200, { results: [okSearchEntry] });
    const { providers } = await load();
    await expect(providers[0].search({ query: 'anything' })).resolves.toMatchObject({
      content: expect.stringContaining('What the web says.'),
    });
    // 不再断言「恰好 1 个请求」：服务的定位现在是两级——先探 /healthz 确认
    // runtime.json 指向的服务还活着，再发真正的查询。多出来的是这一步，
    // 它换来的能力是「文件消失后仍能把服务认回来」。要钉住的是「没有起
    // 子进程、只走 HTTP」，以及查询本身落在 /v1/search 上。
    const queries = stub.requests.filter((r) => r.path === '/v1/search');
    expect(queries).toHaveLength(1);
    expect(queries[0]!.params.get('q')).toBe('anything');
    expect(queries[0]!.authorization).toBe('Bearer test-token');
    // 每一发都是 HTTP，没有一次 spawn。`/identity` 是定位链的指纹校验，属正常
    // 的 HTTP 探测；它出现在请求记录里恰恰证明插件没有绕过服务去 spawn。
    expect(
      stub.requests.every(
        (r) => r.path === '/healthz' || r.path === '/v1/search' || r.path === '/identity',
      ),
    ).toBe(true);
  });

  it('maps the envelope to the seam result shape', async () => {
    const stub = await serveWith(200, { results: [okSearchEntry] });
    const { providers } = await load();
    expect(providers).toHaveLength(1);
    expect(providers[0].id).toBe('modsearch');
    expect(providers[0].title).toBe('SearchFuse');
    expect(providers[0].available()).toBe(true);
    const result = await providers[0].search({ query: 'anything', maxResults: 5 });
    expect(result.content).toContain('What the web says.');
    expect(result.content).toContain('Uncertain: dates approximate');
    expect(result.truncated).toBe(false);
    // Max results travels as a query parameter; junk without a URL is dropped
    // and published_at becomes the seam's camelCase.
    // 取 /v1/search 那一发而不是 requests[0]：定位服务时会先探 /healthz。
    expect(stub.requests.find((r) => r.path === '/v1/search')!.params.get('max')).toBe('5');
    expect(result.sources).toEqual([
      { title: 'A', url: 'https://a.example', snippet: 'sa', publishedAt: '2026-08-01' },
      { title: 'B', url: 'https://b.example', snippet: 'sb' },
    ]);
  });

  it('provider and per-engine tools accept option-shaped queries via -q=', async () => {
    const stub = await serveWith(200, { results: [okSearchEntry] });
    const { providers } = await load();
    for (const query of ['--deadline', '--timeout', '--engine', '--max-results', '-e', 'a=b', 'hello']) {
      await providers[0].search({ query });
      const last = stub.requests.filter((request) => request.path === '/v1/search').at(-1)!;
      expect(last.params.get('q'), query).toBe(query);
      expect(last.params.get('timeout')).toMatch(/^\d+$/);
      expect(last.params.get('deadline')).toMatch(/^\d+$/);
    }

    fs.writeFileSync(
      path.join(process.env.HOME!, '.searchfuse', 'config.json'),
      JSON.stringify({
        engines: { tavily: { expose: { tool: true } }, exa: { expose: { tool: true } } },
      }),
    );
    const { tools } = await load();
    const tavily = toolNamed(tools, 'tavily_search');
    await tavily.execute({ query: '--engine', max_results: 3 }, { signal: new AbortController().signal });
    let last = stub.requests.filter((request) => request.path === '/v1/search').at(-1)!;
    expect(last.params.get('q')).toBe('--engine');
    expect(last.params.get('engine')).toBe('tavily');
    expect(last.params.get('max')).toBe('3');

    await tavily.execute({ query: '--max-results' }, { signal: new AbortController().signal });
    last = stub.requests.filter((request) => request.path === '/v1/search').at(-1)!;
    expect(last.params.get('q')).toBe('--max-results');
    expect(last.params.get('engine')).toBe('tavily');

    await tavily.execute({ query: 'a=b --timeout' }, { signal: new AbortController().signal });
    last = stub.requests.filter((request) => request.path === '/v1/search').at(-1)!;
    expect(last.params.get('q')).toBe('a=b --timeout');
    expect(last.params.get('engine')).toBe('tavily');
  });

  it('names the attempt trail when every engine failed', async () => {
    await serveWith(200, {
      results: [
        {
          ...okSearchEntry,
          status: 'unavailable',
          summary: '',
          items: [],
          attempts: [{ engine: 'antigravity-cli', ok: false, error: 'not signed in' }],
        },
      ],
    });
    const { providers } = await load();
    await expect(providers[0].search({ query: 'anything' })).rejects.toThrow(
      /antigravity-cli: not signed in.*doctor/s,
    );
  });

  it('carries the service error body instead of hiding it behind "unreachable"', async () => {
    // 服务端 5xx 的正文里有逐引擎的尝试轨迹；旧路径靠 CLI 的 stderr 表达
    // 这件事，HTTP 路径必须把同一份信息带出来。
    await serveWith(500, { error: 'Every engine for the web source failed.' });
    const { providers } = await load();
    await expect(providers[0].search({ query: 'anything' })).rejects.toThrow(
      /500.*Every engine for the web source failed/s,
    );
  });

  it('carries a 4xx error body too, instead of waking and searching again', async () => {
    // 401（旧 token）与 400（参数错误）是服务活着的真实回答。旧实现只上抛
    // 5xx，4xx 被当成「连不上」：上层 wake 之后再请求一次，最后报成
    // 服务不可达，真实原因完全消失。用一个不存在的 CLI 保证旧实现即使
    // 唤醒也起不了进程，不会在这个用例里留下真实服务。
    const stub = await serveWith(401, 'stale token');
    process.env.MODSEARCH_DSH_CLI = path.join(os.tmpdir(), 'definitely-missing-searchfuse-cli.js');
    const { providers } = await load();
    await expect(providers[0].search({ query: 'anything' })).rejects.toThrow(/401.*stale token/s);
    // 只发一次业务请求：没有 wake 后的重发。
    expect(stub.requests.filter((r) => r.path === '/v1/search')).toHaveLength(1);
  });

  it('says how to reinstall when the CLI build is missing, as after a GitHub source install', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modsearch-dsh-cli-'));
    created.push(dir);
    // 必须同时屏蔽真实家目录：那台机器上跑着一个真实服务时，第一级 HTTP
    // 就会成功，这个用例根本走不到检查构建的那一步。
    process.env.USERPROFILE = dir;
    process.env.HOME = dir;
    process.env.HOME = dir;
    process.env.MODSEARCH_DSH_CLI = path.join(dir, 'dist', 'main.js');
    const { providers } = await load();
    await expect(providers[0].search({ query: 'anything' })).rejects.toThrow(
      /build is missing.*GitHub.*@wenaixi\/searchfuse/s,
    );
  });

  it('reports unreachable rather than spawning anything when no service answers', async () => {
    // runtime.json 缺失 + 唤醒失败（这里用不存在的 CLI 制造失败），
    // 结果必须是一句可行动的报错，而不是悄悄退化成一个并行实现。
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'modsearch-dsh-nohome-'));
    process.env.USERPROFILE = home;
    process.env.HOME = home;
    process.env.MODSEARCH_DSH_CLI = path.join(home, 'definitely-missing-cli.js');
    const { providers } = await load();
    await expect(providers[0].search({ query: 'anything' })).rejects.toThrow(
      /build is missing.*GitHub/s,
    );
  });
});

describe('dsh CLI budgets', () => {
  // 预算现在以查询参数的形式下发到服务端；服务端读不到它们就会退回自己的
  // 默认值，卡片里的 aggregate.deadlineMs 也就会变成哑设置。
  // 取真正的业务请求，跳过定位服务时探的 /healthz。
  // 端点要由调用方指明：read_page 走 /v1/read-page，其余走 /v1/search。
  const budgetOf = (stub: StubServe, endpoint = '/v1/search') => {
    const request = stub.requests.find((r) => r.path === endpoint);
    return {
      timeout: request?.params.get('timeout') ?? undefined,
      deadline: request?.params.get('deadline') ?? undefined,
    };
  };

  it('passes the built-in budgets when neither the plugin nor the file sets one', async () => {
    // Pinned explicitly so this case does not depend on what the ambient
    // ~/.searchfuse/config.json happens to hold: the point is the built-in
    // default, not the machine it runs on.
    const stub = await serveWith(200, { results: [okSearchEntry] });
    const { providers } = await load({ providerTimeoutMs: 40_000, providerDeadlineMs: 55_000 });
    await providers[0].search({ query: 'anything' });
    // One engine may take 40s, the whole chain 55s. Even an engine that
    // ignores its own timeout is stopped 5s past it, which leaves a fast
    // fallback 10s, and the run ends before the host's 60s abort.
    expect(budgetOf(stub).timeout).toBe('40000');
    expect(budgetOf(stub).deadline).toBe('55000');
  });

  it('bounds the per-engine budget by the run budget it sends', async () => {
    const stub = await serveWith(200, { results: [okSearchEntry] });
    const { providers } = await load();
    await providers[0].search({ query: 'anything' });
    const deadline = Number(budgetOf(stub).deadline);
    const timeout = Number(budgetOf(stub).timeout);
    expect(Number.isFinite(deadline)).toBe(true);
    // The per-engine budget never exceeds the run budget.
    expect(timeout).toBeLessThanOrEqual(deadline);
  });

  it('lets the plugin config move both provider budgets', async () => {
    const stub = await serveWith(200, { results: [okSearchEntry] });
    const { providers } = await load({ providerTimeoutMs: 30_000, providerDeadlineMs: 50_000 });
    await providers[0].search({ query: 'anything' });
    expect(budgetOf(stub).timeout).toBe('30000');
    expect(budgetOf(stub).deadline).toBe('50000');
  });

  it('floors a fractional aggregate deadline from the file before sending it', async () => {
    // --deadline 与 AbortSignal.timeout 都只收整数：8000.5 必须在 dsh 侧
    // 取整，而不是原样拼进命令行被 kernel 拒绝。
    const stub = await serveWith(200, { results: [okSearchEntry] });
    const configFile = path.join(process.env.USERPROFILE as string, '.searchfuse', 'config.json');
    fs.writeFileSync(configFile, JSON.stringify({ aggregate: { deadlineMs: 8_000.5 } }));
    const { providers } = await load();
    await providers[0].search({ query: 'anything' });
    expect(budgetOf(stub).deadline).toBe('8000');
  });

  it('times out once at the round budget instead of waking and searching again', async () => {
    // 服务端按整轮 deadline 在跑，而客户端若只等单引擎的 timeout，会先放弃；
    // 超时又被吞成 undefined，上层 wake 之后重发一次，同一个查询在服务端跑
    // 出第二份搜索。判据：只发一次请求，且超时作为错误上抛。
    const stub = await serveWith(200, { results: [okSearchEntry] }, { delayMs: 800 });
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const requested: number[] = [];
    const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      requested.push(ms);
      // 真的等到 5 秒太慢；这里测的是预算取值与失败分类，不是等满。
      return realTimeout(Math.min(ms, 120));
    });
    try {
      const { providers } = await load({ providerTimeoutMs: 100, providerDeadlineMs: 100 });
      await expect(providers[0].search({ query: 'slow' })).rejects.toThrow(/did not finish within/);
      // 预算取整轮 deadline 并留 5 秒余量，而不是单引擎的 timeout。
      expect(requested).toContain(5_100);
      expect(stub.requests.filter((r) => r.path === '/v1/search')).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  }, 20_000);

});

describe('toServeRequest 的选项取值位置', () => {
  type Request = { endpoint: string; params: URLSearchParams } | undefined;
  const translate = async (args: string[]): Promise<Request> => {
    const mod = (await import('../dsh/index.js')) as {
      toServeRequest: (args: string[]) => Request;
    };
    return mod.toServeRequest(args);
  };

  it('不把像选项的查询词当成预算参数', async () => {
    // 旧实现用 args.indexOf('--timeout')，命中的是查询词本身（下标 1），
    // 于是 timeout='--timeout' 进了 URL，服务端的 positiveInt 直接 400。
    expect(await translate(['-q', '--timeout', '--timeout', '55000'])).toBeUndefined();
  });

  it('--name=value 让以破折号开头的查询词仍然可表达', async () => {
    const request = await translate(['-q=--timeout', '--timeout', '55000']);
    expect(request?.params.get('q')).toBe('--timeout');
    expect(request?.params.get('timeout')).toBe('55000');
  });

  it('--deadline、-e 与 --max-results 同样跳过取值位置', async () => {
    // 每一个「像选项的值」都不得写进对应的参数：旧实现会把 --max-results
    // 当成 engine、把 --max-results 当成 max、把 --deadline 当成 deadline。
    const request = await translate([
      '-q', 'x',
      '-e', '--max-results',
      '--max-results', '--deadline',
      '--deadline', '--deadline',
      '9000',
    ]);
    expect(request?.params.get('q')).toBe('x');
    expect(request?.params.get('engine')).toBeNull();
    expect(request?.params.get('max')).toBeNull();
    // 第一个 --deadline 的下一项仍是选项：缺值，不许把 '--deadline' 当预算。
    expect(request?.params.get('deadline')).toBeNull();
  });

  it('正常取值仍然照旧', async () => {
    const request = await translate([
      '-q', 'x',
      '--timeout', '55000',
      '--deadline', '9000',
      '-e', 'exa',
      '--max-results', '5',
    ]);
    expect(request?.params.get('q')).toBe('x');
    expect(request?.params.get('timeout')).toBe('55000');
    expect(request?.params.get('deadline')).toBe('9000');
    expect(request?.params.get('engine')).toBe('exa');
    expect(request?.params.get('max')).toBe('5');
  });
});

describe('dsh provider budgets', () => {
  it('caps the round deadline and the per-engine timeout under the host web_search budget', async () => {
    // 宿主 web_search 的默认协作式预算是 60 秒（bundle 里 tool-web 的
    // searchTimeoutMs）。插件读不到宿主解析后的值，所以它必须保守地把
    // 整轮压在 55 秒以内：配置文件与插件都写 90 秒也不许越线。
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'modsearch-budget-home-'));
    created.push(home);
    const file = path.join(home, '.searchfuse', 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ aggregate: { deadlineMs: 90_000 } }));
    const realHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    try {
      const { __config } = (await import('../dsh/index.js')) as {
        __config: {
          providerBudgets: (config: Record<string, unknown>) => Record<string, unknown>;
        };
      };
      expect(__config.providerBudgets({ providerTimeoutMs: 90_000 })).toEqual({
        deadlineMs: 55_000,
        timeoutMs: 55_000,
      });
    } finally {
      if (realHome.HOME === undefined) delete process.env.HOME;
      else process.env.HOME = realHome.HOME;
      if (realHome.USERPROFILE === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = realHome.USERPROFILE;
    }
  });
});

type RouteHandler = (req: unknown, res: unknown) => Promise<void>;

/**
 * A host that offers webServer on a scoped inject, like dsh's web profile.
 * Each scope collects what its `effect` calls return and runs them on
 * `unload()`, the way cordis tears down a plugin that is switched off, and
 * the route table refuses a second route on one path, as dsh's does. The
 * webServer outlives the plugin, so a later `apply` models switching it back
 * on.
 */
function house() {
  const routes: Record<string, RouteHandler> = {};
  const injected: string[][] = [];
  // 每次 ctx.inject 都是一个子 fiber。真 cordis 里 Fiber.dispose 会撤销它，
  // 这里的假 fiber 只记录「还活着没」，让测试能看见插件有没有撤销它。
  const injectFibers: Array<{ deps: string[]; run: (scope: unknown) => void; live: boolean }> = [];
  const tools = new Map<string, RegisteredTool>();
  const providers: RegisteredProvider[] = [];
  const fetchProviders: RegisteredProvider[] = [];
  let disposers: Array<() => void> = [];
  const scope = (services: Record<string, unknown>) => ({
    ...services,
    effect: (execute: () => () => void) => {
      const dispose = execute();
      disposers.push(dispose);
      return dispose;
    },
  });
  const webServer = {
    // 真宿主的 WebRoute 只有 kind/path/handler/auth（auth 缺省即 required），
    // 没有 name。假宿主也按这个形状记账，并盯住产品侧真的写对了 kind 与 auth：
    // 只按 name 记账时，kind 写成 prefix、auth 改成匿名都不会被发现。
    register: (route: { kind: string; path: string; handler: RouteHandler; auth?: unknown }) => {
      expect(route.kind).toBe('exact');
      expect(route.auth).toBe('required');
      const key = `${route.kind}:${route.path}`;
      if (Object.hasOwn(routes, key)) {
        throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`);
      }
      routes[key] = route.handler;
      return () => {
        delete routes[key];
      };
    },
  };
  // 真宿主把 provider 注册挂在 WebRuntime 服务自己的 ctx 上，返回的 disposer
  // 是插件唯一的注销通道；同 id 重复注册会直接抛错。这两点都必须复现，
  // 否则「关开 bundle 两次 apply 抛重名」这条真实隐患在验收里完全不可见。
  // 只返回撤销句柄、不自己登记：插件必须用 ctx.effect 持有这个返回值，
  // 才会在卸载时被执行；假宿主若直接 push disposers 就等于替插件把活干完了，
  // 「插件丢掉 disposer」这个缺陷在测试里永远看不见。
  const registerInto = (store: RegisteredProvider[]) => (provider: RegisteredProvider) => {
    if (store.some((existing) => existing.id === provider.id)) {
      throw new Error(`a web provider with id "${provider.id}" is already registered`);
    }
    store.push(provider);
    let live = true;
    return () => {
      if (!live) return;
      live = false;
      const index = store.indexOf(provider);
      if (index >= 0) store.splice(index, 1);
    };
  };
  const webService = {
    registerSearchProvider: registerInto(providers),
    registerFetchProvider: registerInto(fetchProviders),
  };
  const ctx = {
    tools: {
      register: (definition: RegisteredTool) => {
        tools.set(definition.name, definition);
        // 真宿主返回一个精确的撤销句柄，工具因此能单独撤掉。这个假宿主也得
        // 这么做：否则「先撤旧的再注册新的」这条路径在测试里根本走不到。
        const undo = () => {
          tools.delete(definition.name);
        };
        // 真宿主的 register 内部是 `this.layers.effect(this.ctx, ...)`，也就是
        // 把工具的生命周期绑在**调用方的 fiber** 上：插件卸载时工具自动消失，
        // 插件不需要自己登记。假宿主必须复现这一点，否则「卸载后残留工具」这种
        // 真实环境里不存在的问题会在验收里冒出来，把注意力引向错误的地方。
        disposers.push(undo);
        return undo;
      },
    },
    web: webService,
    inject: (deps: string[], run: (scope: unknown) => void) => {
      injected.push(deps);
      const entry = { deps, run, live: true };
      injectFibers.push(entry);
      if (deps.includes('web')) {
        run(scope({ web: webService }));
      }
      if (deps.includes('webServer')) {
        run(scope({ webServer }));
      }
      // 真 cordis 的 ctx.inject 返回 Fiber（可当 disposer 用）。假宿主返回
      // 一个只记录存活的等价物：插件若不撤销它，「关开开关累积旧回调」
      // 这个缺陷在验收里就完全不可见。
      return {
        dispose: () => {
          entry.live = false;
        },
      };
    },
    // 真 cordis 的顶层 ctx 也带 effect（基础 API，不是可选服务）。
    // registerSearchProvider 与 registerConfigRoute 都用它持有注册句柄，
    // 假宿主必须在顶层提供，否则测试会在真实环境里不存在的形状上失败。
    effect: (execute: () => () => void) => {
      const dispose = execute();
      disposers.push(dispose);
      return dispose;
    },
  };
  const unload = () => {
    for (const dispose of disposers.splice(0).reverse()) {
      dispose();
    }
    disposers = [];
  };
  return { routes, injected, injectFibers, tools, providers, fetchProviders, ctx, unload };
}

async function callRoute(
  handler: RouteHandler,
  req: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  let status = 0;
  let body = '';
  await handler(
    { headers: { host: '127.0.0.1:3080' }, ...req },
    {
      writeHead: (code: number) => {
        status = code;
        return { end: () => {} };
      },
      end: (chunk: string) => {
        body = chunk ?? '';
      },
    },
  );
  return { status, body: body === '' ? {} : JSON.parse(body) };
}

/** A POST request whose body is this JSON payload. */
function postOf(payload: Record<string, unknown>): Record<string, unknown> {
  return {
    method: 'POST',
    url: '/searchfuse/config',
    // 路由强制 application/json：跨站「简单请求」只能用 text/plain 等三种
    // content-type，要求 JSON 就等于让它在 CORS 预检阶段被拒。
    headers: { 'content-type': 'application/json' },
    [Symbol.asyncIterator]: async function* () {
      yield Buffer.from(JSON.stringify(payload));
    },
  };
}

/** Run against a temporary HOME holding this config file. */
async function withConfig(
  contents: unknown,
  run: (handler: RouteHandler, file: string, stage: ReturnType<typeof house>) => Promise<void>,
  pluginConfig: Record<string, unknown> = {},
): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'modsearch-home-'));
  const file = path.join(home, '.searchfuse', 'config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof contents === 'string' ? contents : JSON.stringify(contents));
  // 只记录宿主原有的相关变量以便还原；是否清空由用例自己决定，
  // 因为部分用例需要在 withConfig 之外注入环境密钥来验证 env 分支。
  const KEY_ENV = [
    'EXA_API_KEY', 'EXA_BASE_URL',
    'TAVILY_API_KEY', 'TAVILY_BASE_URL',
    'FIRECRAWL_API_KEY', 'FIRECRAWL_BASE_URL',
    'KEENABLE_API_KEY', 'KEENABLE_BASE_URL',
    'ANYSEARCH_API_KEY', 'ANYSEARCH_BASE_URL',
  ];
  const realHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  const realKeys = KEY_ENV.map((k) => [k, process.env[k]] as const);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    const plugin = (await import('../dsh/index.js')) as {
      apply: (ctx: unknown, config?: Record<string, unknown>) => void;
    };
    const stage = house();
    // 同 load()：默认不启动 MCP 注册，避免连真实的默认端点。
    plugin.apply(stage.ctx as never, { mcp: false, ...pluginConfig });
    await flushAsyncReload();
    await run(stage.routes['exact:/searchfuse/config'], file, stage);
  } finally {
    process.env.HOME = realHome.HOME;
    process.env.USERPROFILE = realHome.USERPROFILE;
    for (const [k, v] of realKeys) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
}

describe('本地服务的状态与拉起动作', () => {
  it('摘要里带上服务在不在', async () => {
    await withConfig({}, async (handler) => {
      const { status, body } = await callRoute(handler, { method: 'GET', url: '/searchfuse/config' });
      expect(status).toBe(200);
      expect(body).toHaveProperty('serve');
      // 临时 HOME 下没有 runtime.json，所以确定性地是「不在跑」。
      // 这条同时守着「服务状态必须真的被算出来」——若 serve 段被写成
      // 常量或忘记 await（于是下发一个 Promise），这里都会红。
      expect(body.serve).toEqual({ running: false });
    });
  });

  it('摘要里的 baseURL、proxy 与 MCP url 先打码再下发', async () => {
    // 这份 JSON 会进浏览器 DOM 与截图：带 userinfo 的端点、代理或 MCP url
    // 等于把凭据送到前端。主机部分保留可读，密码必须消失。
    await withConfig(
      {
        engines: {
          // youcom 没有 *_BASE_URL 环境变量入口，文件里的值不会被环境覆盖。
          youcom: {
            baseURL:
              'https://user:secret-pass@youcom.example.com/v1?api_key=shortsecret&foo=customsecretvalue123',
          },
          tavily: {
            proxy:
              'http://user:proxy-pass@127.0.0.1:7890?token=customsecretvalue456',
          },
        },
        mcp: {
          context7: {
            url: 'https://user:mcp-pass@mcp.context7.com/mcp?access_token=qsecretvalue789',
            proxy: 'http://user:mcp-proxy-pass@proxy.example.com:8080?foo=customsecretvalue789',
          },
        },
      },
      async (handler) => {
        const { status, body } = await callRoute(handler, { method: 'GET', url: '/searchfuse/config' });
        expect(status).toBe(200);
        const json = JSON.stringify(body);
        for (const secret of [
          'secret-pass',
          'proxy-pass',
          'mcp-pass',
          'mcp-proxy-pass',
          'shortsecret',
          'customsecretvalue123',
          'customsecretvalue456',
          'qsecretvalue789',
          'customsecretvalue789',
        ]) {
          expect(json).not.toContain(secret);
        }
        expect(json).toContain('***@');
        expect(json).toContain('[redacted]');
      },
    );
  });

  it('摘要里的 MCP proxy 也先打码再下发，null 仍报 direct', async () => {
    // 同一条脱敏承诺：引擎代理与 MCP url 都掩了，MCP proxy 不能漏。
    // 这份摘要会进浏览器 DOM，客户端还会把它渲染进 placeholder。
    await withConfig(
      {
        mcp: {
          context7: { proxy: 'http://user:mcp-proxy-pass@proxy.example.com:8080' },
          grep: { proxy: null },
        },
      },
      async (handler) => {
        const { status, body } = await callRoute(handler, { method: 'GET', url: '/searchfuse/config' });
        expect(status).toBe(200);
        const mcp = body.mcp as Record<string, { proxy: string }>;
        expect(mcp.context7?.proxy).not.toContain('mcp-proxy-pass');
        expect(mcp.context7?.proxy).not.toContain('user:');
        expect(mcp.context7?.proxy).toContain('proxy.example.com:8080');
        // null 是显式直连，不是空串：三态必须保持可区分。
        expect(mcp.grep?.proxy).toBe('direct');
      },
    );
  });

  it('action=ensureServe 是独立动作，不写配置文件', async () => {
    await withConfig({ engine: 'exa' }, async (handler, file) => {
      const before = fs.readFileSync(file, 'utf-8');
      // 注入一个立刻以退出码 1 结束的假 CLI：`startServe` 会立刻判失败并返回，
      // 不会留下常驻服务。这条验的是「动作被路由识别且走了独立分支」，
      // 不是「服务真的起得来」——后者由 src/serveEnsure.test.ts 守着。
      const fakeCli = path.join(os.tmpdir(), `sf-fake-cli-${Date.now()}-${Math.random()}.cjs`);
      fs.writeFileSync(fakeCli, 'process.exit(1);\n', 'utf-8');
      const savedCli = process.env.SEARCHFUSE_SERVE_CLI;
      process.env.SEARCHFUSE_SERVE_CLI = fakeCli;
      try {
        const { status, body } = await callRoute(handler, postOf({ action: 'ensureServe' }));
        // 动作被识别：返回的是结果对象，不是完整摘要（后者会带 engines）。
        expect(status).toBe(200);
        expect(body).not.toHaveProperty('engines');
        expect(body).toHaveProperty('ok');
        // 关键断言：配置文件一个字节都没动。
        expect(fs.readFileSync(file, 'utf-8')).toBe(before);
      } finally {
        if (savedCli === undefined) delete process.env.SEARCHFUSE_SERVE_CLI;
        else process.env.SEARCHFUSE_SERVE_CLI = savedCli;
        fs.rmSync(fakeCli, { force: true });
      }
    });
  });

  it('action=ensureServe 在服务已跑时直接复用，不 spawn 子进程', async () => {
    // 这条钉住 `startServe` 开头那个「已在跑就先探 healthz」的早退段。
    //
    // 为什么要单独测：既有的 ensureServe 用例注入的是「立刻退出 1」的假 CLI，
    // 只走失败分支。缺了这条，把早退段删掉（于是服务在跑时还白起一个子进程，
    // 那正是雪崩的一个来源）测试也照样绿。
    await withConfig({ engine: 'exa' }, async (handler, _file, house) => {
      // 起一个真的回环服务当「已在跑」的服务：healthOnce 必须真的打通，
      // 且 /identity 必须答出本 HOME 的指纹——判据是「文件 + 指纹 + 健康」，
      // 只回 /healthz 的桩会被正确地认成外来服务（见下一条用例）。
      const fingerprint = identityOf(os.homedir()).fingerprint;
      const health = http.createServer((req, res) => {
        if (req.url === '/healthz') {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('OK');
          return;
        }
        if (req.url === '/identity') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ fingerprint, port: 0, pid: process.pid, version: 'test' }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      const port = await listenOnSafePort(health);

      // runtime.json 写到临时家目录：withConfig 已经把 HOME/USERPROFILE 指过去。
      const runtimeFile = path.join(process.env.HOME as string, '.searchfuse', 'runtime.json');
      fs.mkdirSync(path.dirname(runtimeFile), { recursive: true });
      fs.writeFileSync(
        runtimeFile,
        JSON.stringify({ port, token: 'test-token', pid: 1 }),
        'utf-8',
      );

      // 假 CLI：一旦被 spawn 就留下证据文件。早退生效时它不该出现。
      const marker = path.join(os.tmpdir(), `sf-spawned-${Date.now()}-${Math.random()}.txt`);
      const fakeCli = path.join(os.tmpdir(), `sf-fake-cli2-${Date.now()}-${Math.random()}.cjs`);
      fs.writeFileSync(fakeCli, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'spawned');\n`, 'utf-8');
      const savedCli = process.env.SEARCHFUSE_SERVE_CLI;
      process.env.SEARCHFUSE_SERVE_CLI = fakeCli;
      try {
        const { status, body } = await callRoute(handler, postOf({ action: 'ensureServe' }));
        expect(status).toBe(200);
        expect(body).toHaveProperty('ok');
        // 核心断言：服务已在跑，就不该 spawn。
        //
        // **必须等一会儿再判**：spawn 是异步的，`detached` 的子进程要过几毫秒
        // 才真的启动并写标记。立刻检查会让「早退段被删掉」的错误实现也绿
        // （反向验证时亲眼见过）。早退生效时等多久都不会出现标记。
        await new Promise((resolve) => setTimeout(resolve, 1500));
        expect(fs.existsSync(marker)).toBe(false);
      } finally {
        if (savedCli === undefined) delete process.env.SEARCHFUSE_SERVE_CLI;
        else process.env.SEARCHFUSE_SERVE_CLI = savedCli;
        fs.rmSync(fakeCli, { force: true });
        fs.rmSync(marker, { force: true });
        await new Promise<void>((resolve) => health.close(() => resolve()));
      }
    });
  });

  it('action=ensureServe 不认只回 /healthz 的外来服务', async () => {
    // runtime.json 可能是残留文件，端口随后被另一个 HOME 的实例或任意 HTTP
    // 程序接手。只探 /healthz 会把「拉起」谎报成成功并返回错误端口；判据必须
    // 带 /identity 指纹，不匹配时真的去 spawn。
    await withConfig({ engine: 'exa' }, async (handler) => {
      const foreign = http.createServer((req, res) => {
        if (req.url === '/healthz') {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('OK');
          return;
        }
        if (req.url === '/identity') {
          res.writeHead(200, { 'content-type': 'application/json' });
          // 自称是另一个 HOME 的服务：指纹对不上。
          res.end(JSON.stringify({ fingerprint: 'not-this-home', port: 0, pid: process.pid, version: 'x' }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      const port = await listenOnSafePort(foreign);

      const runtimeFile = path.join(process.env.HOME as string, '.searchfuse', 'runtime.json');
      fs.mkdirSync(path.dirname(runtimeFile), { recursive: true });
      fs.writeFileSync(runtimeFile, JSON.stringify({ port, token: 'test-token', pid: 1 }), 'utf-8');

      // 假 CLI：被 spawn 就写标记并 exit 1，不留下常驻进程。
      const marker = path.join(os.tmpdir(), `sf-spawned-foreign-${Date.now()}-${Math.random()}.txt`);
      const fakeCli = path.join(os.tmpdir(), `sf-fake-cli3-${Date.now()}-${Math.random()}.cjs`);
      fs.writeFileSync(
        fakeCli,
        `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'spawned');\nprocess.exit(1);\n`,
        'utf-8',
      );
      const savedCli = process.env.SEARCHFUSE_SERVE_CLI;
      process.env.SEARCHFUSE_SERVE_CLI = fakeCli;
      try {
        const { status, body } = await callRoute(handler, postOf({ action: 'ensureServe' }));
        expect(status).toBe(200);
        // 绝不能把外来服务的端口当成自己的报成功。
        expect(body).not.toEqual(expect.objectContaining({ ok: true, port }));
        // 早退若把外来服务认成自己的，就永远不会 spawn；给异步 spawn 留窗口再判。
        await new Promise((resolve) => setTimeout(resolve, 1500));
        expect(fs.existsSync(marker), '没有尝试 spawn：外来服务被认成了自己的').toBe(true);
      } finally {
        if (savedCli === undefined) delete process.env.SEARCHFUSE_SERVE_CLI;
        else process.env.SEARCHFUSE_SERVE_CLI = savedCli;
        fs.rmSync(fakeCli, { force: true });
        fs.rmSync(marker, { force: true });
        await new Promise<void>((resolve) => foreign.close(() => resolve()));
      }
    });
  }, 30_000);
});

describe('dsh settings card route', () => {
  // The card is the browser half; this covers the host half it talks to,
  // where the API keys live. Every assertion here is about a key not leaving,
  // not being lost, and no other setting moving underneath the save.
  it('never puts an API key on the wire, only whether one is stored', async () => {
    // 宿主机上的 EXA_API_KEY 会让 exa.hasKey 变 true。本用例断言的是
    // 「文件里没有、环境里也没有」的基线，所以先摘掉它再还原。
    const savedExaKey = process.env.EXA_API_KEY;
    delete process.env.EXA_API_KEY;
    try {
      await withConfig(
      {
        engine: 'tavily',
        engines: {
          tavily: { apiKey: 'tvly-secret', baseURL: 'https://gw.example' },
          exa: { model: 'unused', enabled: false },
        },
      },
      async (handler) => {
        const { status, body } = await callRoute(handler, {
          method: 'GET',
          url: '/searchfuse/config',
        });
        expect(status).toBe(200);
        expect(JSON.stringify(body)).not.toContain('tvly-secret');
        expect(body.engine).toBe('tavily');
        const engines = body.engines as Record<
          string,
          { hasKey: boolean; keySource: string | null; baseURL: string; enabled: boolean }
        >;
        expect(engines.tavily.hasKey).toBe(true);
        expect(engines.tavily.keySource).toBe('file');
        expect(engines.tavily.baseURL).toBe('https://gw.example');
        expect(engines.tavily.enabled).toBe(true);
        expect(engines.exa.hasKey).toBe(false);
        expect(engines.exa.keySource).toBe(null);
        expect(engines.exa.enabled).toBe(false);
      },
    );
    } finally {
      if (savedExaKey === undefined) delete process.env.EXA_API_KEY;
      else process.env.EXA_API_KEY = savedExaKey;
    }
  });

  it('does not report comma-only API key settings as stored keys', async () => {
    await withConfig(
      { engine: 'tavily', engines: { tavily: { apiKey: ', ,' } } },
      async (handler) => {
        const { body } = await callRoute(handler, { method: 'GET', url: '/searchfuse/config' });
        const engines = body.engines as Record<
          string,
          { hasKey: boolean; keySource: string | null }
        >;
        expect(engines.tavily.hasKey).toBe(false);
        expect(engines.tavily.keySource).toBeNull();
      },
    );
  });

  it('keeps the stored key when the card submits the blank field it was shown', async () => {
    await withConfig(
      { engine: '', engines: { tavily: { apiKey: 'tvly-secret' } } },
      async (handler, file) => {
        const { status } = await callRoute(
          handler,
          postOf({ target: 'tavily', apiKey: '', baseURL: 'https://gw2.example' }),
        );
        expect(status).toBe(200);
        const saved = JSON.parse(fs.readFileSync(file, 'utf-8'));
        expect(saved.engines.tavily.apiKey).toBe('tvly-secret');
        expect(saved.engines.tavily.baseURL).toBe('https://gw2.example');
      },
    );
  });

  it('stores a comma-separated key list as one trimmed setting', async () => {
    await withConfig({ engine: '', engines: {} }, async (handler, file) => {
      const { status } = await callRoute(
        handler,
        postOf({ target: 'tavily', apiKey: ' first-key, second-key ' }),
      );
      expect(status).toBe(200);
      const saved = JSON.parse(fs.readFileSync(file, 'utf-8'));
      expect(saved.engines.tavily.apiKey).toBe('first-key, second-key');
    });
  });

  it('stores only disabled engine overrides and removes them when re-enabled', async () => {
    await withConfig(
      {
        engine: 'tavily',
        engines: {
          tavily: { apiKey: 'tvly-secret', enabled: false },
          exa: { apiKey: 'exa-secret' },
          firecrawl: { keylessFetch: false },
        },
      },
      async (handler, file) => {
        const { status } = await callRoute(
          handler,
          postOf({ enabled: { tavily: true, exa: false } }),
        );
        expect(status).toBe(200);
        const saved = JSON.parse(fs.readFileSync(file, 'utf-8'));
        expect(saved.engine).toBe('tavily');
        expect(saved.engines.tavily).toEqual({ apiKey: 'tvly-secret' });
        expect(saved.engines.exa).toEqual({ apiKey: 'exa-secret', enabled: false });
        expect(saved.engines.firecrawl).toEqual({ keylessFetch: false });
      },
    );
  });

  it('persists an explicit enable for a default-off engine with no file entry yet', async () => {
    // 空配置下打开默认关闭的引擎：holders 为空，旧实现一个字段都不写，
    // 保存成功而摘要仍是 enabled:false，开关立刻弹回。
    await withConfig({}, async (handler, file) => {
      const { status, body } = await callRoute(
        handler,
        postOf({ enabled: { 'antigravity-cli': true } }),
      );
      expect(status).toBe(200);
      const engines = body.engines as Record<string, { enabled?: boolean }>;
      expect(engines['antigravity-cli'].enabled).toBe(true);
      const saved = JSON.parse(fs.readFileSync(file, 'utf-8'));
      expect(saved.engines['antigravity-cli']).toEqual({ enabled: true });
    });
  });

  it('lets the card re-enable a legacy providers engine and persists the explicit override', async () => {
    const legacy = { providers: { tavily: { apiKey: 'tvly-legacy-secret', enabled: false } } };
    await withConfig(JSON.stringify(legacy), async (handler, file) => {
      const before = await callRoute(handler, { method: 'GET', url: '/searchfuse/config' });
      expect(before.status).toBe(200);
      expect(
        (before.body.engines as Record<string, { enabled?: boolean }>).tavily.enabled,
      ).toBe(false);
      const saved = await callRoute(handler, postOf({ enabled: { tavily: true } }));
      expect(saved.status).toBe(200);
      expect(
        (saved.body.engines as Record<string, { enabled?: boolean }>).tavily.enabled,
      ).toBe(true);
      const after = await callRoute(handler, { method: 'GET', url: '/searchfuse/config' });
      expect(
        (after.body.engines as Record<string, { enabled?: boolean }>).tavily.enabled,
      ).toBe(true);
      const disk = JSON.parse(fs.readFileSync(file, 'utf-8'));
      expect(disk.providers).toEqual(legacy.providers);
      expect(disk.engines.tavily.enabled).toBe(true);
    });
  });

  it('re-enables a legacy providers entry and keeps the old section byte-for-byte', async () => {
    const legacy = { providers: { tavily: { apiKey: 'tvly-legacy', enabled: true } } };
    await withConfig(JSON.stringify(legacy), async (handler, file) => {
      const saved = await callRoute(handler, postOf({ enabled: { tavily: false } }));
      expect(saved.status).toBe(200);
      expect(
        (saved.body.engines as Record<string, { enabled?: boolean }>).tavily.enabled,
      ).toBe(false);
      const after = await callRoute(handler, { method: 'GET', url: '/searchfuse/config' });
      expect(
        (after.body.engines as Record<string, { enabled?: boolean }>).tavily.enabled,
      ).toBe(false);
      const disk = JSON.parse(fs.readFileSync(file, 'utf-8'));
      expect(disk.engines.tavily.enabled).toBe(false);
      expect(disk.providers).toEqual(legacy.providers);
    });
  });

  it('registers and reserves a tool named by a legacy providers entry', async () => {
    vi.resetModules();
    const reserved: string[][] = [];
    vi.doMock('../dist/mcp-registry.js', () => ({
      registerMcpServers: async (_ctx: unknown, options: { reservedNames?: string[] }) => {
        reserved.push(options.reservedNames ?? []);
        return { reports: [], disposeTools: () => {}, closeAll: async () => {} };
      },
    }));
    try {
      await withConfig(
        {
          providers: {
            tavily: {
              apiKey: 'tvly-legacy',
              enabled: true,
              expose: { tool: true },
              toolName: 'kagi_search',
            },
          },
          mcp: {
            srv: { transport: 'streamable-http', url: 'http://127.0.0.1:1/mcp', proxy: null },
          },
        },
        async (_handler, _file, stage) => {
          expect(
            await waitFor(() => stage.tools.has('kagi_search') && reserved.length === 1, 5_000),
          ).toBe(true);
          expect(stage.tools.get('kagi_search')?.name).toBe('kagi_search');
          expect(reserved[0]).toContain('kagi_search');
          stage.unload();
        },
        { mcp: true },
      );
    } finally {
      vi.doUnmock('../dist/mcp-registry.js');
      vi.resetModules();
    }
  }, 30_000);

  it('reports a pinned default-off engine as enabled, matching what the router does', async () => {
    // engineSettings() 在引擎被 chosenEngine 钉住时不补 enabled=false：
    // 钉住一个引擎然后又拒绝运行它是自相矛盾。卡片判据必须同源，
    // 否则路由真在用、卡片却显示关闭。
    await withConfig({ engine: 'antigravity-cli' }, async (handler) => {
      const { status, body } = await callRoute(handler, {
        method: 'GET',
        url: '/searchfuse/config',
      });
      expect(status).toBe(200);
      const engines = body.engines as Record<string, { enabled?: boolean }>;
      expect(engines['antigravity-cli'].enabled).toBe(true);
    });
  });

  it('registers a pinned default-off engine tool without an explicit enabled flag', async () => {
    // 与上一条同一判据的第二个出口：独立工具注册。钉住后不注册，
    // 用户会看到「引擎开着」却没有它自己的工具。
    await withConfig(
      {
        engine: 'antigravity-cli',
        engines: { 'antigravity-cli': { expose: { tool: true } } },
      },
      async (_handler, _file, stage) => {
        expect([...stage.tools.keys()]).toContain('antigravity-cli_search');
      },
    );
  });

  it('shows the aggregate mode the backend actually runs, for any casing or spacing', async () => {
    // 卡片与 src/config.ts 的 aggregateMode() 必须同判据：'RRF' 或 ' rrf '
    // 时后端按融合跑，卡片却显示退避模式，属判据漂移。
    for (const mode of ['rrf', 'RRF', ' rrf ']) {
      await withConfig({ aggregate: { mode } }, async (handler) => {
        const { status, body } = await callRoute(handler, {
          method: 'GET',
          url: '/searchfuse/config',
        });
        expect(status).toBe(200);
        expect(body.aggregateMode).toBe('rrf');
        // 手写文件可以出现任意字符串，后端按聚合判据解释它，这里用同一函数对表。
        expect(body.aggregateMode).toBe(
          aggregateMode({ aggregate: { mode } } as unknown as ModsearchConfig),
        );
      });
    }
  });

  it('leaves every setting the card does not own exactly as it was', async () => {
    // bin, allowPrivateNetwork, cooldown and keylessFetch are CLI-only on
    // purpose. A card save must be unable to touch them, including the ones
    // sitting on the very engine being edited.
    const before = {
      engine: 'tavily',
      cooldown: 'off',
      allowPrivateNetwork: true,
      engines: {
        tavily: { apiKey: 'tvly-secret', bin: '/opt/tavily' },
        'antigravity-cli': { bin: '/opt/agy' },
        firecrawl: { keylessFetch: false },
      },
    };
    await withConfig(before, async (handler, file) => {
      const { status } = await callRoute(
        handler,
        postOf({
          engine: 'exa',
          target: 'tavily',
          apiKey: '',
          baseURL: 'https://gw.example',
          bin: '/tmp/evil',
          allowPrivateNetwork: true,
          cooldown: 'off',
          keylessFetch: true,
        }),
      );
      expect(status).toBe(200);
      const saved = JSON.parse(fs.readFileSync(file, 'utf-8'));
      expect(saved.cooldown).toBe('off');
      expect(saved.allowPrivateNetwork).toBe(true);
      expect(saved.engines['antigravity-cli']).toEqual({ bin: '/opt/agy' });
      expect(saved.engines.firecrawl).toEqual({ keylessFetch: false });
      expect(saved.engines.tavily).toEqual({
        apiKey: 'tvly-secret',
        bin: '/opt/tavily',
        baseURL: 'https://gw.example',
      });
      // Only the two things the card owns moved.
      expect(saved.engine).toBe('exa');
    });
  });

  it('leaves an engine the card never showed exactly as the file had it', async () => {
    // The card's chain lists only the search engines doctor found ready here,
    // so an engine this machine cannot run has no row, and neither has `local`,
    // which fetches pages rather than searching. Their stored `enabled: false`
    // must survive a save that was about something else: out of sight is not
    // the same as given up.
    const before = {
      engine: '',
      engines: {
        tavily: { apiKey: 'tvly-secret' },
        exa: { apiKey: 'exa-secret', enabled: false, baseURL: 'https://exa.example' },
        local: { enabled: false },
      },
    };
    await withConfig(before, async (handler, file) => {
      const { status } = await callRoute(handler, postOf({ enabled: { tavily: false } }));
      expect(status).toBe(200);
      const saved = JSON.parse(fs.readFileSync(file, 'utf-8'));
      expect(saved.engines.exa).toEqual(before.engines.exa);
      expect(saved.engines.local).toEqual(before.engines.local);
      expect(saved.engines.tavily).toEqual({ apiKey: 'tvly-secret', enabled: false });
    });
  });

  it('keeps an unknown top-level key rather than migrating the file underneath a save', async () => {
    await withConfig(
      { engine: '', proxy: 'http://127.0.0.1:7890', engines: { agy: { bin: '/opt/agy' } } },
      async (handler, file) => {
        await callRoute(handler, postOf({ target: 'antigravity-cli', model: 'gemini-3-pro' }));
        const saved = JSON.parse(fs.readFileSync(file, 'utf-8'));
        expect(saved.proxy).toBe('http://127.0.0.1:7890');
        // The alias entry already holds this engine's settings, so the model
        // lands there instead of in a second entry the CLI would never read.
        expect(saved.engines.agy).toEqual({ bin: '/opt/agy', model: 'gemini-3-pro' });
        expect(saved.engines['antigravity-cli']).toBeUndefined();
      },
    );
  });

  it('writes only the engine it was given, never the one before it', async () => {
    await withConfig(
      {
        engine: 'tavily',
        engines: {
          tavily: { apiKey: 'tvly-a', baseURL: 'https://a.example' },
          exa: { apiKey: 'exa-b' },
        },
      },
      async (handler, file) => {
        await callRoute(handler, postOf({ engine: 'exa', target: 'exa', apiKey: 'exa-c' }));
        const saved = JSON.parse(fs.readFileSync(file, 'utf-8'));
        expect(saved.engine).toBe('exa');
        expect(saved.engines.exa).toEqual({ apiKey: 'exa-c' });
        expect(saved.engines.tavily).toEqual({
          apiKey: 'tvly-a',
          baseURL: 'https://a.example',
        });
      },
    );
  });

  it('removes a cleared endpoint override instead of writing an official default', async () => {
    await withConfig(
      {
        engine: 'tavily',
        engines: { tavily: { apiKey: 'tvly-secret', baseURL: 'https://gw.example' } },
      },
      async (handler, file) => {
        const { status } = await callRoute(
          handler,
          postOf({ target: 'tavily', apiKey: '', baseURL: '' }),
        );
        expect(status).toBe(200);
        const savedText = fs.readFileSync(file, 'utf-8');
        const saved = JSON.parse(savedText);
        expect(saved.engines.tavily).toEqual({ apiKey: 'tvly-secret' });
        expect(savedText).not.toContain('api.tavily.com');
      },
    );
  });

  it('refuses a base URL that is not http(s), the same rule the CLI applies', async () => {
    await withConfig({ engine: '', engines: {} }, async (handler, file) => {
      const before = fs.readFileSync(file, 'utf-8');
      const { status, body } = await callRoute(
        handler,
        postOf({ target: 'tavily', baseURL: 'javascript:alert(1)' }),
      );
      expect(status).toBe(400);
      expect(String(body.error)).toContain('http');
      expect(fs.readFileSync(file, 'utf-8')).toBe(before);
    });
  });

  it('refuses to write a masked endpoint back into the config', async () => {
    // 卡片下发的 baseURL / MCP url 带着 ***@，客户端拿它当草稿初值。用户在
    // 它上面编辑后保存，若不拦，字面 *** 会覆盖真实凭据，属静默数据损坏。
    await withConfig(
      { engine: '', engines: { tavily: { baseURL: 'https://user:secret@gw.example.com' } } },
      async (handler, file) => {
        const before = fs.readFileSync(file, 'utf-8');
        for (const patch of [
          { target: 'tavily', baseURL: 'https://***@gw.example.com' },
          { mcpTarget: 'context7', mcpUrl: 'https://***@mcp.context7.com/mcp' },
          {
            target: 'tavily',
            baseURL: 'https://gw.example.com/v1?api_key=[redacted]',
          },
          {
            target: 'tavily',
            proxy: 'http://proxy.example:7890?token=[redacted]',
          },
          {
            mcpTarget: 'context7',
            mcpUrl: 'https://mcp.context7.com/mcp?access_token=[redacted]',
          },
          {
            mcpTarget: 'context7',
            mcpProxy: 'http://proxy.example:7890?token=[redacted]',
          },
        ]) {
          const { status, body } = await callRoute(handler, postOf(patch));
          expect(status, JSON.stringify(patch)).toBe(400);
          expect(String(body.error), JSON.stringify(patch)).toMatch(/masked|\[redacted\]|\*\*\*/);
        }
        expect(fs.readFileSync(file, 'utf-8')).toBe(before);
      },
    );
  });

  it('never echoes credentials from a rejected base URL or proxy', async () => {
    // dsh/index.ts 不能 import src/，它的掩码是 src/util/redact.ts 的副本；
    // 这条用例守两份语义不分叉，也守着错误文本不进终端历史与日志。
    await withConfig({ engine: '', engines: {} }, async (handler, file) => {
      const before = fs.readFileSync(file, 'utf-8');
      for (const patch of [
        { target: 'tavily', baseURL: 'ftp://user:hunter2-secret@host' },
        { target: 'tavily', proxy: 'ftp://user:hunter2-secret@host' },
      ]) {
        const { status, body } = await callRoute(handler, postOf(patch));
        expect(status, JSON.stringify(patch)).toBe(400);
        expect(String(body.error), JSON.stringify(patch)).not.toContain('hunter2-secret');
      }
      expect(fs.readFileSync(file, 'utf-8')).toBe(before);
    });
  });

  it('refuses a key for an engine that has nowhere to put one', async () => {
    await withConfig({ engine: '', engines: {} }, async (handler, file) => {
      const before = fs.readFileSync(file, 'utf-8');
      const { status, body } = await callRoute(
        handler,
        postOf({ target: 'grok-cli', apiKey: 'xai-secret' }),
      );
      expect(status).toBe(400);
      expect(String(body.error)).toContain('grok-cli');
      expect(fs.readFileSync(file, 'utf-8')).toBe(before);
    });
  });

  it('refuses an engine name it does not know', async () => {
    await withConfig({ engine: '' }, async (handler) => {
      expect((await callRoute(handler, postOf({ engine: 'nope' }))).status).toBe(400);
      expect((await callRoute(handler, postOf({ target: 'nope' }))).status).toBe(400);
    });
  });

  it('refuses to pin the card to an engine that can only fetch pages', async () => {
    // native 已注册但只有 fetch 角色：钉住它之后搜索路由静默忽略，
    // 用户却得到「已保存」而毫无反馈。
    await withConfig({ engine: '' }, async (handler, file) => {
      const before = fs.readFileSync(file, 'utf-8');
      const { status, body } = await callRoute(handler, postOf({ engine: 'native' }));
      expect(status).toBe(400);
      expect(String(body.error)).toMatch(/fetch/);
      expect(fs.readFileSync(file, 'utf-8')).toBe(before);
    });
  });

  it('leaves Host/Origin policy to the host and accepts trusted-host requests at the handler', async () => {
    // 插件路由显式 auth:'required'，Host/Origin/Fetch-Metadata 与鉴权交给宿主
    // webserver + Connection 的 isTrustedApiRequest（支持 trustedHosts/远程绑定；
    // 裸 webServer 无 authorize 监听时 required 默认 deny 503）。这里直接调
    // handler，确认插件不再用“只比 hostname∈回环”的弱规则误拒可信主机。
    await withConfig(
      { engine: 'tavily', engines: { tavily: { apiKey: 'tvly-secret' } } },
      async (handler, file) => {
        const before = fs.readFileSync(file, 'utf-8');
        const trusted = { host: 'harness.internal', origin: 'https://harness.internal' };
        const read = await callRoute(handler, {
          method: 'GET',
          url: '/searchfuse/config',
          headers: trusted,
        });
        expect(read.status).toBe(200);
        expect(read.body.engine).toBe('tavily');
        // 应用层校验仍在：非 JSON content-type 仍被 415 拒绝，配置不变。
        const bad = await callRoute(handler, {
          method: 'POST',
          url: '/searchfuse/config',
          headers: { ...trusted, 'content-type': 'text/plain' },
          [Symbol.asyncIterator]: async function* () {
            yield Buffer.from(JSON.stringify({ engine: 'exa' }));
          },
        });
        expect(bad.status).toBe(415);
        expect(fs.readFileSync(file, 'utf-8')).toBe(before);
      },
    );
  });

  it('rejects a POST that is not application/json (cross-site simple request)', async () => {
    await withConfig(
      { engine: 'tavily', engines: { tavily: { apiKey: 'tvly-secret' } } },
      async (handler, file) => {
        // 跨站「简单请求」只能带 text/plain 之类，浏览器不会触发预检。
        const write = await callRoute(handler, {
          method: 'POST',
          url: '/searchfuse/config',
          headers: { 'content-type': 'text/plain' },
          [Symbol.asyncIterator]: async function* () {
            yield Buffer.from(JSON.stringify({ engine: 'exa' }));
          },
        });
        expect(write.status).toBe(415);
        expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({
          engine: 'tavily',
          engines: { tavily: { apiKey: 'tvly-secret' } },
        });
      },
    );
  });

  it('shows a legacy config the way the runtime reads it, without rewriting the file', async () => {
    // 卡片摘要与运行时对同一份旧配置必须给出同一解释：providers/provider
    // 在运行时会被折叠成 engines/engine。卡片若直接读原文件，会显示
    // 「自动、无密钥」，诱导老用户重复录入。
    const savedKey = process.env.TAVILY_API_KEY;
    delete process.env.TAVILY_API_KEY;
    try {
      const legacy = {
        providers: { tavily: { apiKey: 'tvly-legacy' } },
        provider: 'tavily',
      };
      await withConfig(legacy, async (handler, file) => {
        const before = fs.readFileSync(file, 'utf-8');
        const read = await callRoute(handler, { method: 'GET', url: '/searchfuse/config' });
        expect(read.body.engine).toBe('tavily');
        const engines = read.body.engines as Record<
          string,
          { hasKey: boolean; keySource: string | null }
        >;
        expect(engines.tavily.hasKey).toBe(true);
        expect(engines.tavily.keySource).toBe('file');
        // 读一次摘要不得改动文件。
        expect(fs.readFileSync(file, 'utf-8')).toBe(before);

        // 保存别的字段：迁移结果不得被写回，旧段原样保留。
        await callRoute(handler, postOf({ engineOrder: [] }));
        const written = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, any>;
        expect(written.providers).toEqual(legacy.providers);
        expect(written.provider).toBe('tavily');
        expect(written.engines?.tavily).toBeUndefined();
      });
    } finally {
      if (savedKey === undefined) delete process.env.TAVILY_API_KEY;
      else process.env.TAVILY_API_KEY = savedKey;
    }
  });

  it('reads a config left in the pre-rename directory, and still saves to the new one', async () => {
    // 新路径还没有文件、旧目录里却有配置：卡片若只认新路径，会把用户已保存的
    // 引擎与密钥显示成「什么都没有」。回退必须是只读的，保存写新路径。
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'modsearch-legacy-home-'));
    created.push(home);
    const legacy = path.join(home, '.modsearch', 'config.json');
    const current = path.join(home, '.searchfuse', 'config.json');
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    const legacyContents = JSON.stringify({
      engine: 'tavily',
      engines: { tavily: { apiKey: 'tvly-legacy' } },
    });
    fs.writeFileSync(legacy, legacyContents);

    const realHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    const savedKey = process.env.TAVILY_API_KEY;
    delete process.env.TAVILY_API_KEY;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    try {
      const plugin = (await import('../dsh/index.js')) as {
        apply: (ctx: unknown, config?: Record<string, unknown>) => void;
      };
      const stage = house();
      plugin.apply(stage.ctx as never, { mcp: false });
      const route = stage.routes['exact:/searchfuse/config'];
      const read = await callRoute(route, { method: 'GET', url: '/searchfuse/config' });
      expect(read.status).toBe(200);
      expect(read.body.engine).toBe('tavily');
      expect(
        (read.body.engines as Record<string, { hasKey: boolean }>).tavily.hasKey,
      ).toBe(true);

      const write = await callRoute(route, postOf({ engine: 'exa' }));
      expect(write.status).toBe(200);
      // 保存写新路径，旧文件一个字节都不动。
      expect(JSON.parse(fs.readFileSync(current, 'utf-8')).engine).toBe('exa');
      expect(fs.readFileSync(legacy, 'utf-8')).toBe(legacyContents);
      stage.unload();
    } finally {
      if (realHome.HOME === undefined) delete process.env.HOME;
      else process.env.HOME = realHome.HOME;
      if (realHome.USERPROFILE === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = realHome.USERPROFILE;
      if (savedKey === undefined) delete process.env.TAVILY_API_KEY;
      else process.env.TAVILY_API_KEY = savedKey;
    }
  });

  it('reports a broken config instead of treating it as empty', async () => {
    await withConfig('{ this is not json', async (handler, file) => {
      const read = await callRoute(handler, { method: 'GET', url: '/searchfuse/config' });
      // 500 而不是 409：失败的是服务端读文件，不是调用方的请求与资源状态
      // 冲突。409 会把人往「我的请求写错了」引，而这里该查的是那份坏文件。
      expect(read.status).toBe(500);
      expect(String(read.body.error)).toContain('JSON');
      const write = await callRoute(handler, postOf({ target: 'tavily', apiKey: 'x' }));
      expect(write.status).toBe(400);
      expect(fs.readFileSync(file, 'utf-8')).toBe('{ this is not json');
    });
  });

  it.runIf(CAN_SYMLINK)('refuses to write through a symlinked config file', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'modsearch-home-'));
    created.push(home);
    const real = path.join(home, 'real.json');
    const file = path.join(home, '.searchfuse', 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(real, JSON.stringify({ engine: 'tavily' }));
    fs.symlinkSync(real, file);
    const realHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    try {
        const plugin = (await import('../dsh/index.js')) as {
        apply: (ctx: unknown, config?: Record<string, unknown>) => void;
      };
      const stage = house();
      plugin.apply(stage.ctx as never, { mcp: false });
      const { status, body } = await callRoute(
        stage.routes['exact:/searchfuse/config'],
        postOf({ target: 'tavily', apiKey: 'tvly-x' }),
      );
      expect(status).toBe(400);
      expect(String(body.error)).toContain('symlink');
      expect(JSON.parse(fs.readFileSync(real, 'utf-8'))).toEqual({ engine: 'tavily' });
    } finally {
      process.env.HOME = realHome.HOME;
      process.env.USERPROFILE = realHome.USERPROFILE;
    }
  });

  it('writes with the same 0600 mode the CLI uses', async () => {
    await withConfig({ engine: '' }, async (handler, file) => {
      fs.chmodSync(file, 0o644);
      await callRoute(handler, postOf({ target: 'tavily', apiKey: 'tvly-x' }));
      if (process.platform !== 'win32') {
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      }
    });
  });

  it('reads an environment key as present without ever echoing it', async () => {
    process.env.TAVILY_API_KEY = 'tvly-from-env';
    try {
      await withConfig({ engine: '', engines: {} }, async (handler) => {
        const { body } = await callRoute(handler, { method: 'GET', url: '/searchfuse/config' });
        expect(JSON.stringify(body)).not.toContain('tvly-from-env');
        const engines = body.engines as Record<string, { hasKey: boolean; keySource: string }>;
        expect(engines.tavily.hasKey).toBe(true);
        expect(engines.tavily.keySource).toBe('env');
      });
    } finally {
      delete process.env.TAVILY_API_KEY;
    }
  });

  it('reports engine readiness from doctor, and says nothing rather than guessing', async () => {
    fakeCli(`
      if (process.argv[2] !== 'doctor' || process.argv[3] !== '--json') {
        process.exit(9);
      }
      console.log(JSON.stringify({
        roles: [
          {
            role: 'search',
            candidates: [
              { engine: 'firecrawl', ready: true, reason: 'keyless', keySource: null },
              {
                engine: 'tavily',
                ready: false,
                reason: 'no API key',
                fix: 'searchfuse config set tavily.apiKey <key>',
                keySource: null,
              },
            ],
          },
        ],
      }));
    `);
    await withConfig({ engine: '' }, async (handler) => {
      const { body } = await callRoute(handler, {
        method: 'GET',
        url: '/searchfuse/config?doctor=1',
      });
      const readiness = body.readiness as Array<Record<string, unknown>>;
      expect(readiness).toContainEqual(
        expect.objectContaining({ engine: 'firecrawl', ready: true }),
      );
      expect(readiness).toContainEqual(
        expect.objectContaining({
          engine: 'tavily',
          ready: false,
          keySource: null,
          // 修法提示必须一路透传到卡片：只报原因，用户就只看到「坏了」。
          fix: 'searchfuse config set tavily.apiKey <key>',
        }),
      );
    });

    fakeCli(`process.stderr.write('doctor exploded'); process.exit(1)`);
    await withConfig({ engine: '' }, async (handler) => {
      const { status, body } = await callRoute(handler, {
        method: 'GET',
        url: '/searchfuse/config?doctor=1',
      });
      // A failed probe must not fail the card: the readiness section simply
      // has nothing to show.
      expect(status).toBe(200);
      expect(body.readiness).toBe(null);
    });
  });

  it('takes firecrawl readiness from the search role when doctor lists fetch first', async () => {
    const fetchRole = {
      role: 'fetch',
      candidates: [
        {
          engine: 'firecrawl',
          ready: false,
          reason: 'fetch reason',
          fix: 'fetch-fix',
          keySource: null,
        },
      ],
    };
    const searchRole = {
      role: 'search',
      candidates: [
        { engine: 'firecrawl', ready: true, reason: 'search reason', keySource: 'file' },
      ],
    };
    for (const roles of [[fetchRole, searchRole], [searchRole, fetchRole]]) {
      fakeCli(`
        if (process.argv[2] !== 'doctor' || process.argv[3] !== '--json') {
          process.exit(9);
        }
        console.log(JSON.stringify({ roles: ${JSON.stringify(roles)} }));
      `);
      await withConfig({ engine: '' }, async (handler) => {
        const { status, body } = await callRoute(handler, {
          method: 'GET',
          url: '/searchfuse/config?doctor=1',
        });
        expect(status).toBe(200);
        const readiness = body.readiness as Array<Record<string, unknown>>;
        const firecrawl = readiness.find((entry) => entry.engine === 'firecrawl');
        expect(firecrawl).toMatchObject({
          engine: 'firecrawl',
          role: 'search',
          ready: true,
          reason: 'search reason',
          keySource: 'file',
        });
        expect(firecrawl?.fix).not.toBe('fetch-fix');
      });
    }
  });

  it('forgets the cached doctor verdict once a save has rewritten the config', async () => {
    // The probe costs a process start, so its answer is cached for a minute.
    // That minute is exactly when a user saves the key that makes an engine
    // ready, and a stale verdict would tell the card the engine is still unset.
    fakeCli(`
      const fs = require('fs');
      const path = require('path');
      const counter = path.join(__dirname, 'calls');
      const calls = (fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf-8')) : 0) + 1;
      fs.writeFileSync(counter, String(calls));
      console.log(JSON.stringify({
        roles: [{
          role: 'search',
          candidates: [{ engine: 'tavily', ready: calls > 1, reason: 'probe ' + calls, keySource: null }],
        }],
      }));
    `);
    await withConfig({ engine: '' }, async (handler) => {
      const probe = { method: 'GET', url: '/searchfuse/config?doctor=1' };
      const first = await callRoute(handler, probe);
      expect(first.body.readiness).toContainEqual(
        expect.objectContaining({ engine: 'tavily', ready: false }),
      );
      // Second read inside the window: the same answer, without paying again.
      const cached = await callRoute(handler, probe);
      expect(cached.body.readiness).toEqual(first.body.readiness);

      await callRoute(handler, postOf({ target: 'tavily', apiKey: 'tvly-new' }));
      const after = await callRoute(handler, probe);
      expect(after.body.readiness).toContainEqual(
        expect.objectContaining({ engine: 'tavily', ready: true }),
      );
    });
  });

  it('drops a doctor verdict that arrives after the plugin was unloaded', async () => {
    // 探测是 async 的：卸载不会取消在飞的那一次。它回来时若仍写回模块级
    // 缓存，下一代实例会在一分钟 TTL 内复用上一代的结果，而那一代可能
    // 已经换了配置甚至换了 web 服务。
    const counterDir = fs.mkdtempSync(path.join(os.tmpdir(), 'modsearch-doctor-epoch-'));
    const counter = path.join(counterDir, 'calls');
    fakeCli(`
      const fs = require('fs');
      const counter = ${JSON.stringify(counter)};
      const calls = (fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf-8')) : 0) + 1;
      fs.writeFileSync(counter, String(calls));
      setTimeout(() => {
        console.log(JSON.stringify({
          roles: [{
            role: 'search',
            candidates: [{ engine: 'tavily', ready: true, reason: 'probe ' + calls, keySource: null }],
          }],
        }));
      }, 300);
    `);
    try {
      await withConfig({ engine: '' }, async (handler, _file, stage) => {
        const plugin = (await import('../dsh/index.js')) as {
          apply: (ctx: unknown, config?: Record<string, unknown>) => void;
        };
        const probe = { method: 'GET', url: '/searchfuse/config?doctor=1' };
        // 第一代：请求发出但不等待，探测在飞。
        const first = callRoute(handler, probe);
        // 等假 CLI 真的被拉起（计数文件出现），确保探测入口已经记下代次。
        expect(await waitFor(() => fs.existsSync(counter), 2_000)).toBe(true);
        // 卸载这一代：缓存清空、代次 +1。
        stage.unload();
        plugin.apply(stage.ctx as never, { mcp: false });
        expect((await first).status).toBe(200);
        // 第二代再问一次。未修时上一代的结果已写回缓存，这里直接命中 TTL，
        // 假 CLI 不会被第二次拉起（计数停在 1）。
        const second = await callRoute(stage.routes['exact:/searchfuse/config'], probe);
        expect(second.status).toBe(200);
        const calls = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf-8')) : 0;
        expect(calls, '卸载后才完成的探测被下一代复用了').toBe(2);
        stage.unload();
      });
    } finally {
      fs.rmSync(counterDir, { recursive: true, force: true });
    }
  }, 20_000);

  it('kills the in-flight doctor probe when the plugin is unloaded', async () => {
    // 代次号只丢弃结果，不终止子进程：未接 abort 时，卸载后的 doctor
    // 子进程会活到自然结束（实测）。这里用「先记已启动、睡 3 秒再写完成
    // 标记」的假 CLI 观测它到底有没有被杀掉。
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modsearch-doctor-abort-'));
    const started = path.join(dir, 'started');
    const finished = path.join(dir, 'finished');
    fakeCli(`
      const fs = require('fs');
      fs.writeFileSync(${JSON.stringify(started)}, '1');
      setTimeout(() => {
        fs.writeFileSync(${JSON.stringify(finished)}, '1');
        console.log(JSON.stringify({ roles: [] }));
      }, 3000);
    `);
    try {
      await withConfig({ engine: '' }, async (handler, _file, stage) => {
        const probe = { method: 'GET', url: '/searchfuse/config?doctor=1' };
        // 探测在飞，不等它。
        const first = callRoute(handler, probe);
        // 等假 CLI 真的被拉起，确保探测已经拿到当前的取消器。
        expect(await waitFor(() => fs.existsSync(started), 2_000)).toBe(true);
        stage.unload();
        expect((await first).status).toBe(200);
        // 3.5 秒后再看：子进程若没被杀，它会在第 3 秒写出完成标记。
        await new Promise((resolve) => setTimeout(resolve, 3_500));
        expect(fs.existsSync(finished), '卸载后 doctor 子进程仍在跑').toBe(false);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it('keeps search on a host that serves no settings service', async () => {
    // 0.3 线 SettingsForms 没有 register，插件也不再请求 settings：
    // 一个不提供该服务的 profile 不能拦住加载。
    const plugin = (await import('../dsh/index.js')) as {
      apply: (ctx: unknown, config?: Record<string, unknown>) => void;
    };
    const stage = house();
    plugin.apply(stage.ctx as never, { mcp: false });
    expect(stage.injected).not.toContainEqual(['settings']);
    expect(stage.routes['exact:/searchfuse/config']).toBeDefined();
    expect([...stage.tools.keys()]).toEqual([]);
    expect(stage.providers).toHaveLength(1);
  });

  it('takes the route down with the plugin, so switching it back on serves it again', async () => {
    // The Plugins page switches a bundle off and on without restarting dsh.
    // A route left behind kept reading and writing the config file for a
    // plugin that was off, and made the next registration a duplicate.
    const plugin = (await import('../dsh/index.js')) as {
      apply: (ctx: unknown, config?: Record<string, unknown>) => void;
    };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const stage = house();
      plugin.apply(stage.ctx as never, { mcp: false });
      expect(stage.routes['exact:/searchfuse/config']).toBeDefined();
      stage.unload();
      expect(stage.routes['exact:/searchfuse/config']).toBeUndefined();
      plugin.apply(stage.ctx as never, { mcp: false });
      expect(stage.routes['exact:/searchfuse/config']).toBeDefined();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  it('unregisters the search provider on unload, so switching it back on re-registers', async () => {
    // 真宿主的 registerSearchProvider 把注册挂在 WebRuntime 自己的 ctx 上，
    // 返回的 disposer 是插件唯一的注销通道，同 id 重复注册会直接抛错。
    // 插件若丢掉这个 disposer，Plugins 页不重启地关掉再打开就会撞名。
    const plugin = (await import('../dsh/index.js')) as {
      apply: (ctx: unknown, config?: Record<string, unknown>) => void;
    };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const stage = house();
      plugin.apply(stage.ctx as never, { mcp: false });
      expect(stage.providers).toHaveLength(1);
      stage.unload();
      expect(stage.providers).toHaveLength(0);
      plugin.apply(stage.ctx as never, { mcp: false });
      expect(stage.providers).toHaveLength(1);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  it('registers the fetch provider under the id the patch pins, and takes it back on unload', async () => {
    // 这条用例守住「默认替代」的两个必要环节：注册本身，以及 disposer 被
    // 真的持有。id 必须等于 cordis.patch.yml 里 fetchProvider 的值，否则
    // 宿主的 resolveProvider 会报 configured provider missing，web_fetch
    // 直接不可用——两边写死同一个字符串的好处就是这里能断言。
    const plugin = (await import('../dsh/index.js')) as {
      apply: (ctx: unknown, config?: Record<string, unknown>) => void;
    };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const stage = house();
      plugin.apply(stage.ctx as never, { mcp: false });
      expect(stage.fetchProviders).toHaveLength(1);
      expect(stage.fetchProviders[0].id).toBe('searchfuse');
      expect(stage.fetchProviders[0].title).toBe('SearchFuse');
      stage.unload();
      expect(stage.fetchProviders).toHaveLength(0);
      plugin.apply(stage.ctx as never, { mcp: false });
      expect(stage.fetchProviders).toHaveLength(1);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  it('skips the fetch provider when the plugin config switches it off', async () => {
    const stage = house();
    const plugin = (await import('../dsh/index.js')) as {
      apply: (ctx: unknown, config?: Record<string, unknown>) => void;
    };
    plugin.apply(stage.ctx as never, { mcp: false, fetchProvider: false });
    expect(stage.fetchProviders).toHaveLength(0);
    expect(stage.providers).toHaveLength(1);
  });

  it('keeps the fetch provider available before its adapter finishes loading', async () => {
    const plugin = (await import('../dsh/index.js')) as {
      apply: (ctx: unknown, config?: Record<string, unknown>) => void;
    };
    const stage = house();
    plugin.apply(stage.ctx as never, { mcp: false });
    expect(stage.fetchProviders).toHaveLength(1);
    // 适配器是异步 import 的，apply 刚返回时它必然还没就位。旧实现此时回答
    // false，而 patch 钉死了 fetchProvider：宿主对「已配置但不可用」直接报
    // WEB_PROVIDER_CONFIGURED_UNAVAILABLE，不会退回 http。注册成功就必须
    // 如实回答可用，真正的失败在 fetch 里说。
    expect(stage.fetchProviders[0].available()).toBe(true);
  });

  it('reports the real reason when the fetch adapter cannot be loaded, and recovers after a rebuild', async () => {
    vi.resetModules();
    vi.doMock('../dist/web-fetch-provider.js', () => {
      throw new Error('adapter exploded');
    });
    try {
      const plugin = (await import('../dsh/index.js')) as {
        apply: (ctx: unknown, config?: Record<string, unknown>) => void;
      };
      const stage = house();
      plugin.apply(stage.ctx as never, { mcp: false });
      const provider = stage.fetchProviders[0] as unknown as {
        fetch: (request: { url: string }, signal?: AbortSignal) => Promise<unknown>;
      };
      // 旧实现的固定文案「抓页适配器未能加载」不带原因；新实现把 import 的
      // 真实错误拼进消息，用户与日志才知道该查哪里。
      await expect(provider.fetch({ url: 'https://example.com' })).rejects.toThrow(
        /adapter exploded/,
      );

      // 补跑构建之后：同一个 provider 实例的下一次 fetch 必须重新 import。
      // 旧实现在失败后仍复用已兑现的 loading，第二次永远拿到第一次的错误。
      vi.doMock('../dist/web-fetch-provider.js', () => ({
        runFetchChain: async () => ({ output: {} }),
        toWebFetchProvider: () => ({
          id: 'searchfuse',
          available: () => true,
          fetch: async (request: { url: string }) => ({
            url: request.url,
            statusCode: 200,
            body: { kind: 'text', content: 'recovered' },
            truncated: false,
          }),
        }),
      }));
      // 清掉失败那次留下的模块缓存；**不要**重新 import dsh/index.js，
      // 继续复用同一个 provider 实例，测的才是 loading 的重置。
      vi.resetModules();
      await expect(provider.fetch({ url: 'https://example.com' })).resolves.toMatchObject({
        statusCode: 200,
      });
    } finally {
      vi.doUnmock('../dist/web-fetch-provider.js');
      vi.resetModules();
    }
  });

  it('runs fetch once the adapter module has loaded', async () => {
    vi.resetModules();
    vi.doMock('../dist/web-fetch-provider.js', () => ({
      runFetchChain: async () => ({ output: {} }),
      toWebFetchProvider: () => ({
        id: 'searchfuse',
        available: () => true,
        fetch: async (request: { url: string }) => ({
          url: request.url,
          statusCode: 200,
          body: { kind: 'text', content: 'hi' },
          truncated: false,
        }),
      }),
    }));
    try {
      const plugin = (await import('../dsh/index.js')) as {
        apply: (ctx: unknown, config?: Record<string, unknown>) => void;
      };
      const stage = house();
      plugin.apply(stage.ctx as never, { mcp: false });
      const provider = stage.fetchProviders[0] as unknown as {
        fetch: (request: { url: string }, signal?: AbortSignal) => Promise<unknown>;
      };
      await expect(provider.fetch({ url: 'https://example.com' })).resolves.toMatchObject({
        url: 'https://example.com',
        statusCode: 200,
      });
    } finally {
      vi.doUnmock('../dist/web-fetch-provider.js');
      vi.resetModules();
    }
  });

  it('re-registers the web providers when the web service is rebuilt', async () => {
    // 旧实现只在 apply 时读一次 ctx.get('web') 并注册：web 服务重建后，旧注册
    // 随旧作用域撤销，而插件不会重跑，搜索与抓页一起静默消失。改成在
    // ctx.inject(['web']) 的子作用域里注册后，服务重建会让回调在新作用域重跑。
    const plugin = (await import('../dsh/index.js')) as {
      apply: (ctx: unknown, config?: Record<string, unknown>) => void;
    };
    const registered: string[] = [];
    const disposed: string[] = [];
    const webInjects: Array<(scope: unknown) => void> = [];
    const ctx = {
      tools: { register: () => () => {} },
      inject: (deps: string[], run: (scope: unknown) => void) => {
        if (deps.includes('web')) webInjects.push(run);
      },
      effect: (execute: () => () => void) => execute(),
    };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      plugin.apply(ctx as never, { mcp: false });
      // 搜索与抓页各注册一次，各有一个随 web 服务重建的回调。
      expect(webInjects).toHaveLength(2);
      const makeScope = (generation: number, sink: Array<() => void>) => ({
        web: {
          registerSearchProvider: (provider: { id: string }) => {
            registered.push(`search:${provider.id}:${generation}`);
            return () => disposed.push(`search:${provider.id}:${generation}`);
          },
          registerFetchProvider: (provider: { id: string }) => {
            registered.push(`fetch:${provider.id}:${generation}`);
            return () => disposed.push(`fetch:${provider.id}:${generation}`);
          },
        },
        effect: (execute: () => () => void) => {
          const dispose = execute();
          sink.push(dispose);
          return dispose;
        },
      });
      const first: Array<() => void> = [];
      for (const run of webInjects) run(makeScope(1, first));
      expect(registered).toEqual(['search:modsearch:1', 'fetch:searchfuse:1']);
      // web 服务重建：旧作用域被销毁，它持有的 effect disposer 全部执行。
      for (const dispose of first.splice(0).reverse()) dispose();
      expect(disposed).toEqual(['fetch:searchfuse:1', 'search:modsearch:1']);
      const second: Array<() => void> = [];
      for (const run of webInjects) run(makeScope(2, second));
      expect(registered).toEqual([
        'search:modsearch:1',
        'fetch:searchfuse:1',
        'search:modsearch:2',
        'fetch:searchfuse:2',
      ]);
    } finally {
      errors.mockRestore();
    }
  });

  it('disposes the inject child fiber when hosts.dsh.enabled goes off, so a web rebuild registers once', async () => {
    // ctx.inject 每次都新建子 fiber；只执行 provider 的 effect disposer 不撤销
    // 子 fiber，反复关开开关会累积一串旧回调，web 重建时它们对同一 id 重复注册。
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await withConfig(
        { engine: '', hosts: { dsh: { enabled: true } } },
        async (_handler, file, stage) => {
          const liveWeb = () =>
            stage.injectFibers.filter((fiber) => fiber.live && fiber.deps.includes('web'));
          expect(liveWeb()).toHaveLength(2);
          // 关→开两轮：每轮都由监视器触发 syncHostProviders。
          for (const enabled of [false, true, false, true]) {
            fs.writeFileSync(file, JSON.stringify({ engine: '', hosts: { dsh: { enabled } } }));
            await vi.advanceTimersByTimeAsync(6_000);
          }
          // 两轮之后只剩最新一代的两个子 fiber 还活着。
          expect(liveWeb()).toHaveLength(2);
          // 模拟 web 重建：宿主只会在仍存活的作用域上重跑回调。未修时 6 个
          // 回调全部存活，第二个就撞上同 id 重复注册。
          const seen = new Set<string>();
          const register = (kind: string) => (provider: { id: string }) => {
            const key = `${kind}:${provider.id}`;
            if (seen.has(key)) throw new Error(`duplicate ${key}`);
            seen.add(key);
            return () => {};
          };
          const scope = {
            web: {
              registerSearchProvider: register('search'),
              registerFetchProvider: register('fetch'),
            },
            effect: (execute: () => () => void) => execute(),
          };
          for (const fiber of liveWeb()) fiber.run(scope);
          expect([...seen].sort()).toEqual(['fetch:searchfuse', 'search:modsearch']);
          stage.unload();
        },
      );
    } finally {
      vi.useRealTimers();
    }
  }, 20_000);

  it('skips both providers but keeps the route and tools when hosts.dsh.enabled is false', async () => {
    // 三宿主 spec §6.1：hosts.dsh.enabled=false 只关 provider，不早退整个 apply。
    await withConfig({ hosts: { dsh: { enabled: false } } }, async (handler, _file, stage) => {
      expect(handler).toBeDefined();
      expect(stage.providers).toHaveLength(0);
      expect(stage.fetchProviders).toHaveLength(0);
    });
  });


  it('registers neither the route nor the namespace when the card is switched off', async () => {
    await withConfig(
      { engine: '' },
      async (handler, _file, stage) => {
        // No route means dsh answers 404, which is how the browser half knows
        // to stand down instead of rendering a broken card.
        expect(handler).toBeUndefined();
      },
      { settingsCard: false },
    );
  });
});

describe('engine tool hot reload', () => {
  it('agrees with exposeOf on string booleans for expose.tool', async () => {
    // 同一份配置三处两种解释是这批插件的复发缺陷：卡片（client.ts）与
    // src/config.ts 的 exposeOf 都做字符串布尔归一，注册侧却曾只认严格
    // true。手写 "tool": "true" 时卡片显示已开、实际不建工具、重载签名
    // 也认为没变。这个矩阵把两侧的判定钉在一起：任一处改回 `!== true`
    // 都会红。
    for (const value of [true, 'true', false, 'false'] as const) {
      const expected = exposeOf({ expose: { tool: value } } as Parameters<typeof exposeOf>[0]).tool;
      await withConfig(
        { engine: 'exa', engines: { exa: { expose: { tool: value } } } },
        async (_handler, _file, stage) => {
          expect(
            [...stage.tools.keys()],
            `expose.tool=${JSON.stringify(value)}`,
          ).toEqual(expected ? ['exa_search'] : []);
        },
      );
    }
  });

  it('removes the tool when expose.tool flips from a string boolean to false', async () => {
    // 签名与注册必须同一判据：签名只认严格 true 时，"true" -> false 这一步
    // 签名不变（false -> false），重载被跳过，工具永远留着。
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await withConfig(
        { engine: 'exa', engines: { exa: { expose: { tool: 'true' } } } },
        async (_handler, file, stage) => {
          expect([...stage.tools.keys()]).toEqual(['exa_search']);
          fs.writeFileSync(
            file,
            JSON.stringify({ engine: 'exa', engines: { exa: { expose: { tool: false } } } }),
          );
          await vi.advanceTimersByTimeAsync(6_000);
          expect([...stage.tools.keys()]).toEqual([]);
        },
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('declares engine tools independent of the execution host', async () => {
    // 省略 host 等于只允许本地宿主：远程调用在策略判定之前就报
    // HOST_UNSUPPORTED。独立引擎工具不接受目标机器，因此在任何宿主选择下
    // 都应可运行（官方 web_search / web_fetch 同样声明 independent）。
    await withConfig(
      { engine: 'tavily', engines: { tavily: { expose: { tool: true } } } },
      async (_handler, _file, stage) => {
        expect(stage.tools.get('tavily_search')?.host).toBe('independent');
      },
    );
  });

  it('replaces the engine tools when the config file names a different engine', async () => {
    // Web users have no terminal, so `expose.tool` is switched from the card.
    // Without this, flipping it took a restart to show up.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await withConfig(
        { engine: 'tavily', engines: { tavily: { expose: { tool: true } } } },
        async (_handler, file, stage) => {
          // 初始注册：哪台机器都还没有文件时，这里就该已经有工具了。
          expect([...stage.tools.keys()].sort()).toEqual(['tavily_search']);

          // 换成 exa：模拟用户从卡片上关掉 tavily、打开 exa 之后落盘的那份文件。
          fs.writeFileSync(
            file,
            JSON.stringify({ engine: 'exa', engines: { exa: { expose: { tool: true } } } }),
          );
          // 不再用 utimesSync 前推时间戳。那是在替产品规避：判据只看 mtime 时，
          // 「同毫秒内的第二次写入」会漏判，测试于是亲手把 mtime 改掉来让自己
          // 通过。产品已把 size 并入判据，这里就按真实写入验证。
          await vi.advanceTimersByTimeAsync(6_000);

          expect([...stage.tools.keys()].sort()).toEqual(['exa_search']);
        },
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries the engine tools after a registration failure instead of early-exiting', async () => {
    // lastSignature 曾在注册循环之前就写死：任一 register 抛错后，下一轮
    // 同签名直接早退，剩余引擎的工具永久消失。
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await withConfig(
        { engine: 'tavily', engines: { tavily: { expose: { tool: true } } } },
        async (_handler, file, stage) => {
          expect([...stage.tools.keys()].sort()).toEqual(['tavily_search']);

          const originalRegister = stage.ctx.tools.register;
          let failNext = true;
          stage.ctx.tools.register = ((definition: RegisteredTool) => {
            if (failNext) {
              failNext = false;
              throw new Error('host refused the tool');
            }
            return originalRegister(definition);
          }) as typeof stage.ctx.tools.register;

          // 换成 exa：这一轮先撤掉旧工具，注册 exa_search 时抛错。
          fs.writeFileSync(
            file,
            JSON.stringify({ engine: 'exa', engines: { exa: { expose: { tool: true } } } }),
          );
          await vi.advanceTimersByTimeAsync(6_000);
          expect([...stage.tools.keys()]).toEqual([]);

          // 同签名（apiKey 不进签名）、不同体积：必须重新尝试并成功注册。
          fs.writeFileSync(
            file,
            JSON.stringify({
              engine: 'exa',
              engines: { exa: { expose: { tool: true }, apiKey: 'k' } },
            }),
          );
          await vi.advanceTimersByTimeAsync(6_000);
          expect([...stage.tools.keys()].sort()).toEqual(['exa_search']);
        },
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the tools alone when only a key changed', async () => {
    // 换一把密钥不该让工具在屏幕上消失又出现一次：用户是看着这个列表点
    // 下去的，工具忽隐忽现等于界面上出现了一次假故障。
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await withConfig(
        { engine: 'tavily', engines: { tavily: { apiKey: 'first', expose: { tool: true } } } },
        async (_handler, file, stage) => {
          expect([...stage.tools.keys()].sort()).toEqual(['tavily_search']);
          let reRegistered = 0;
          const original = stage.tools.get('tavily_search');
          stage.tools.set = ((key: string, value: RegisteredTool) => {
            reRegistered += 1;
            return Map.prototype.set.call(stage.tools, key, value);
          }) as typeof stage.tools.set;

          fs.writeFileSync(
            file,
            JSON.stringify({
              engine: 'tavily',
              engines: { tavily: { apiKey: 'second', expose: { tool: true } } },
            }),
          );
          // 与上一条同理，不再前推 mtime。这条要验的是「被通知了但没重建」，
          // 前提就是产品真的发现了这次写入。
          await vi.advanceTimersByTimeAsync(6_000);

          expect(reRegistered).toBe(0);
          expect(stage.tools.get('tavily_search')).toBe(original);
        },
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('replaces the tool name when the config writes it under an alias key', async () => {
    // 注册用 fileSettingsFor 按别名聚合，签名却曾直接读 engines[name]。
    // 于是配置写成 `engines.Exa` 时签名恒为空，改名永远不触发重建。
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await withConfig(
        { engine: 'Exa', engines: { Exa: { expose: { tool: true }, toolName: 'first_name' } } },
        async (_handler, file, stage) => {
          expect([...stage.tools.keys()]).toEqual(['first_name']);
          // 别名键下改名：签名必须跟着变，工具才重建。
          fs.writeFileSync(
            file,
            JSON.stringify({ engine: 'Exa', engines: { Exa: { expose: { tool: true }, toolName: 'second_name' } } }),
          );
          await vi.advanceTimersByTimeAsync(6_000);
          expect([...stage.tools.keys()]).toEqual(['second_name']);
        },
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('registers a default-off engine tool when the config turns it on', async () => {
    // antigravity-cli 在 OFF_UNLESS_ENABLED 里：没写 enabled 时算关。签名曾用
    // `coerceBoolean(settings.enabled) !== false`，未设置时算成 true，于是
    // 「从关到开」这一步签名不变、重载被跳过，工具永远不出现。
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await withConfig(
        // 初始状态是「已经勾了工具形态、但还没开」：这是用户真实的中间态。
        // 只有把 enabled 这一位翻转，才验得到签名对默认关闭引擎的判定。
        {
          engine: 'exa',
          engines: {
            exa: { expose: { tool: true } },
            'antigravity-cli': { expose: { tool: true } },
          },
        },
        async (_handler, file, stage) => {
          expect([...stage.tools.keys()]).toEqual(['exa_search']);
          // 只加 enabled:true，expose.tool 保持原样。签名若用
          // `coerceBoolean(settings.enabled) !== false`，未设置时算成 true，
          // 打开之后仍是 true——签名不变，重载被跳过，工具永远不出现。
          fs.writeFileSync(
            file,
            JSON.stringify({
              engine: 'exa',
              engines: {
                exa: { expose: { tool: true } },
                'antigravity-cli': { enabled: true, expose: { tool: true } },
              },
            }),
          );
          await vi.advanceTimersByTimeAsync(6_000);
          expect([...stage.tools.keys()].sort()).toEqual(['antigravity-cli_search', 'exa_search']);
        },
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips an engine tool name the host already registered instead of failing apply', async () => {
    // 真宿主的 tools.register 对重名会抛，而 apply 对初始 reload 没有
    // try/catch：一个重名就让整个插件加载失败，连搜索 provider 一起消失。
    // MCP 路径对同一风险早有预检，引擎工具路径也必须有一份同判据的。
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'modsearch-home-'));
    created.push(home);
    const file = path.join(home, '.searchfuse', 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        engines: { tavily: { expose: { tool: true } }, exa: { expose: { tool: true } } },
      }),
    );
    const realHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const plugin = (await import('../dsh/index.js')) as {
        apply: (ctx: unknown, config?: Record<string, unknown>) => void;
      };
      const tools = new Map<string, RegisteredTool>();
      // 宿主里已经有同名工具（别的插件先注册了）。
      tools.set('tavily_search', { name: 'tavily_search' } as RegisteredTool);
      const ctx = {
        tools: {
          get: (name: string) => tools.get(name),
          register: (definition: RegisteredTool) => {
            // 复现真宿主的语义：重名直接抛。
            if (tools.has(definition.name)) {
              throw new Error(`tool "${definition.name}" is already registered`);
            }
            tools.set(definition.name, definition);
            return () => tools.delete(definition.name);
          },
        },
        effect: (execute: () => () => void) => execute(),
      };
      expect(() =>
        plugin.apply(ctx, {
          searchProvider: false,
          fetchProvider: false,
          mcp: false,
          settingsCard: false,
        }),
      ).not.toThrow();
      await flushAsyncReload();
      // 被占的那个跳过，其余照常注册。
      expect([...tools.keys()].sort()).toEqual(['exa_search', 'tavily_search']);
      expect(errors.mock.calls.map((call) => String(call[0])).join('\n')).toContain(
        'is already registered by the host',
      );
    } finally {
      if (realHome.HOME === undefined) delete process.env.HOME;
      else process.env.HOME = realHome.HOME;
      if (realHome.USERPROFILE === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = realHome.USERPROFILE;
      errors.mockRestore();
    }
  });
});

describe('mcp tool hot reload', () => {
  it('reserves a string-boolean expose.tool name so an MCP server cannot take it', async () => {
    // engineToolNames 是曝光矩阵的第三个判据：它决定 MCP 注册时要保留哪些
    // 名字。只认严格 true 时，手写 "tool": "true" 的引擎工具名没被保留，
    // MCP 服务器可以抢注同一个名字。
    vi.resetModules();
    const reserved: string[][] = [];
    vi.doMock('../dist/mcp-registry.js', () => ({
      registerMcpServers: async (_ctx: unknown, options: { reservedNames?: string[] }) => {
        reserved.push(options.reservedNames ?? []);
        return { reports: [], disposeTools: () => {}, closeAll: async () => {} };
      },
    }));
    try {
      await withConfig(
        {
          engine: 'exa',
          engines: { exa: { expose: { tool: 'true' }, toolName: 'exa_custom' } },
          mcp: { srv: { transport: 'streamable-http', url: 'http://127.0.0.1:1/mcp', proxy: null } },
        },
        async (_handler, _file, stage) => {
          expect(await waitFor(() => reserved.length === 1, 5_000)).toBe(true);
          expect(reserved[0]).toContain('exa_custom');
          stage.unload();
        },
        { mcp: true },
      );
    } finally {
      vi.doUnmock('../dist/mcp-registry.js');
      vi.resetModules();
    }
  }, 30_000);

  it('clears the failed-connect retry timer once a later reload succeeds', async () => {
    // 失败重试定时器只在自身触发和卸载时清理。一次成功的配置重载若不清它，
    // 30 秒后回调仍会 force 重连，把已经健康的会话全量 disposeTools + closeAll。
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.resetModules();
    const attempts: number[] = [];
    vi.doMock('../dist/mcp-registry.js', () => ({
      registerMcpServers: async () => {
        attempts.push(attempts.length + 1);
        return {
          // 第一次握手失败 → 排下 30 秒重试；之后成功。
          reports:
            attempts.length === 1
              ? [{ serverKey: 'flaky', error: 'handshake failed' }]
              : [{ serverKey: 'flaky' }],
          disposeTools: () => {},
          closeAll: async () => {},
        };
      },
    }));
    try {
      await withConfig(
        {
          mcp: {
            flaky: { transport: 'streamable-http', url: 'http://127.0.0.1:1/mcp', proxy: null },
          },
        },
        async (_handler, file, stage) => {
          expect(await waitFor(() => attempts.length === 1, 5_000)).toBe(true);
          // 改配置让签名变化，触发一次成功的注册。
          fs.writeFileSync(
            file,
            JSON.stringify({
              mcp: {
                flaky: { transport: 'streamable-http', url: 'http://127.0.0.1:2/mcp', proxy: null },
              },
            }),
          );
          await vi.advanceTimersByTimeAsync(6_000);
          expect(await waitFor(() => attempts.length === 2, 5_000)).toBe(true);
          // 再推进 31 秒：未修时排队的重试会触发第三次注册。
          await vi.advanceTimersByTimeAsync(31_000);
          await waitFor(() => attempts.length > 2, 1_000);
          expect(attempts).toHaveLength(2);
          stage.unload();
        },
        { mcp: true },
      );
    } finally {
      vi.doUnmock('../dist/mcp-registry.js');
      vi.resetModules();
      vi.useRealTimers();
    }
  }, 30_000);

  it('rebuilds the session when only the headers change', async () => {
    // 改凭据（headers）不改变「哪些工具存在」，早先因此不触发重建：旧会话
    // 继续用旧凭据，故障只表现为 401。这里断言旧连接先被释放、新连接拿到
    // 新 headers。
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.resetModules();
    const rounds: Array<Record<string, { headers?: Record<string, string> }>> = [];
    const disposed: number[] = [];
    const closed: number[] = [];
    vi.doMock('../dist/mcp-registry.js', () => ({
      registerMcpServers: async (
        _ctx: unknown,
        options: { servers: Record<string, { headers?: Record<string, string> }> },
      ) => {
        rounds.push(options.servers);
        const round = rounds.length;
        return {
          reports: [],
          disposeTools: () => disposed.push(round),
          closeAll: async () => {
            closed.push(round);
          },
        };
      },
    }));
    try {
      const base = { transport: 'streamable-http', url: 'http://127.0.0.1:1/mcp', proxy: null };
      await withConfig(
        { mcp: { srv: { ...base, headers: { Authorization: 'Bearer old' } } } },
        async (_handler, file, stage) => {
          expect(await waitFor(() => rounds.length === 1, 5_000)).toBe(true);
          fs.writeFileSync(
            file,
            JSON.stringify({ mcp: { srv: { ...base, headers: { Authorization: 'Bearer new' } } } }),
          );
          await vi.advanceTimersByTimeAsync(6_000);
          expect(await waitFor(() => rounds.length === 2, 5_000)).toBe(true);
          // 旧的一代先走：先释放工具与会话，再注册新的。
          expect(disposed).toEqual([1]);
          expect(closed).toEqual([1]);
          expect(rounds[1]?.srv?.headers).toEqual({ Authorization: 'Bearer new' });
          stage.unload();
        },
        { mcp: true },
      );
    } finally {
      vi.doUnmock('../dist/mcp-registry.js');
      vi.resetModules();
      vi.useRealTimers();
    }
  }, 30_000);

  it('re-registers with the new config when it changes during a handshake', async () => {    // 握手窗口最长数十秒。监视器在 onChange 之前就更新了指纹，同一次保存
    // 不会再触发；注册侧若没有脏标记，这次变更就被静默丢弃，工具停在旧
    // 配置上。这里让第一次 initialize 故意拖延，在它完成之前改写配置。
    const server = await startDelayedMcpServer({ delayMs: 8_000, advertised: ['alpha'] });
    try {
      await withConfig(
        {
          mcp: {
            // 默认集合会连真实端点：这里显式关掉，只留本地服务。
            context7: { enabled: false },
            grep: { enabled: false },
            old: { transport: 'streamable-http', url: server.url, proxy: null },
          },
        },
        async (_handler, file, stage) => {
          fs.writeFileSync(
            file,
            JSON.stringify({
              mcp: {
                context7: { enabled: false },
                grep: { enabled: false },
                fresh: { transport: 'streamable-http', url: server.url, proxy: null },
              },
            }),
          );
          // 监视器 5 秒轮询一次；握手 8 秒后完成。窗口足够宽。
          const settled = await waitFor(() => stage.tools.has('mcp__fresh__alpha'), 20_000);
          expect(settled, '握手期间的配置变更被丢弃了：工具仍停在旧配置').toBe(true);
          expect([...stage.tools.keys()]).toEqual(['mcp__fresh__alpha']);
          stage.unload();
        },
        // 这条用例本身就是在测 MCP 注册。
        { mcp: true },
      );
    } finally {
      await server.close();
    }
  }, 40_000);
});

describe('mcp defaults', () => {
  it('registers a default server the file only switched on, against the default endpoint', async () => {
    // 文件里只写 {context7:{enabled:true}} 时，registry 必须拿到默认端点：
    // settle 早先直接读 config.mcp，url 是 undefined，握手在 new URL() 处就炸，
    // 卡片却把 context7 显示成「默认注册」。这里用一个假网络把真实
    // registry/protocol 跑起来，断言实际请求打的正是默认端点。
    const savedProxy = {
      http_proxy: process.env.http_proxy,
      HTTP_PROXY: process.env.HTTP_PROXY,
      https_proxy: process.env.https_proxy,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      no_proxy: process.env.no_proxy,
      NO_PROXY: process.env.NO_PROXY,
    };
    for (const key of Object.keys(savedProxy)) delete process.env[key];
    const seen: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: { method?: string; body?: string }) => {
        seen.push(String(input));
        if (init?.method === 'DELETE') return new Response('', { status: 405 });
        const message = init?.body
          ? (JSON.parse(init.body) as { id?: unknown; method?: string })
          : {};
        const reply = (result: unknown) =>
          new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        if (message.method === 'initialize') {
          return reply({
            protocolVersion: '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'stub', version: '1' },
          });
        }
        if (message.method === 'notifications/initialized') {
          return new Response('', { status: 202 });
        }
        if (message.method === 'tools/list') {
          return reply({ tools: [{ name: 'lookup', inputSchema: { type: 'object' } }] });
        }
        return new Response('{}', { status: 400 });
      }),
    );
    try {
      await withConfig(
        { mcp: { context7: { enabled: true }, grep: { enabled: false } } },
        async (_handler, _file, stage) => {
          const settled = await waitFor(() => stage.tools.has('mcp__context7__lookup'), 10_000);
          expect(settled, '默认项只写了 enabled，registry 却没拿到默认可用的端点').toBe(true);
          expect(seen.length).toBeGreaterThan(0);
          expect(seen.every((url) => url === 'https://mcp.context7.com/mcp')).toBe(true);
          stage.unload();
        },
        { mcp: true },
      );
    } finally {
      vi.unstubAllGlobals();
      for (const [key, value] of Object.entries(savedProxy)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }, 20_000);
});

describe('dsh plugin config switches', () => {
  it('registers nothing when every surface is switched off', async () => {
    const { tools, providers } = await load({ searchProvider: false });
    expect(tools.size).toBe(0);
    expect(providers).toHaveLength(0);
  });

  it('stays a tools-only plugin when the web seam surface moved', async () => {
    // 这条用例曾经直接调 plugin.apply，因此它绕过了 inject 这道闸：真宿主里
    // `web` 一旦写进 inject，headless 宿主上 apply 根本不会执行，而这个测试
    // 照样绿。改成走真实 cordis fiber，让 fibre 自己决定 apply 跑不跑。
    const plugin = (await import('../dsh/index.js')) as {
      inject: string[];
      apply: (ctx: unknown, config?: Record<string, unknown>) => void;
      name: string;
    };
    const root = new Context();
    const tools = new Map<string, RegisteredTool>();
    root.provide('tools', {
      register: (definition: RegisteredTool) => {
        tools.set(definition.name, definition);
      },
    });
    // `web` 存在但不带 registerSearchProvider：接口迁移后的那一代宿主。
    root.provide('web', {});
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fiber = root.plugin({
      name: 'searchfuse-under-test',
      inject: plugin.inject,
      apply: (ctx: unknown) => plugin.apply(ctx, { mcp: false }),
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    try {
      // 插件本身只声明 tools，所以即使宿主有 web，这条也仍是「工具插件」。
      expect(plugin.inject).toEqual(['tools']);
      expect(fiber?.state).toBe(2);
      expect(errors.mock.calls.map((call) => String(call[0])).join('\n')).toContain(
        'web seam has no registerSearchProvider',
      );
    } finally {
      errors.mockRestore();
    }
  });

  it('is activated by a tools-only host because web is not a hard dependency', async () => {
    // 这条守住 S2-3 的根因：inject 写 ['tools','web'] 时，只有 tools 的
    // headless 宿主会让 fiber 停在 PENDING、apply 一次都不跑（实测
    // fiber.state=0）。把 web 移出 inject 之后，state 必须是 ACTIVE。
    const plugin = (await import('../dsh/index.js')) as {
      inject: string[];
      apply: (ctx: unknown, config?: Record<string, unknown>) => void;
    };
    const root = new Context();
    let applied = 0;
    root.provide('tools', { register: () => () => {} });
    const fiber = root.plugin({
      name: 'searchfuse-headless',
      inject: plugin.inject,
      apply: (ctx: unknown) => {
        applied += 1;
        plugin.apply(ctx, { mcp: false });
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    // 0 = PENDING，2 = ACTIVE（见 cordis lib/types/fiber.d.ts）。
    expect(applied).toBe(1);
    expect(fiber?.state).toBe(2);
  });

  it('keeps search on a headless host without webServer or settings', async () => {
    // Headless profiles have neither webServer nor settings. The settings card is
    // the only thing that may go missing there; search stays available.
    const { tools, providers } = await load();
    expect([...tools.keys()]).toEqual([]);
    expect(providers).toHaveLength(1);
  });
});

describe('dsh plugin cancellation semantics', () => {
  it('treats an already-aborted signal as a cancellation, not an unreachable service', async () => {
    // 不启动任何 stub 服务：让路径必然走「连不上 → 尝试唤醒」那条分支。
    // 传一个已经 abort 的 signal，旧实现会把它吞成 undefined，最终抛出
    // 「service is not reachable」，把用户主动取消伪装成基础设施故障。
    const { providers } = await load({ servePort: 59_999 });
    const controller = new AbortController();
    controller.abort();
    let message = '';
    try {
      await providers[0].search({ query: 'anything' }, controller.signal);
    } catch (error) {
      message = (error as Error).message ?? '';
    }
    // 取消路径的核心契约是「不要伪装成基础设施故障」。错误消息的具体措辞
    // 取决于 Node 的 AbortError（"this operation was aborted"）或我们自己的
    // "cancelled"，两者都算正确；关键是绝不能出现 not reachable。
    expect(message).not.toContain('not reachable');
    expect(message.toLowerCase()).toMatch(/abort|cancel/);
  });
});
