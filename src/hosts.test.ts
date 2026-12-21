import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearOmpLegacyWiring,
  installClaudeSkill,
  installOmpExtension,
  ompStatus,
  removeOmpExtension,
  setYamlScalar,
  reportClaudeMcp,
  syncClaudeSettings,
  syncOmp,
  syncOmpMcp,
} from './hosts.ts';
import {
  IS_WINDOWS,
  cleanupTempDirs,
  expectPosixMode,
  withTempHome,
} from './testing/helpers.ts';

/** 造一个临时文件，用完删掉。 */
function tempFile(name: string, contents: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'searchfuse-hosts-'));
  created.push(dir);
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents, 'utf-8');
  return file;
}

const created: string[] = [];
afterEach(() => {
  for (const dir of created.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // withTempHome 的临时目录登记在共享 helper 自己的数组里，不在本文件的 created 中。
  cleanupTempDirs();
});

describe('setYamlScalar', () => {
  it('给已存在的段插入新键，保留原内容与缩进', () => {
    const src = ['# 我的配置', 'modelRoles:', '  smol: a', '  default: b', 'theme:', '  dark: x'].join('\n');
    const out = setYamlScalar(src, 'modelRoles', 'web', 'web/searxng');
    expect(out).toContain('  web: web/searxng');
    expect(out).toContain('# 我的配置');
    expect(out).toContain('  dark: x');
    // 插在 modelRoles 段内，不是文件末尾。
    const lines = out.split('\n');
    const idx = lines.indexOf('  web: web/searxng');
    expect(lines[idx - 1]).toBe('  default: b');
    expect(lines[idx + 1]).toBe('theme:');
  });

  it('段不存在时整段追加', () => {
    const out = setYamlScalar('theme:\n  dark: x', 'searxng', 'endpoint', 'http://127.0.0.1:7799');
    expect(out).toContain('searxng:');
    expect(out).toContain('  endpoint: http://127.0.0.1:7799');
    // 原有段不动。
    expect(out).toContain('  dark: x');
  });

  it('键已存在时原地替换，不重复插入', () => {
    const src = 'modelRoles:\n  web: web/public\n  smol: a';
    const out = setYamlScalar(src, 'modelRoles', 'web', 'web/searxng');
    expect(out.match(/web:/g)?.length).toBe(1);
    expect(out).toContain('  web: web/searxng');
    expect(out).not.toContain('web/public');
  });

  it('值为 undefined 时删掉那一行', () => {
    const src = 'searxng:\n  endpoint: http://127.0.0.1:7799\n  token: abc\ntheme:\n  dark: x';
    const out = setYamlScalar(src, 'searxng', 'token', undefined);
    expect(out).not.toContain('token:');
    expect(out).toContain('  endpoint: http://127.0.0.1:7799');
    expect(out).toContain('  dark: x');
  });

  it('段内注释不会被当成子键的结束标志', () => {
    const src = 'modelRoles:\n  smol: a\n  # 这一行是注释\n  vision: b\nretry:\n  maxRetries: 3';
    const out = setYamlScalar(src, 'modelRoles', 'web', 'web/searxng');
    expect(out).toContain('  # 这一行是注释');
    expect(out).toContain('  vision: b');
    expect(out).toContain('  web: web/searxng');
    expect(out).toContain('retry:');
  });

  it('段行带行尾注释时仍按块状段处理，不追加重复段', () => {
    // 只认 `section:` 精确一行时，`modelRoles: # routing` 被判成「段不存在」，
    // 随后在文件末尾又写一个 modelRoles:，产生重复顶层键。
    const src = 'modelRoles: # routing\n  smol: a\ntheme:\n  dark: x';
    const out = setYamlScalar(src, 'modelRoles', 'web', 'web/searxng');
    expect(out.match(/^modelRoles:/gm)?.length).toBe(1);
    expect(out).toContain('modelRoles: # routing');
    expect(out).toContain('  web: web/searxng');
    // 子键插在该段内，而不是文件末尾。
    const lines = out.split('\n');
    expect(lines.indexOf('  web: web/searxng')).toBeLessThan(lines.indexOf('theme:'));
  });

  it('段行带内联值时拒绝编辑，而不是造出重复的顶层键', () => {
    // 内联映射没法按行安全改写，往末尾追加同名段又会让严格 YAML 解析器报错。
    expect(() => setYamlScalar('searxng: {}\n', 'searxng', 'endpoint', 'http://x')).toThrow(
      /block style/,
    );
    // disable 同样不能装作做到了。
    expect(() => setYamlScalar('searxng: {}\n', 'searxng', 'endpoint', undefined)).toThrow(
      /block style/,
    );
  });
});

describe('syncOmp', () => {
  it('enable 时写入三个键并清掉 Basic 凭据', () => {
    const file = tempFile(
      'config.yml',
      ['searxng:', '  basicUsername: me', '  basicPassword: pw', 'theme:', '  dark: x'].join('\n'),
    );
    syncOmp({ endpoint: 'http://127.0.0.1:7799', token: 'tok', webRole: 'web/searxng' }, file);
    const out = fs.readFileSync(file, 'utf-8');
    expect(out).toContain('endpoint: http://127.0.0.1:7799');
    expect(out).toContain('token: tok');
    expect(out).not.toContain('basicUsername:');
    expect(out).not.toContain('basicPassword:');
    expect(out).toContain('web: web/searxng');
    // 无关内容保留。
    expect(out).toContain('  dark: x');
  });

  it('disable 时清掉接入键并把 web 写回公网', () => {
    const file = tempFile(
      'config.yml',
      [
        'searxng:',
        '  endpoint: http://127.0.0.1:7799',
        '  token: tok',
        'modelRoles:',
        '  web: web/searxng',
        '  smol: a',
      ].join('\n'),
    );
    syncOmp(undefined, file);
    const out = fs.readFileSync(file, 'utf-8');
    expect(out).not.toContain('endpoint:');
    expect(out).not.toContain('token:');
    expect(out).toContain('  web: web/public');
    expect(out).toContain('  smol: a');
  });

  it('未改动时不写文件也不留备份', () => {
    const file = tempFile('config.yml', '');
    const first = syncOmp(undefined, file);
    // 空文件 disable：不产生任何 searxng 段，只是追加了 modelRoles.web。
    expect(first.changed).toBe(true);
    const second = syncOmp(undefined, file);
    expect(second.changed).toBe(false);
  });

  it('改动前留下带时间戳的备份', () => {
    const file = tempFile('config.yml', 'searxng:\n  endpoint: http://old\ntheme:\n  dark: x');
    const result = syncOmp({ endpoint: 'http://127.0.0.1:7799', token: 't', webRole: 'web/searxng' }, file);
    expect(result.backup).toBeDefined();
    const backup = JSON.parse(JSON.stringify(result.backup));
    expect(fs.readFileSync(backup, 'utf-8')).toContain('http://old');
  });

  it('clearOmpLegacyWiring clears legacy HTTP keys without touching modelRoles.web', () => {
    const file = tempFile(
      'config.yml',
      [
        '# 用户注释',
        'searxng:',
        '  endpoint: http://127.0.0.1:7799',
        '  token: old-token',
        '  basicUsername: me',
        '  basicPassword: pw',
        'modelRoles:',
        '  web: web/custom',
        '  smol: a',
        'other: keep/other',
      ].join('\n'),
    );
    const result = clearOmpLegacyWiring(file);
    expect(result.changed).toBe(true);
    expect(result.backup).toBeDefined();
    const out = fs.readFileSync(file, 'utf-8');
    expect(out).not.toContain('endpoint:');
    expect(out).not.toContain('token:');
    expect(out).not.toContain('basicUsername:');
    expect(out).not.toContain('basicPassword:');
    expect(out).toContain('web: web/custom');
    expect(out).toContain('smol: a');
    expect(out).toContain('other: keep/other');
    expect(out).toContain('# 用户注释');

    // 只有 modelRoles.web 时没有可清理的旧接线：不写、不备份。
    const onlyRole = tempFile('config.yml', 'modelRoles:\n  web: web/custom\n');
    const nochange = clearOmpLegacyWiring(onlyRole);
    expect(nochange.changed).toBe(false);
    expect(fs.readFileSync(onlyRole, 'utf-8')).toContain('web: web/custom');

    // 缺失或空文件：不新建、不改写。
    const missing = path.join(os.tmpdir(), `sf-missing-omp-${process.pid}-${Date.now()}`, 'config.yml');
    expect(clearOmpLegacyWiring(missing)).toEqual({ changed: false });
    expect(fs.existsSync(missing)).toBe(false);
    const empty = tempFile('empty.yml', '');
    expect(clearOmpLegacyWiring(empty)).toEqual({ changed: false });
    expect(fs.readFileSync(empty, 'utf-8')).toBe('');
  });

  it.skipIf(IS_WINDOWS)('tightens credential-bearing backups to 0600 on POSIX', () => {
    const ompFile = tempFile(
      'config.yml',
      ['searxng:', '  endpoint: http://old', '  token: old-secret'].join('\n'),
    );
    fs.chmodSync(ompFile, 0o644);
    const ompResult = syncOmp(
      { endpoint: 'http://127.0.0.1:7799', token: 'new-token', webRole: 'web/searxng' },
      ompFile,
    );
    expect(ompResult.backup).toBeDefined();
    expect(fs.statSync(ompResult.backup!).mode & 0o777).toBe(0o600);

    const mcpFile = tempFile('mcp.json', JSON.stringify({ mcpServers: {} }));
    fs.chmodSync(mcpFile, 0o644);
    const mcpResult = syncOmpMcp(
      {
        mcp: {
          ctx: {
            transport: 'streamable-http',
            url: 'https://mcp.example',
            headers: { authorization: 'Bearer secret-token' },
          },
        },
      },
      mcpFile,
    );
    expect(mcpResult.backup).toBeDefined();
    expect(fs.statSync(mcpResult.backup!).mode & 0o777).toBe(0o600);
  });

});

describe('syncClaudeSettings', () => {
  it('只改 searchfuseHosts 这一个键，其余原样保留', () => {
    const file = tempFile(
      'settings.json',
      JSON.stringify({ permissions: { allow: ['Bash'] }, hooks: { x: 1 }, searchfuseHosts: { omp: { enabled: true } } }, null, 2),
    );
    syncClaudeSettings(true, { runtimePath: "/tmp/rt.json", kernelPath: "/tmp/k.js" }, file);
    const out = JSON.parse(fs.readFileSync(file, 'utf-8'));
    expect(out.searchfuseHosts.claudeCode.enabled).toBe(true);
    // 用户的其他配置一个都没丢。
    expect(out.permissions).toEqual({ allow: ['Bash'] });
    expect(out.hooks).toEqual({ x: 1 });
    expect(out.searchfuseHosts.omp).toEqual({ enabled: true });
  });

  it('已经是完整目标值时不写也不留备份', () => {
    // 幂等的判据是**所有会被写入的字段都一致**，不只是 enabled。
    // 早先只比 enabled，于是升级前写下的「只有 enabled、没有路径」的旧
    // settings 会被判成「无需改动」——mod 拿不到 runtimePath 与 kernelPath
    // 就没法工作，是实实在在的坏状态。
    const identity = { fingerprint: 'abcdef01', ports: [42000, 42001] };
    const file = tempFile(
      'settings.json',
      JSON.stringify(
        {
          searchfuseHosts: {
            claudeCode: {
              enabled: true,
              runtimePath: '/tmp/rt.json',
              kernelPath: '/tmp/k.js',
              fingerprint: identity.fingerprint,
              ports: identity.ports,
            },
          },
        },
        null,
        2,
      ),
    );
    const result = syncClaudeSettings(
      true,
      { runtimePath: '/tmp/rt.json', kernelPath: '/tmp/k.js', identity },
      file,
    );
    expect(result.changed).toBe(false);
    expect(result.backup).toBeUndefined();
  });

  it('旧版 settings 只有 enabled 时也要补写路径与身份', () => {
    // 升级路径：这次改造之前写下的 settings 没有 fingerprint/ports。
    // 若早退判据只看 enabled，新字段永远写不进去，claude 端的候选探测
    // 就永远拿不到数据，退化成「只能读 runtime.json」——而那个文件正是
    // 这次要修的痛点。
    const file = tempFile(
      'settings.json',
      JSON.stringify({ searchfuseHosts: { claudeCode: { enabled: true } } }, null, 2),
    );
    const result = syncClaudeSettings(
      true,
      {
        runtimePath: '/tmp/rt.json',
        kernelPath: '/tmp/k.js',
        identity: { fingerprint: 'abcdef01', ports: [42000, 42001] },
      },
      file,
    );
    expect(result.changed).toBe(true);
    const saved = JSON.parse(fs.readFileSync(file, 'utf-8')) as {
      searchfuseHosts: { claudeCode: Record<string, unknown> };
    };
    expect(saved.searchfuseHosts.claudeCode.fingerprint).toBe('abcdef01');
    expect(saved.searchfuseHosts.claudeCode.ports).toEqual([42000, 42001]);
    expect(saved.searchfuseHosts.claudeCode.runtimePath).toBe('/tmp/rt.json');
  });

  it('拒绝覆盖无法解析的 settings 文件', () => {
    const file = tempFile('settings.json', '{ this is not json');
    expect(() => syncClaudeSettings(true, { runtimePath: "/tmp/rt.json", kernelPath: "/tmp/k.js" }, file)).toThrow('refusing to overwrite');
  });

  it.each(['[]', '"x"', '42', 'null'])('拒绝覆盖顶层不是对象的 settings（%s），文件不变', (contents) => {
    // 解析成功但顶层是数组/字符串/数字/null 时，旧实现把它当成空对象整份重写，
    // 而对解析失败的非空文件却会拒绝——同一份用户配置的两种坏法处置相反。
    const file = tempFile('settings.json', contents);
    expect(() =>
      syncClaudeSettings(true, { runtimePath: '/tmp/rt.json', kernelPath: '/tmp/k.js' }, file),
    ).toThrow('refusing to overwrite');
    expect(fs.readFileSync(file, 'utf-8')).toBe(contents);
  });

  it('沿用目标文件已有的权限，不因原子写把 0600 放宽', () => {
    // writeAtomic 的临时文件默认 0644，改名之后它就是目标的新权限。
    // settings.json（以及带 MCP 凭据头的 mcp.json）里可能有秘密，
    // 同步一次不该把它们变成人人可读。
    const file = tempFile('settings.json', JSON.stringify({ permissions: { allow: [] } }));
    fs.chmodSync(file, 0o600);
    syncClaudeSettings(true, { runtimePath: '/tmp/rt.json', kernelPath: '/tmp/k.js' }, file);
    expectPosixMode(file, 0o600);
  });
});

describe('omp 扩展的装卸', () => {
  it('装上之后能被卸载掉，返回 true', () => {
    // 共享 helper 同时重定向 HOME 与 USERPROFILE：os.homedir() 在 POSIX 上读
    // HOME，只改 USERPROFILE 会让这条用例在 Linux 上读写真实 ~/.omp。
    const { restore } = withTempHome();
    try {
      const target = installOmpExtension('const K = "__SEARCHFUSE_KERNEL_PATH__";', 'C:/x/kernel.js');
      expect(fs.existsSync(target)).toBe(true);
      expect(removeOmpExtension()).toBe(true);
      expect(fs.existsSync(target)).toBe(false);
    } finally {
      restore();
    }
  });

  it('本来就没装时返回 false，不抛异常', () => {
    const { restore } = withTempHome();
    try {
      // 关键：关闭一个「没装过」的宿主不该让 hosts sync 崩掉。
      expect(removeOmpExtension()).toBe(false);
    } finally {
      restore();
    }
  });

});

describe('Claude Code mod 的常驻安装', () => {
  /**
   * 建一个假的 `claude/` 源目录。只放两个文件，够验证「复制哪些、
   * 缺了怎么办」，不依赖仓库里的真实内容。
   */
  function fakeSource(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'searchfuse-src-'));
    created.push(dir);
    fs.mkdirSync(path.join(dir, 'hooks'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '# skill\n', 'utf-8');
    fs.writeFileSync(path.join(dir, 'hooks', 'hooks.json'), '{"modules":["./register.ts"]}\n', 'utf-8');
    fs.writeFileSync(path.join(dir, 'hooks', 'register.ts'), 'export function register() {}\n', 'utf-8');
    return dir;
  }

  /** 带 serveLink.ts 的源目录：register.ts 静态 import 它，所以必须一起落地。 */
  function fakeSourceWithServeLink(): string {
    const dir = fakeSource();
    fs.writeFileSync(path.join(dir, 'hooks', 'serveLink.ts'), 'export const SEARCH_TIMEOUT_MS = 240_000;\n', 'utf-8');
    return dir;
  }

  function fakeTarget(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'searchfuse-dst-'));
    created.push(dir);
    return dir;
  }

  it('把源目录里的 mod 文件复制到目标目录', () => {
    const source = fakeSource();
    const target = fakeTarget();
    const result = installClaudeSkill(source, target);
    expect(result.changed).toBe(true);
    expect(result.installed).toContain(path.join('hooks', 'register.ts'));
    const copied = fs.readFileSync(path.join(target, 'hooks', 'register.ts'), 'utf-8');
    expect(copied).toBe('export function register() {}\n');
  });

  it('serveLink.ts 与 register.ts 一起落地', () => {
    // register.ts 用静态相对 import 引用 serveLink.ts。少了这个副本，
    // claude 侧的 mod 加载会失败、钩子静默失效。
    const source = fakeSourceWithServeLink();
    const result = installClaudeSkill(source, fakeTarget());
    expect(result.installed).toContain(path.join('hooks', 'serveLink.ts'));
  });

  it('两份 CLAUDE 落地清单必须一致，都含 serveLink.ts', () => {
    // 复制用的清单在 src/hosts.ts，状态计算用的清单在 dsh/index.ts。它们是
    // 两份手抄，靠下面这条断言同步。曾经 dsh 那份漏了 serveLink.ts，于是
    // 缺文件时 missing 仍为空、卡片显示「已安装」而钩子加载失败。
    const readList = (relative: string, constant: string): string[] => {
      const text = fs.readFileSync(new URL(`../${relative}`, import.meta.url), 'utf-8');
      const body = text.match(new RegExp(`const ${constant} = \\[([\\s\\S]*?)\\] as const`));
      expect(body, `${relative} 里找不到 ${constant}`).not.toBeNull();
      return (body as RegExpMatchArray)[1]!
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.startsWith("'") || line.startsWith('join(') || line.startsWith('path.join('))
        .map((line) => line.replace(/^\s*path\./, ''))
        .map((line) => line.replace(/,\s*$/, ''));
    };

    const fromHosts = readList('src/hosts.ts', 'CLAUDE_MOD_FILES');
    const fromDsh = readList('dsh/index.ts', 'CLAUDE_MOD_FILES');
    expect(fromDsh).toEqual(fromHosts);
    expect(fromHosts.join('\n')).toContain('serveLink.ts');
    // tsconfig.json 是构建期文件：运行期不读、发布包的 files 白名单也排除它。
    // 列进清单会让从 npm 安装的卡片永久显示「不完整」，所以两份都不许有。
    expect(fromHosts.join('\n')).not.toContain('tsconfig.json');
  });

  it('第二次同步 content 相同，返回 changed=false（幂等）', () => {
    const source = fakeSource();
    const target = fakeTarget();
    installClaudeSkill(source, target);
    const second = installClaudeSkill(source, target);
    expect(second.changed).toBe(false);
    expect(second.installed).toEqual([]);
  });

  it('源文件缺失时跳过那一个，不抛异常', () => {
    // 只留 SKILL.md，其余全删：发布包里 claude/ 未必齐全，
    // 缺一个文件不该让整条 sync 崩掉。
    const source = fakeSource();
    fs.rmSync(path.join(source, 'hooks'), { recursive: true, force: true });
    const target = fakeTarget();
    const result = installClaudeSkill(source, target);
    expect(result.installed).toEqual(['SKILL.md']);
    expect(fs.existsSync(path.join(target, 'hooks', 'register.ts'))).toBe(false);
  });
});

