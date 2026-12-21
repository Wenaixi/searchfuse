// 对外文案与代码事实的一致性门禁。
//
// 这一组守的是文档、工具描述与 CHANGELOG 里那些**没有运行时行为可测**的
// 声明：默认聚合模式、已删除的参数、字段取值集合、端点能力、链接定义。
// 每条断言都同时读取文案与它描述的那份代码真值，任一边漂移都会变红。
import * as fs from 'fs';
import { describe, expect, it } from 'vitest';
import { aggregateMode, engineSettings } from './config.ts';

const read = (path: string): string =>
  fs.readFileSync(new URL(`../${path}`, import.meta.url), 'utf-8');

/** 文档里全部 ```json 围栏块，逐个解析。 */
function jsonBlocks(markdown: string): unknown[] {
  const blocks: unknown[] = [];
  const fence = /```json\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = fence.exec(markdown)) !== null) {
    blocks.push(JSON.parse(match[1]));
  }
  return blocks;
}

describe('对外文案与代码事实一致', () => {
  it('omp 的 web_search 描述先说串行，融合只在 rrf 下', () => {
    // 默认值是唯一事实来源：描述不能与 aggregateMode() 的默认值相反。
    expect(aggregateMode({})).toBe('chain');
    const source = read('omp/extension.ts');
    const description = source.match(/description:\s*'([^']*)'/)?.[1] ?? '';
    expect(description).toMatch(/按顺序/);
    expect(description).toMatch(/aggregate\.mode: rrf/);
    expect(description).not.toMatch(/并发查询并按相关性融合/);
  });

  it('CLI 手册不再教已删除的 -u/URL 用法', () => {
    const doc = read('skills/searchfuse/references/cli.md');
    expect(doc).not.toMatch(/贴一个 URL/);
    expect(doc).not.toMatch(/与 `-u` 搭配/);
    // -u / --url 只允许作为「已被拒绝」出现。
    const mentions = doc.split('\n').filter((line) => /`-u`|`--url`|-u,|--url,/.test(line));
    for (const line of mentions) {
      expect(line).toMatch(/拒绝/);
    }
    expect(doc).toMatch(/WebFetch/);
  });

  it('配置指南不再把 -u 与引擎搭配', () => {
    const doc = read('skills/searchfuse/references/configure.md');
    expect(doc).not.toMatch(/-u` 配 `-e/);
  });

  it('输出契约写明 chain 是默认，融合需显式配置', () => {
    const doc = read('skills/searchfuse/references/output-schema.md');
    expect(doc).toMatch(/默认是 chain 串行回退/);
    expect(doc).not.toMatch(/融合是默认模式/);
  });

  it('两份 README 都说多引擎按顺序故障转移，rrf 才融合', () => {
    const en = read('README.md');
    expect(en).not.toMatch(/run together and their results are fused/);
    expect(en).toMatch(/aggregate\.mode: rrf/);
    const zh = read('README.zh-CN.md');
    expect(zh).not.toMatch(/一起跑并融合/);
    expect(zh).toMatch(/按顺序故障转移/);
    expect(zh).toMatch(/aggregate\.mode: rrf/);
  });

  it('fake-IP 的信任边界在 README 与代码里互相看守', () => {
    // 文档说清「本机只看到占位地址、真实目标由代理解析」这条边界……
    const en = read('README.md');
    expect(en).toMatch(/proxy resolves the real target/i);
    expect(en).toMatch(/DIRECT/);
    expect(en).toMatch(/does not use the environment proxy/);
    expect(en).toMatch(/have not been validated end to end/);
    const zh = read('README.zh-CN.md');
    expect(zh).toMatch(/真实目标由代理解析/);
    expect(zh).toMatch(/DIRECT/);
    expect(zh).toMatch(/不读取环境代理/);
    expect(zh).toMatch(/尚未对环境代理与 fake-ip 抓页做实跑验证/);
    expect(read('docs/native-fetch-reference.md')).toMatch(/## fake-IP 与私有网段护栏/);
    expect(read('docs/native-fetch-reference.md')).toMatch(
      /不读取 `engines\.native\.proxy`、`NODE_USE_ENV_PROXY`/,
    );
    expect(read('skills/searchfuse/references/configure.md')).toMatch(
      /## 抓页（dsh 的 `web_fetch`）/,
    );
    // ……而代码里仍保留 fake-IP 豁免。删任一边都会红：删文档则前几条失败，
    // 删豁免则这里失败（没有豁免，fake-IP 下所有抓页都会被判成私有）。
    expect(read('src/fetchTarget.ts')).toMatch(/!isFakeIpPoolAddress\(record\.address\)/);
    expect(read('src/providers/native-fetch.ts')).toMatch(/new Agent\(\{[\s\S]{0,200}connect:/);
  });

  it('SKILL.md 的示例信封不混用两种形状，也没有已删除的顶层 url', () => {
    const envelopes = jsonBlocks(read('skills/searchfuse/SKILL.md')).filter(
      (block): block is Record<string, any> =>
        block !== null && typeof block === 'object' && 'mode' in block,
    );
    expect(envelopes).toHaveLength(2);
    const allowedTopLevel = ['meta', 'mode', 'query', 'results'];
    const allowedResultKeys = [
      'source',
      'requestedSource',
      'engine',
      'model',
      'status',
      'summary',
      'items',
      'uncertainty',
      'warnings',
      'attempts',
      'durationSeconds',
    ];
    for (const envelope of envelopes) {
      expect(Object.keys(envelope).sort()).toEqual(allowedTopLevel);
      for (const result of envelope.results) {
        for (const key of Object.keys(result)) {
          expect(allowedResultKeys).toContain(key);
        }
      }
    }
    const [chain, fusion] = envelopes;
    const chainResult = chain.results[0];
    // 链式：单个引擎名、attempts 至少一条、条目不带融合字段。
    expect(chainResult.engine).not.toContain(',');
    expect(chainResult.attempts.length).toBeGreaterThan(0);
    expect(chainResult.items[0]).not.toHaveProperty('foundIn');
    // 融合：逗号连接的成功引擎列表、attempts 记录真实尝试（含耗时与花费）、条目带 score 与 foundIn。
    const fusionResult = fusion.results[0];
    expect(fusionResult.engine).toContain(',');
    expect(fusionResult.attempts.length).toBeGreaterThan(0);
    for (const attempt of fusionResult.attempts) {
      expect(attempt.engine).toBeTruthy();
      expect(typeof attempt.ok).toBe('boolean');
      expect(typeof attempt.durationSeconds).toBe('number');
    }
    expect(fusionResult.uncertainty).toEqual([]);
    expect(fusionResult.warnings.join(' ')).toContain('冷却');
    expect(fusionResult.items[0]).toHaveProperty('foundIn');
    expect(fusionResult.items[0]).toHaveProperty('score');
  });

  it('字段表的 source 与 status 取值等于联合类型', () => {
    const doc = read('skills/searchfuse/references/output-schema.md');
    const sourceRow = doc.split('\n').find((line) => line.startsWith('| `source`')) ?? '';
    const statusRow = doc.split('\n').find((line) => line.startsWith('| `status`')) ?? '';
    // 代码真值：Source 只剩 web，SourceStatus 含 degraded。
    expect(read('src/providers/index.ts')).toMatch(/export type Source = 'web'/);
    expect(read('src/search.ts')).toMatch(
      /export type SourceStatus = 'ok' \| 'degraded' \| 'unavailable'/,
    );
    expect(sourceRow).toContain('`web`');
    expect(sourceRow).not.toMatch(/`x`/);
    expect(statusRow).toContain('`ok`');
    expect(statusRow).toContain('`degraded`');
    expect(statusRow).toContain('`unavailable`');
  });

  it('INSTALL.md 不宣称 agy 能读页面（它只有 search 角色）', () => {
    expect(read('INSTALL.md')).not.toMatch(/also reads pages/);
    expect(read('src/providers/antigravity.ts')).toMatch(/roles: \['search'\]/);
  });

  it('端点一节列全能改 baseURL 的引擎，并说明 youcom 写死', () => {
    const doc = read('skills/searchfuse/references/configure.md');
    expect(doc).toMatch(/五个 HTTP 引擎（tavily、exa、firecrawl、keenable、anysearch）/);
    expect(doc).toMatch(/youcom 的端点写死/);
    // youcom 的端点是不可配置的常量，baseURL 只用于错误信息脱敏。
    expect(read('src/providers/youcom.ts')).toMatch(
      /YOUCOM_KEYLESS_ENDPOINT = 'https:\/\/api\.you\.com\/v1\/agents\/search'/,
    );
  });

  it('CHANGELOG 每个版本标题都有链接定义，Unreleased 从最新 tag 起算', () => {
    const md = read('CHANGELOG.md');
    const versions = [...md.matchAll(/^## \[([^\]]+)\]/gm)]
      .map((match) => match[1])
      .filter((version) => version !== 'Unreleased');
    expect(versions.length).toBeGreaterThan(0);
    const definitions = new Map(
      [...md.matchAll(/^\[([^\]]+)\]:\s*(\S+)/gm)].map((match) => [match[1], match[2]]),
    );
    for (const version of versions) {
      expect(definitions.has(version), `missing changelog link for ${version}`).toBe(true);
    }
    const newest = versions[0];
    expect(definitions.get('Unreleased')).toBe(
      `https://github.com/Wenaixi/searchfuse/compare/v${newest}...HEAD`,
    );
  });

  it('设置卡标题显示 SearchFuse，内部 id 仍是 modsearch', () => {
    const source = read('dsh/client.ts');
    // 用户可见的引号字符串里不再有旧产品名。
    expect(source).not.toMatch(/'[^']*ModSearch[^']*'/);
    expect(source).toMatch(/'Search engine \(SearchFuse\)'/);
    expect(source).toMatch(/'搜索引擎（SearchFuse）'/);
    // 内部标识保持不变。
    expect(source).toMatch(/PACKAGE_NAME = '@wenaixi\/searchfuse'/);
  });

  it('cli.md 点名默认关闭的 antigravity-cli，而不是说每个引擎都参与', () => {
    // 代码真值：文件未表态时 antigravity-cli 默认关闭。
    expect(engineSettings('antigravity-cli', {}, {}).enabled).toBe(false);
    const doc = read('skills/searchfuse/references/cli.md');
    expect(doc).not.toMatch(/没有覆盖时每个引擎都参与。/);
    expect(doc).toMatch(/默认关闭的 `antigravity-cli`/);
  });

  it('SKILL.md 的冷却说明在 chain 与 fusion 两种模式下都归 warnings', () => {
    const doc = read('skills/searchfuse/SKILL.md');
    expect(doc).toMatch(/In chain mode[\s\S]{0,600}warnings/);
    expect(doc).not.toMatch(/In fusion mode[\s\S]{0,600}uncertainty/);
    expect(doc).toMatch(/In fusion mode[\s\S]{0,600}warnings/);
  });

  it('输出契约不提已移除的本地搜索引擎，成本清单覆盖 anysearch', () => {
    const doc = read('skills/searchfuse/references/output-schema.md');
    expect(doc).not.toMatch(/本地引擎/);
    expect(doc).not.toMatch(/私有网络/);
    expect(doc).toMatch(/除 exa（`cost`）与 firecrawl（`credits`）外/);
    expect(doc).toMatch(/anysearch/);
  });

  it('SECURITY.md 不再声称抓页空壳会在 uncertainty 里标注', () => {
    const doc = read('SECURITY.md');
    expect(doc).not.toMatch(/says so in `uncertainty`/);
    expect(doc).toMatch(/firecrawl`, then `keenable`/);
    expect(doc).toMatch(/The local `native` fetcher does not run JavaScript/);
    expect(doc).toMatch(/Known boundaries/);
    // 代码真值：抓页链与 native 都没有 uncertainty 通道。
    expect(read('src/fetchChain.ts')).not.toMatch(/uncertainty/);
    expect(read('src/providers/native-fetch.ts')).not.toMatch(/uncertainty/);
  });

  it('INSTALL.md 的平台说明指向真实存在的章节', () => {
    const install = read('INSTALL.md');
    expect(install).not.toMatch(/"Platform support" in the README/);
    expect(read('skills/searchfuse/references/cli.md')).toMatch(/^## 平台支持$/m);
    expect(read('README.md')).not.toMatch(/^## Platform support$/m);
  });

  it('CLI 帮助只列可搜索的引擎，serve 说明三宿主共享', () => {
    const source = read('src/main.ts');
    // -e 用逗号列表，config init 用竖线列表；两处都必须走 listSearchEngines。
    expect(source).toMatch(/\$\{listSearchEngines\(\)\.join\(', '\)\}/);
    expect(source).toMatch(/\$\{listSearchEngines\(\)\.join\('\|'\)\}/);
    expect(source).not.toMatch(/<antigravity-cli\|tavily\|exa\|firecrawl\|keenable\|youcom>/);
    expect(source).toMatch(/shared by dsh, Claude Code, and omp/);
  });

  it('CHANGELOG 记录可选 react peer，0.4.1 的 Note 是历史记录', () => {
    const md = read('CHANGELOG.md');
    expect(md).toMatch(/peerDependenciesMeta\.react\.optional/);
    expect(md).toMatch(/0\.4\.1 发布时的事实，不是现状/);
    // 包清单真值：peer 段确实随这次变更存在。
    const pkg = JSON.parse(read('package.json'));
    expect(pkg.peerDependencies).toMatchObject({ react: '^19.3.1' });
    expect(pkg.peerDependenciesMeta).toMatchObject({ react: { optional: true } });
  });

  it('维护者文档与现码一致：检索/启动/tsconfig/卡片/配置键说明', () => {
    const dshFiles = fs.readdirSync(new URL('../dsh', import.meta.url));
    expect(dshFiles.filter((name) => name.endsWith('.json'))).toEqual(['search-schema.json']);
    // CLAUDE.md 是 gitignore 的本地维护记忆，干净检出与 CI 上不存在；
    // 只有维护者机器上存在时才核对它，不能把缺失当成文档漂移。
    if (fs.existsSync(new URL('../CLAUDE.md', import.meta.url))) {
      const claude = read('CLAUDE.md');
      expect(claude).not.toContain('fetch-schema.json');
      expect(claude).not.toContain('三个 tsconfig');
      expect(claude).toContain('四份 tsconfig');
      expect(claude).toContain('search-schema.json');
      expect(claude).toContain('spawnHidden.js');
      expect(claude).not.toContain('SearXNG 一张');
      expect(claude).not.toContain('`readiness`、`searxng`');
      expect(claude).toContain('每实例一张');
    }
    const arch = read('docs/architecture.md');
    expect(arch).not.toMatch(/dsh 与 Claude Code 都 spawn/);
    expect(arch).toContain('serve --ensure');
    expect(arch).toContain('write-build-stamp.mjs');
    expect(arch).toContain('四份 tsconfig');
    expect(arch).toMatch(/未知顶层键[\s\S]{0,80}内联保留/);
    expect(arch).toContain('modsearch');
    expect(arch).toContain('web_fetch');
    const add = read('docs/adding-an-engine.md');
    expect(add).toContain('dsh/index.ts` 的 `CARD_ENGINES');
    expect(add).not.toContain('改 `dsh/client.ts` 的 `CARD_ENGINES`');
    expect(add).toContain('dsh/client.ts` 的 `ENGINES`');
    expect(add).toContain('pnpm test');
    expect(add).not.toMatch(/(^|[^p])npm test/);
    expect(add.match(/^## 五、/gm)?.length).toBe(1);
    expect(add.match(/^## 六、/gm)?.length).toBe(1);
    expect(add.match(/^## 七、/gm)?.length).toBe(1);
    const doctor = read('src/doctor.ts');
    expect(doctor).not.toContain('fetch 诊断分支也就不可达');
    expect(doctor).toContain('keylessFetch');
  });

  it('用户文档校正：README 开关、configure JSON 与 enabled、output-schema 抓页说明、INSTALL 示例标题', () => {
    for (const path of ['README.md', 'README.zh-CN.md']) {
      const doc = read(path);
      expect(doc).not.toContain('0.1.6-alpha.2');
      expect(doc).not.toContain('tick which engines join failover');
      expect(doc).not.toContain('勾选哪些引擎参与故障转移');
    }
    const configure = read('skills/searchfuse/references/configure.md');
    const blocks = jsonBlocks(configure);
    expect(blocks.length).toBeGreaterThanOrEqual(2);
    const enabledRow =
      configure.split('\n').find((line) => line.startsWith('| `engines.<name>.enabled`')) ?? '';
    expect(enabledRow).toContain('默认关闭的引擎');
    expect(enabledRow).toContain('`enabled:true`');
    const schema = read('skills/searchfuse/references/output-schema.md');
    expect(schema).not.toContain('抓页移除后');
    expect(schema).toContain('web_fetch');
    const install = read('INSTALL.md');
    const first = install.indexOf('  resolved: firecrawl');
    const second = install.indexOf('  resolved: firecrawl', first + 1);
    expect(first).toBeGreaterThan(-1);
    expect(second).toBeGreaterThan(first);
    expect(install.slice(first, second)).toContain('fetch (fetch a web page)');
    expect(install).toContain('参与融合');
  });
});