describe('syncOmpMcp', () => {
  it('只补 omp 里缺的 server，不覆盖已有的', () => {
    const file = tempFile(
      'mcp.json',
      JSON.stringify({
        mcpServers: { context7: { type: 'http', url: 'https://user-set-url' } },
        disabledServers: ['jshook'],
      }),
    );
    const result = syncOmpMcp({ mcp: { context7: { transport: 'streamable-http', url: 'https://ours' }, grep: { transport: 'streamable-http', url: 'https://mcp.grep.app' } } }, file);

    expect(result.added).toEqual(['grep']);
    const out = JSON.parse(fs.readFileSync(file, 'utf-8'));
    // 用户自己的 context7 原样保留，没被我们的值覆盖。
    expect(out.mcpServers.context7.url).toBe('https://user-set-url');
    expect(out.mcpServers.grep).toEqual({ type: 'http', url: 'https://mcp.grep.app' });
    // disabledServers 不动。
    expect(out.disabledServers).toEqual(['jshook']);
  });

  it('没有要补的就不写文件', () => {
    const file = tempFile('mcp.json', JSON.stringify({ mcpServers: { grep: { type: 'http', url: 'https://x' } } }));
    const result = syncOmpMcp({ mcp: { grep: { transport: 'streamable-http', url: 'https://mcp.grep.app' } } }, file);
    expect(result.added).toEqual([]);
    expect(result.changed).toBe(false);
  });

  it('mcp.json 解析失败时拒绝覆盖，文件字节不变', () => {
    // 一个尾逗号不该让用户的全部 MCP 配置消失：旧实现把解析失败当成空文件，
    // 补进新 server 后整份写回。
    const broken = '{ "mcpServers": { "mine": { "type": "http", "url": "https://x" }, } }';
    const file = tempFile('mcp.json', broken);
    expect(() =>
      syncOmpMcp({ mcp: { grep: { transport: 'streamable-http', url: 'https://mcp.grep.app' } } }, file),
    ).toThrow(/refusing to overwrite/);
    expect(fs.readFileSync(file, 'utf-8')).toBe(broken);
  });

  it('mcp.json 顶层不是对象时同样拒绝覆盖', () => {
    const file = tempFile('mcp.json', '["not", "an", "object"]');
    expect(() =>
      syncOmpMcp({ mcp: { grep: { transport: 'streamable-http', url: 'https://mcp.grep.app' } } }, file),
    ).toThrow(/refusing to overwrite/);
    expect(fs.readFileSync(file, 'utf-8')).toBe('["not", "an", "object"]');
  });

  it('mcp.json 不存在时仍能正常补写', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'searchfuse-hosts-'));
    created.push(dir);
    const file = path.join(dir, 'mcp.json');
    const result = syncOmpMcp(
      { mcp: { grep: { transport: 'streamable-http', url: 'https://mcp.grep.app' } } },
      file,
    );
    expect(result.added).toEqual(['grep']);
    expect(result.changed).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf-8')).mcpServers.grep).toEqual({
      type: 'http',
      url: 'https://mcp.grep.app',
    });
  });

  it('mcp.json 是空文件时当成空配置写入，而不是永久拒绝', () => {
    // 崩溃或手工创建留下的 0 字节文件没有用户内容可丢；
    // syncClaudeSettings 与 decideWrite 也把空文件读作空对象。
    const file = tempFile('mcp.json', '');
    const result = syncOmpMcp(
      { mcp: { grep: { transport: 'streamable-http', url: 'https://mcp.grep.app' } } },
      file,
    );
    expect(result.added).toEqual(['grep']);
    expect(JSON.parse(fs.readFileSync(file, 'utf-8')).mcpServers.grep).toEqual({
      type: 'http',
      url: 'https://mcp.grep.app',
    });
  });

  it('把 stdio 与 http 两种 transport 都翻译对', () => {
    const file = tempFile('mcp.json', '{}');
    syncOmpMcp(
      {
        mcp: {
          a: { transport: 'stdio', command: 'npx', args: ['-y', 'pkg'] },
          b: { transport: 'streamable-http', url: 'https://b.example' },
        },
      },
      file,
    );
    const out = JSON.parse(fs.readFileSync(file, 'utf-8'));
    expect(out.mcpServers.a).toEqual({ type: 'stdio', command: 'npx', args: ['-y', 'pkg'] });
    expect(out.mcpServers.b).toEqual({ type: 'http', url: 'https://b.example' });
  });

  it('写了带凭据头的 server 后，mcp.json 一律 0600', () => {
    // 这个文件里的 headers 可能就是 API key。磁盘上那份原来是人人可读的
    // 0644 时，同步一次也必须收紧到 0600，而不是沿用旧模式。
    //
    // Windows 上跳过：它用 ACL 管权限，chmod 只映射只读位，stat.mode
    // 反映不出 rwx；expectPosixMode 在那边是 no-op。
    const file = tempFile('mcp.json', JSON.stringify({ mcpServers: {} }));
    fs.chmodSync(file, 0o644);
    const result = syncOmpMcp(
      {
        mcp: {
          ctx: {
            transport: 'streamable-http',
            url: 'https://mcp.example',
            headers: { authorization: 'Bearer secret-token' },
          },
        },
      },
      file,
    );
    expect(result.added).toEqual(['ctx']);
    expect(JSON.parse(fs.readFileSync(file, 'utf-8')).mcpServers.ctx.headers).toEqual({
      authorization: 'Bearer secret-token',
    });
    expectPosixMode(file, 0o600);
  });
});

describe('reportClaudeMcp', () => {
  it('列出 Claude Code 已装的 server，只读不写', () => {
    const file = tempFile('.claude.json', JSON.stringify({ mcpServers: { exa: {}, context7: {} } }));
    const before = fs.readFileSync(file, 'utf-8');
    const names = reportClaudeMcp(file);
    expect(names).toEqual(['exa', 'context7']);
    // 只读：文件没被改。
    expect(fs.readFileSync(file, 'utf-8')).toBe(before);
  });

  it('没有 mcpServers 时返回空数组', () => {
    const file = tempFile('.claude.json', '{}');
    expect(reportClaudeMcp(file)).toEqual([]);
  });
});

describe('ompStatus', () => {
  // 这条守着一个真实踩过的坑：安装时模板里的占位符会被替换成真实路径，
  // 所以「已安装文件」永远不等于「模板原文」。拿模板原文去比，就等于把
  // 每一次正确的安装都报成陈旧——卡片会永久显示「需要更新」，
  // 而这个提示永远消不掉。
  it('模板占位符被渲染后不再判陈旧', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'searchfuse-omp-'));
    created.push(dir);
    const kernelPath = 'E:\\\\newCC\\\\aaa-dsh-go\\\\searchfuse\\\\dist\\\\kernel.js';
    const template = "const KERNEL_PATH = '__SEARCHFUSE_KERNEL_PATH__';\\n";
    // 用与生产代码相同的渲染方式写出「已安装」的样子，确保比对口径一致。
    const escaped = JSON.stringify(kernelPath).slice(1, -1);
    fs.writeFileSync(
      path.join(dir, 'searchfuse.ts'),
      template.replaceAll('__SEARCHFUSE_KERNEL_PATH__', escaped),
      'utf-8',
    );
    const status = ompStatus(template, dir, kernelPath);
    expect(status.installed).toBe(true);
    expect(status.stale).toEqual([]);
  });

  it('内容与当前模板确实不同时仍然报陈旧', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'searchfuse-omp-'));
    created.push(dir);
    fs.writeFileSync(path.join(dir, 'searchfuse.ts'), 'old implementation\\n', 'utf-8');
    const status = ompStatus("const x = '__SEARCHFUSE_KERNEL_PATH__';\\n", dir, '/tmp/kernel.js');
    expect(status.stale).toEqual(['searchfuse.ts']);
  });

  it('文件不存在时报缺失而不是陈旧', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'searchfuse-omp-'));
    created.push(dir);
    const status = ompStatus('template', dir, '/tmp/kernel.js');
    expect(status.installed).toBe(false);
    expect(status.missing).toEqual(['searchfuse.ts']);
    expect(status.stale).toEqual([]);
  });
});
