import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  allowsPrivateNetwork,
  chosenEngine,
  cooldownEnabled,
  engineSettings,
  initConfigFile,
  loadConfigFile,
  effectiveMcp,
  loadLayeredConfig,
  mergeConfig,
  migrateLegacyConfig,
  migrateLegacyDir,
  renderEffectiveConfig,
  setConfigValue,
} from './config.ts';
import { searxngProvider } from './providers/searxng.ts';
import { cleanupTempDirs, expectPosixMode, tempConfigPath, withTempHome } from './testing/helpers.ts';

describe('config file', () => {
  afterEach(() => cleanupTempDirs());

  it('is optional: a missing file reads as empty', () => {
    expect(loadConfigFile(tempConfigPath())).toEqual({});
  });

  it('throws a fix-or-delete error on unparseable JSON', () => {
    const p = tempConfigPath();
    fs.writeFileSync(p, '{broken');
    expect(() => loadConfigFile(p)).toThrow('Fix or delete the file');
  });

  it('sets role engines and engine settings, 0600, either key shape', () => {
    const p = tempConfigPath();
    setConfigValue('engine', 'tavily', p);
    setConfigValue('tavily.apiKey', 'tvly-secret-123456', p);
    setConfigValue('engines.grok-cli.bin', '/opt/grok', p);

    const config = loadConfigFile(p);
    expect(chosenEngine(config)).toBe('tavily');
    expect(config.engines?.tavily?.apiKey).toBe('tvly-secret-123456');
    expect(config.engines?.['grok-cli']?.bin).toBe('/opt/grok');
    expectPosixMode(p, 0o600);
  });

  it('keeps the new top-level sections across config set', () => {
    // 回归：`migrateLegacyConfig` 是白名单重建，新增的顶层段忘记搬运
    // 就会在每一次 `config set` 之后静默消失。hosts/serve 是后加的，
    // 正是这个陷阱的最新实例。
    const p = tempConfigPath();
    fs.writeFileSync(
      p,
      JSON.stringify({
        hosts: { dsh: { enabled: true }, omp: { enabled: false } },
        serve: { port: 7799, idleExitSeconds: 0 },
      }),
    );

    setConfigValue('engine', 'tavily', p);

    const config = loadConfigFile(p);
    expect(config.hosts).toEqual({ dsh: { enabled: true }, omp: { enabled: false } });
    expect(config.serve).toEqual({ port: 7799, idleExitSeconds: 0 });
  });

  it('accepts both hosts.omp and hosts.omp.enabled, and rejects any other shape', () => {
    // 回归：早先只认两段式 `hosts.omp`，而文档与帮助文本写的是三段式
    // `hosts.omp.enabled`。三段式会落到引擎解析，报出「Unknown engine: hosts」，
    // 那条错误指错了地方。现在两种写法都必须落盘，且第三段只允许 enabled。
    const p = tempConfigPath();

    setConfigValue('hosts.omp.enabled', 'false', p);
    expect(loadConfigFile(p).hosts?.omp).toEqual({ enabled: false });

    setConfigValue('hosts.omp', 'true', p);
    expect(loadConfigFile(p).hosts?.omp).toEqual({ enabled: true });

    setConfigValue('hosts.claudeCode.enabled', 'false', p);
    expect(loadConfigFile(p).hosts?.claudeCode).toEqual({ enabled: false });

    // 第三段拼错：必须点名正确的写法，而不是静默当成两段式写进配置。
    expect(() => setConfigValue('hosts.omp.foo', 'true', p)).toThrow(/hosts\.omp\.enabled/);
    // 宿主名拼错：必须列出现有的三个。
    expect(() => setConfigValue('hosts.nope.enabled', 'true', p)).toThrow(/Known hosts: dsh, claudeCode, omp/);
    // 值不是布尔：必须拒收。
    expect(() => setConfigValue('hosts.omp.enabled', 'maybe', p)).toThrow(/Use true or false/);
    // 拒收面必须钉死。`coerceBoolean` 若放宽成接受 1/yes/0/no，用户写
    // `hosts.omp.enabled=1` 会被静默接受，而文档与 doctor 都只认 true|false。
    for (const bad of ['1', '0', 'yes', 'no', 'on', 'off']) {
      expect(() => setConfigValue('hosts.omp.enabled', bad, p)).toThrow(/Use true or false/);
    }
    // 宿主名大小写敏感：`OMP` 不能被当成 omp 写进去。
    expect(() => setConfigValue('hosts.OMP.enabled', 'true', p)).toThrow(/Unknown host: OMP/);
  });

  it('写 hosts 开关时保留该宿主的其他既有字段', () => {
    // 回归：早先写 enabled 用的是 `{ ...config.hosts?.[hostName], enabled }`，
    // 若那条展开被删掉，宿主名下的其他字段会静默消失。
    const p = tempConfigPath();
    fs.writeFileSync(
      p,
      JSON.stringify({ hosts: { omp: { enabled: true, runtimePath: '/opt/kf' } } }),
    );

    setConfigValue('hosts.omp.enabled', 'false', p);

    expect(loadConfigFile(p).hosts?.omp).toEqual({ enabled: false, runtimePath: '/opt/kf' });
  });

  it('rejects unknown fields and malformed keys', () => {
    const p = tempConfigPath();
    expect(() => setConfigValue('tavily.password', 'x', p)).toThrow('Unknown engine setting');
    expect(() => setConfigValue('noDotHere', 'x', p)).toThrow('Invalid config key');
  });

  it('rejects an unknown engine name instead of storing an unreachable setting', () => {
    // The file is read back by canonical lowercase key: a typo'd name would be
    // saved, reported saved, and never read again.
    const p = tempConfigPath();
    expect(() => setConfigValue('tavly.apiKey', 'k', p)).toThrow(/Unknown engine: tavly.*tavily/s);
    expect(fs.existsSync(p)).toBe(false);
  });

  it('folds alias engine names to canonical on write', () => {
    const p = tempConfigPath();
    setConfigValue('agy.bin', '/opt/agy', p);
    expect(loadConfigFile(p).engines?.['antigravity-cli']?.bin).toBe('/opt/agy');
  });

  it('validates the engine choice on set, folding aliases, empty meaning automatic', () => {
    // The router tolerates a typo in a hand-edited file with a warning, but
    // the CLI has no reason to create one, and doctor would echo the bad
    // value (pasted secrets included) back in its report.
    const p = tempConfigPath();
    expect(() => setConfigValue('engine', 'tavly', p)).toThrow(/Unknown engine.*tavily/s);
    expect(() => setConfigValue('engine', 'tvly-SECRET-1234567890', p)).toThrow('Unknown engine');
    setConfigValue('engine', 'agy', p);
    expect(chosenEngine(loadConfigFile(p))).toBe('antigravity-cli');
    setConfigValue('engine', '', p);
    expect(chosenEngine(loadConfigFile(p))).toBeUndefined();
  });

  it('refuses prototype-chain engine names and pollutes nothing', () => {
    // "constructor" used to resolve through the alias table's prototype chain
    // to Object's constructor: the write printed success and saved nothing,
    // and "__proto__" polluted Object.prototype for the whole process.
    const p = tempConfigPath();
    expect(() => setConfigValue('constructor.apiKey', 'sk-secret-12345678', p)).toThrow(
      'Unknown engine',
    );
    expect(() => setConfigValue('__proto__.apiKey', 'sk-secret-12345678', p)).toThrow(
      'Unknown engine',
    );
    expect(({} as Record<string, unknown>).apiKey).toBeUndefined();
    expect(fs.existsSync(p)).toBe(false);
  });

  it('config show is safe to paste: no known key survives anywhere in the view', () => {
    const p = tempConfigPath();
    const key = 'tvly-SECRETKEY1234567890';
    setConfigValue('tavily.apiKey', key, p);
    setConfigValue('tavily.model', `note ${key} in a model field`, p);
    setConfigValue('tavily.baseURL', `https://user:hunter2@gw.example.com/${key}`, p);
    const view = renderEffectiveConfig(loadConfigFile(p), {} as NodeJS.ProcessEnv);
    expect(view).not.toContain(key);
    expect(view).not.toContain('hunter2');
    // Masked, not deleted: the view still says which key and which host.
    expect(view).toContain('tvly-S...90');
    expect(view).toContain('gw.example.com');
    expect(() => JSON.parse(view)).not.toThrow();
  });

  it('scrubs every key from a comma-separated API key setting', () => {
    const first = 'alpha-secret-value';
    const second = 'bravo-secret-value';
    const config = {
      engines: {
        tavily: {
          apiKey: `${first}, ${second}`,
          model: `copied ${first} and ${second}`,
        },
      },
    };
    const view = renderEffectiveConfig(config, {} as NodeJS.ProcessEnv);
    expect(view).not.toContain(first);
    expect(view).not.toContain(second);
    expect(JSON.parse(view).engines.tavily.apiKey).toMatch(/, /);
  });

  it('scrubs an environment key that was pasted into a file field', () => {
    const p = tempConfigPath();
    setConfigValue('exa.model', 'copied exa-env-key-123456 here', p);
    const view = renderEffectiveConfig(loadConfigFile(p), {
      EXA_API_KEY: 'exa-env-key-123456',
    } as NodeJS.ProcessEnv);
    expect(view).not.toContain('exa-env-key-123456');
  });

  it('scrubs even a two-character key from every string of the view', () => {
    // No length assumption: a short key shreds readability, and that is the
    // right failure for an output whose contract is being safe to paste.
    const p = tempConfigPath();
    setConfigValue('exa.apiKey', 'k2', p);
    setConfigValue('exa.model', 'prefix k2 suffix', p);
    const view = renderEffectiveConfig(loadConfigFile(p), {} as NodeJS.ProcessEnv);
    expect(JSON.stringify(JSON.parse(view))).not.toContain('k2');
  });

  it('never uses an unknown engine name as a property name in the view', () => {
    // A hand-written engine name is user data, and a name can BE a key.
    const p = tempConfigPath();
    const secretName = 'tvly-NAMEISAKEY123456';
    fs.writeFileSync(p, JSON.stringify({ engines: { [secretName]: { model: 'x' } } }));
    const view = renderEffectiveConfig(loadConfigFile(p), {} as NodeJS.ProcessEnv);
    const parsed = JSON.parse(view) as { engines: Record<string, unknown>; notes?: string[] };
    expect(Object.keys(parsed.engines)).not.toContain(secretName);
    expect(view).not.toContain(secretName);
    expect(parsed.notes?.join(' ')).toContain('unknown engine entry');
  });

  it('scrubs a token-shaped secret nobody declared as a key', () => {
    // An sk- credential in a model note, and a gateway URL's api_key=
    // parameter: neither is this engine's apiKey, both are recognizably
    // secrets, so the shape net removes them.
    const p = tempConfigPath();
    fs.writeFileSync(
      p,
      JSON.stringify({
        engines: {
          tavily: {
            apiKey: 'tvly-aaaaaaaaaaaaaaaa',
            model: 'note sk-secretsecretsecret123 here',
            baseURL: 'https://gw.example.com/v1?api_key=gateway-token-xyz-123456',
          },
        },
      }),
    );
    const view = renderEffectiveConfig(loadConfigFile(p), {} as NodeJS.ProcessEnv);
    expect(view).not.toContain('sk-secretsecretsecret123');
    expect(view).not.toContain('gateway-token-xyz-123456');
    expect(view).toContain('gw.example.com');
  });

  it('still scrubs a key the alias fold displaced', () => {
    // Two alias spellings of one engine each brought a key; the merge keeps
    // one. The displaced key is gone from the config object but may survive
    // in another field's text, so the wash set must remember it.
    const p = tempConfigPath();
    fs.writeFileSync(
      p,
      JSON.stringify({
        engines: {
          agy: { apiKey: 'KEY1-aaaaaaaaaa', model: 'note KEY1-aaaaaaaaaa' },
          'antigravity-cli': { apiKey: 'KEY2-bbbbbbbbbb' },
        },
      }),
    );
    const view = renderEffectiveConfig(loadConfigFile(p), {} as NodeJS.ProcessEnv);
    expect(view).not.toContain('KEY1-aaaaaaaaaa');
    expect(view).not.toContain('KEY2-bbbbbbbbbb');
  });

  it('keeps the view valid JSON when a key collides with JSON syntax', () => {
    const p = tempConfigPath();
    setConfigValue('exa.apiKey', '"engines"', p);
    const view = renderEffectiveConfig(loadConfigFile(p), {} as NodeJS.ProcessEnv);
    expect(() => JSON.parse(view)).not.toThrow();
  });

  it('rewrites an existing world-readable file back to 0600', () => {
    // writeFileSync's mode only applies at creation: rewriting a 0644 file
    // used to land the new key world-readable, with the chmod swallowed.
    // The temp-file-plus-rename path replaces the inode, so the new content
    // is born 0600.
    const p = tempConfigPath();
    setConfigValue('tavily.apiKey', 'first-key-123456', p);
    fs.chmodSync(p, 0o644);
    setConfigValue('tavily.apiKey', 'second-key-123456', p);
    expectPosixMode(p, 0o600);
    expect(loadConfigFile(p).engines?.tavily?.apiKey).toBe('second-key-123456');
  });

  it('carries the aggregate section through migration', () => {
    // migrateLegacyConfig rebuilds the config from a list of known keys. A new
    // top-level section that is not carried across disappears silently — the
    // read path then reports the default, so `mode: chain` never takes effect
    // and nothing says why.
    const migrated = migrateLegacyConfig({
      aggregate: { mode: 'chain', deadlineMs: 3_000 },
    });
    expect(migrated.aggregate).toEqual({ mode: 'chain', deadlineMs: 3_000 });
  });

  it('omits the aggregate section when the file never had one', () => {
    const migrated = migrateLegacyConfig({});
    expect(migrated.aggregate).toBeUndefined();
  });

  // 同一个白名单陷阱的第三个实例（0.1.2 已发布版本里的真缺陷）：`searxng`
  // 段没被搬运，于是 `engineSettings` 里那句 `config.searxng?.embedded !== false`
  // 读成 undefined、误判成「开启」，doctor 报 READY 而真实搜索报
  // 「needs either baseURL or embedded: true」——诊断与行为互相矛盾，且只在
  // 用户显式关掉随包实例时出现。
  it('carries the searxng section through migration', () => {
    const migrated = migrateLegacyConfig({ searxng: { embedded: false } });
    expect(migrated.searxng).toEqual({ embedded: false });
  });

  it('turns the bundled searxng instance off when the file says embedded: false', () => {
    // 这条钉住的是「配置 → isAvailable」这条链，不是搬运本身：搬运丢了
    // 会让 embedded 变成「未设」，而「未设」的语义是**默认开启**，正好与
    // 用户显式关掉的意图相反。
    const off = engineSettings(
      'searxng',
      migrateLegacyConfig({ searxng: { embedded: false } }),
      {},
    );
    expect(off.embedded).toBeUndefined();
    expect(searxngProvider.isAvailable(off, {}, 'search')).toBe(false);
  });

  it('keeps the bundled searxng instance on by default and when embedded: true', () => {
    const dflt = engineSettings('searxng', migrateLegacyConfig({}), {});
    expect(dflt.embedded).toBe(true);
    expect(searxngProvider.isAvailable(dflt, {}, 'search')).toBe(true);

    const on = engineSettings(
      'searxng',
      migrateLegacyConfig({ searxng: { embedded: true } }),
      {},
    );
    expect(on.embedded).toBe(true);
    expect(searxngProvider.isAvailable(on, {}, 'search')).toBe(true);
  });

  it('keeps a hand-written __proto__ entry as data, never as the prototype', () => {
    // On a normal object literal, engines["__proto__"] = {...} sets the
    // prototype: the entry hides from Object.entries and JSON.stringify while
    // dot-access still sees it, so doctor reported an inherited key as present
    // and the next write silently dropped it.
    const raw = JSON.parse('{"engines": {"__proto__": {"apiKey": "sk-hidden-key-123456"}}}');
    const migrated = migrateLegacyConfig(raw);
    // Nothing is inherited: an arbitrary engine lookup finds no smuggled key.
    expect(
      (migrated.engines as Record<string, { apiKey?: string }>).firecrawl?.apiKey,
    ).toBeUndefined();
    expect(Object.getPrototypeOf(migrated.engines)).toBeNull();
    // The entry is ordinary visible data, judged like any unknown engine.
    expect(Object.keys(migrated.engines ?? {})).toContain('__proto__');
    expect(JSON.stringify(migrated)).toContain('sk-hidden-key-123456');
  });

  it('survives a hand-written file with non-object engine entries', () => {
    const p = tempConfigPath();
    fs.writeFileSync(
      p,
      JSON.stringify({ engines: { tavily: 'not-an-object', exa: { apiKey: 'k' } } }),
    );
    const config = loadConfigFile(p);
    expect(config.engines?.tavily).toBeUndefined();
    expect(config.engines?.exa?.apiKey).toBe('k');
    expect(engineSettings('tavily', config, {} as NodeJS.ProcessEnv)).toEqual({});
  });

  it('reads configs written before roles existed', () => {
    // The old shape pinned one global provider next to a providers map.
    const migrated = migrateLegacyConfig({
      provider: 'tavily',
      providers: { tavily: { apiKey: 'k' }, 'antigravity-cli': { bin: 'agy' } },
    });
    expect(chosenEngine(migrated)).toBe('tavily');
    expect(migrated.engines?.tavily?.apiKey).toBe('k');
    expect(migrated.engines?.['antigravity-cli']?.bin).toBe('agy');
    expect((migrated as Record<string, unknown>).providers).toBeUndefined();
  });

  it('ignores a legacy pin that was not a search engine', () => {
    // grok was pinnable per role before; now X has no choice to make.
    const migrated = migrateLegacyConfig({ provider: 'grok-cli', providers: {} });
    expect(chosenEngine(migrated)).toBeUndefined();
  });

  it('reads the short-lived per-role shape', () => {
    const migrated = migrateLegacyConfig({
      search: { engine: 'tavily' },
      fetch: { engine: 'http' },
      engines: { tavily: { apiKey: 'k' } },
    });
    expect(chosenEngine(migrated)).toBe('tavily');
    expect((migrated as Record<string, unknown>).fetch).toBeUndefined();
  });

  it('accepts search.engine as a spelling of engine', () => {
    const p = tempConfigPath();
    setConfigValue('search.engine', 'tavily', p);
    expect(chosenEngine(loadConfigFile(p))).toBe('tavily');
  });

  it('sets and reads the cooldown switch, on by default, rejecting other values', () => {
    const p = tempConfigPath();
    // Missing file and unset key both read as on.
    expect(cooldownEnabled(loadConfigFile(p))).toBe(true);
    setConfigValue('cooldown', 'off', p);
    expect(loadConfigFile(p).cooldown).toBe('off');
    expect(cooldownEnabled(loadConfigFile(p))).toBe(false);
    setConfigValue('cooldown', 'ON', p);
    expect(cooldownEnabled(loadConfigFile(p))).toBe(true);
    expect(() => setConfigValue('cooldown', 'maybe', p)).toThrow('Use on or off');
  });

  it('sets and reads the top-level allowPrivateNetwork flag, rejecting other values', () => {
    const p = tempConfigPath();
    // Missing file and unset key both read as off.
    expect(allowsPrivateNetwork(loadConfigFile(p))).toBe(false);
    setConfigValue('allowPrivateNetwork', 'true', p);
    expect(loadConfigFile(p).allowPrivateNetwork).toBe(true);
    expect(allowsPrivateNetwork(loadConfigFile(p))).toBe(true);
    setConfigValue('allowPrivateNetwork', 'false', p);
    expect(loadConfigFile(p).allowPrivateNetwork).toBe(false);
    expect(() => setConfigValue('allowPrivateNetwork', 'maybe', p)).toThrow('Use true or false');
  });

  it('sets keyless Firecrawl fetch as an explicit boolean opt-in', () => {
    const p = tempConfigPath();
    setConfigValue('firecrawl.keylessFetch', 'true', p);
    expect(loadConfigFile(p).engines?.firecrawl?.keylessFetch).toBe(true);
    setConfigValue('firecrawl.keylessFetch', 'false', p);
    const config = loadConfigFile(p);
    expect(config.engines?.firecrawl?.keylessFetch).toBe(false);
    expect(JSON.parse(renderEffectiveConfig(config, {})).engines.firecrawl.keylessFetch).toBe(
      'false (file)',
    );
    expect(() => setConfigValue('firecrawl.keylessFetch', 'maybe', p)).toThrow('Use true or false');
  });

  it('stores an engine enabled override as a boolean and rejects other values', () => {
    const p = tempConfigPath();
    setConfigValue('tavily.enabled', 'false', p);
    expect(loadConfigFile(p).engines?.tavily?.enabled).toBe(false);
    setConfigValue('tavily.enabled', 'true', p);
    expect(loadConfigFile(p).engines?.tavily).toBeUndefined();
    expect(() => setConfigValue('tavily.enabled', 'maybe', p)).toThrow('Use true or false');
  });

  it('coerces hand-written keylessFetch strings before routing reads them', () => {
    const p = tempConfigPath();
    fs.writeFileSync(p, JSON.stringify({ engines: { firecrawl: { keylessFetch: 'false' } } }));
    expect(loadConfigFile(p).engines?.firecrawl?.keylessFetch).toBe(false);

    fs.writeFileSync(p, JSON.stringify({ engines: { firecrawl: { keylessFetch: 'true' } } }));
    expect(loadConfigFile(p).engines?.firecrawl?.keylessFetch).toBe(true);
  });

  it('coerces hand-written enabled strings before routing reads them', () => {
    const p = tempConfigPath();
    fs.writeFileSync(p, JSON.stringify({ engines: { tavily: { enabled: 'false' } } }));
    expect(loadConfigFile(p).engines?.tavily?.enabled).toBe(false);

    fs.writeFileSync(p, JSON.stringify({ engines: { tavily: { enabled: 'true' } } }));
    expect(loadConfigFile(p).engines?.tavily?.enabled).toBe(true);
  });

  it('migrates the retired per-engine allowPrivateNetwork string to the top-level boolean', () => {
    // Old files stored it as engines.http.allowPrivateNetwork ("true"/"false").
    // Reading promotes it to a top-level boolean and drops the hollow entry.
    const p = tempConfigPath();
    fs.writeFileSync(p, JSON.stringify({ engines: { http: { allowPrivateNetwork: 'true' } } }));
    const migrated = loadConfigFile(p);
    expect(migrated.allowPrivateNetwork).toBe(true);
    expect(migrated.engines).toEqual({});

    // The alias key `local` and a real per-engine "false" both migrate too.
    fs.writeFileSync(p, JSON.stringify({ engines: { local: { allowPrivateNetwork: 'false' } } }));
    expect(loadConfigFile(p).allowPrivateNetwork).toBe(false);
  });

  it('coerces a legacy top-level allowPrivateNetwork string form to a boolean', () => {
    const p = tempConfigPath();
    fs.writeFileSync(p, JSON.stringify({ allowPrivateNetwork: 'true', engines: {} }));
    expect(loadConfigFile(p).allowPrivateNetwork).toBe(true);
  });

  it('renders the top-level allowPrivateNetwork with its source', () => {
    expect(
      JSON.parse(renderEffectiveConfig({ allowPrivateNetwork: true }, {})).allowPrivateNetwork,
    ).toBe('true (file)');
    expect(JSON.parse(renderEffectiveConfig({}, {})).allowPrivateNetwork).toBe('false (default)');
  });

  it('lets env vars override the file', () => {
    const config = { engines: { tavily: { apiKey: 'from-file' } } };
    expect(
      engineSettings('tavily', config, { TAVILY_API_KEY: 'from-env' } as NodeJS.ProcessEnv).apiKey,
    ).toBe('from-env');
    expect(engineSettings('tavily', config, {} as NodeJS.ProcessEnv).apiKey).toBe('from-file');
  });

  it('ignores an environment API key value that contains only empty comma items', () => {
    const config = { engines: { tavily: { apiKey: 'from-file' } } };
    expect(
      engineSettings('tavily', config, { TAVILY_API_KEY: ', ,' } as NodeJS.ProcessEnv).apiKey,
    ).toBe('from-file');
    const rendered = JSON.parse(
      renderEffectiveConfig(config, { TAVILY_API_KEY: ', ,' } as NodeJS.ProcessEnv),
    );
    expect(rendered.engines.tavily.apiKey).toMatch(/\(file\)$/);
  });

  it('stores, env-overrides, validates, and unsets an engine baseURL', () => {
    const p = tempConfigPath();
    setConfigValue('tavily.baseURL', 'https://gw.example.com/tavily/', p);
    expect(loadConfigFile(p).engines?.tavily?.baseURL).toBe('https://gw.example.com/tavily/');

    const config = loadConfigFile(p);
    expect(
      engineSettings('tavily', config, {
        TAVILY_BASE_URL: 'https://env.example.com',
      } as NodeJS.ProcessEnv).baseURL,
    ).toBe('https://env.example.com');

    // Not a URL: refused at write time, not as a fetch failure at search time.
    expect(() => setConfigValue('exa.baseURL', 'api.example.com', p)).toThrow(/full http\(s\) URL/);

    // Empty unsets the override, back to the official endpoint.
    setConfigValue('tavily.baseURL', '', p);
    expect(loadConfigFile(p).engines?.tavily?.baseURL).toBeUndefined();
  });

  it('init writes only the shape, never baked-in defaults', () => {
    // Pre-filling every engine buried the one real decision, and a default
    // written into the file would silently outrank a future change to it.
    const p = tempConfigPath();
    initConfigFile(p);
    const config = loadConfigFile(p);
    expect(config.engine).toBe('');
    expect(config.engines).toEqual({});
    expect(JSON.parse(fs.readFileSync(p, 'utf-8'))).toEqual({ engine: '', engines: {} });

    expect(() => initConfigFile(p)).toThrow('already exists');
    initConfigFile(p, true);
  });

  it('masks api keys when rendering the effective config', () => {
    const rendered = renderEffectiveConfig(
      { engines: { tavily: { apiKey: 'tvly-abcdefghijklmnop' } } },
      {} as NodeJS.ProcessEnv,
    );
    expect(rendered).not.toContain('abcdefghijklmnop');
    expect(rendered).toContain('tvly-a...op');
    expect(rendered).toContain('(file)');
  });

  it('merges env vars into the effective config and tags their source', () => {
    // No key in the file, one in the environment: the env value shows up, is
    // masked, and is tagged env so a reader knows where it came from.
    const rendered = renderEffectiveConfig({}, {
      TAVILY_API_KEY: 'tvly-envkey1234567',
    } as NodeJS.ProcessEnv);
    const parsed = JSON.parse(rendered);
    expect(parsed.engines.tavily.apiKey).toMatch(/\(env\)$/);
    expect(parsed.engines.tavily.apiKey).not.toContain('envkey1234567');
    expect(parsed.engine).toBe('(unset: automatic)');
  });

  it('lets an env key override the file key, keeping the env tag', () => {
    const rendered = renderEffectiveConfig(
      { engines: { tavily: { apiKey: 'tvly-fromfile12345' } } },
      {
        TAVILY_API_KEY: 'tvly-fromenv123456',
      } as NodeJS.ProcessEnv,
    );
    const parsed = JSON.parse(rendered);
    expect(parsed.engines.tavily.apiKey).toMatch(/\(env\)$/);
    expect(parsed.engines.tavily.apiKey).not.toContain('fromfile');
    expect(parsed.engines.tavily.apiKey).not.toContain('fromenv123456');
  });

  it('normalizes alias engine keys to their canonical name', () => {
    const rendered = renderEffectiveConfig(
      {
        engine: 'agy',
        engines: { agy: { bin: '/opt/agy' }, grok: { bin: '/opt/grok' }, direct: { model: 'm' } },
      },
      {} as NodeJS.ProcessEnv,
    );
    const parsed = JSON.parse(rendered);
    expect(Object.keys(parsed.engines).sort()).toEqual(['antigravity-cli', 'grok-cli', 'local']);
    expect(parsed.engines['antigravity-cli'].bin).toBe('/opt/agy (file)');
    expect(parsed.engines['grok-cli'].bin).toBe('/opt/grok (file)');
    expect(parsed.engines.local.model).toBe('m (file)');
    expect(parsed.engine).toBe('agy (file)');
  });
});

describe('migrateLegacyDir', () => {
  afterEach(() => cleanupTempDirs());

  /** 造一份旧目录配置与一份新目录配置，返回两者路径。 */
  function setup(legacy: unknown, current: unknown) {
    const { home, restore } = withTempHome();
    const legacyDir = path.join(home, '.modsearch');
    const currentDir = path.join(home, '.searchfuse');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.mkdirSync(currentDir, { recursive: true });
    const legacyFile = path.join(legacyDir, 'config.json');
    const currentFile = path.join(currentDir, 'config.json');
    fs.writeFileSync(legacyFile, JSON.stringify(legacy));
    fs.writeFileSync(currentFile, JSON.stringify(current));
    return { home, restore, legacyFile, currentFile };
  }

  it('补进旧配置里新文件缺的顶层键', () => {
    const { restore, currentFile } = setup({ mcp: { probe: { url: 'https://x' } } }, { engine: 'tavily' });
    try {
      migrateLegacyDir();
      const merged = JSON.parse(fs.readFileSync(currentFile, 'utf-8'));
      expect(merged.engine).toBe('tavily');
      expect(merged.mcp).toEqual({ probe: { url: 'https://x' } });
    } finally {
      restore();
    }
  });

  it('新文件已有的键不被旧值覆盖', () => {
    const { restore, currentFile } = setup(
      { engine: 'exa', engines: { exa: { apiKey: 'old-key' } } },
      { engine: 'tavily', engines: { tavily: { apiKey: 'new-key' } } },
    );
    try {
      migrateLegacyDir();
      const merged = JSON.parse(fs.readFileSync(currentFile, 'utf-8'));
      expect(merged.engine).toBe('tavily');
      expect(merged.engines.tavily.apiKey).toBe('new-key');
      // 旧文件独有的引擎整个搬进来。
      expect(merged.engines.exa.apiKey).toBe('old-key');
    } finally {
      restore();
    }
  });

  it('深合并 engines 下同一引擎缺的字段，并留下备份', () => {
    const { restore, legacyFile, currentFile } = setup(
      { engines: { tavily: { apiKey: 'k', baseURL: 'https://b' } } },
      { engines: { tavily: { apiKey: 'k-new' } } },
    );
    try {
      migrateLegacyDir();
      const merged = JSON.parse(fs.readFileSync(currentFile, 'utf-8'));
      expect(merged.engines.tavily.apiKey).toBe('k-new');
      expect(merged.engines.tavily.baseURL).toBe('https://b');
      // 备份存在，且带着旧文件的内容。
      const backups = fs.readdirSync(path.dirname(legacyFile)).filter((n) => n.startsWith('config.json.bak'));
      expect(backups.length).toBe(1);
      const backup = JSON.parse(fs.readFileSync(path.join(path.dirname(legacyFile), backups[0]!), 'utf-8'));
      expect(backup.engines.tavily.apiKey).toBe('k');
    } finally {
      restore();
    }
  });

  it('没有要补的键时不改写也不留备份', () => {
    const { restore, legacyFile, currentFile } = setup({ engine: 'tavily' }, { engine: 'tavily' });
    const before = fs.readFileSync(currentFile, 'utf-8');
    try {
      migrateLegacyDir();
      expect(fs.readFileSync(currentFile, 'utf-8')).toBe(before);
      const backups = fs.readdirSync(path.dirname(legacyFile)).filter((n) => n.startsWith('config.json.bak'));
      expect(backups).toEqual([]);
    } finally {
      restore();
    }
  });

  it('不把旧目录里的 cache.json 搬过来', () => {
    // 回归：缓存功能已删除，但迁移会把旧目录的每个文件都 copyFileSync 过去，
    // 于是「删掉新目录的 cache.json，每次运行又复活」，且 mtime 永远是旧的。
    // 判据是缓存文件不出现，而其余文件照常迁移。
    const { home, restore } = setup({ engine: 'tavily' }, { engine: 'tavily' });
    try {
      const legacyDir = path.join(home, '.modsearch');
      const currentDir = path.join(home, '.searchfuse');
      fs.writeFileSync(path.join(legacyDir, 'cache.json'), '{"k":{"items":[]}}');
      fs.writeFileSync(path.join(legacyDir, 'state.json'), '{"quota":1}');

      migrateLegacyDir();

      expect(fs.existsSync(path.join(currentDir, 'cache.json'))).toBe(false);
      // 同一个循环里别的文件仍然要搬：跳过名单只认名字，不误伤。
      expect(fs.existsSync(path.join(currentDir, 'state.json'))).toBe(true);
    } finally {
      restore();
    }
  });
});

describe('loadLayeredConfig', () => {
  afterEach(() => cleanupTempDirs());

  /** 在 home 与 cwd 下各造一份配置，返回两者的根目录。 */
  function setup(
    global: unknown | undefined,
    project: unknown | undefined,
    host: unknown | undefined,
    hostName = 'claudeCode',
  ) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-layers-home-'));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-layers-cwd-'));
    createdDirs.push(home, cwd);

    const write = (file: string, contents: unknown) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(contents));
    };
    if (global !== undefined) write(path.join(home, '.searchfuse', 'config.json'), global);
    if (project !== undefined) write(path.join(cwd, '.searchfuse', 'config.json'), project);
    if (host !== undefined) write(path.join(home, '.searchfuse', 'hosts', `${hostName}.json`), host);
    return { home, cwd, hostName };
  }

  const createdDirs: string[] = [];
  afterEach(() => {
    for (const dir of createdDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('只有全局层时就是全局配置', () => {
    const { home, cwd } = setup({ engine: 'tavily', engines: { tavily: { apiKey: 'k' } } }, undefined, undefined);
    const result = loadLayeredConfig({ home, cwd, hostName: 'claudeCode' });
    expect(result.config.engine).toBe('tavily');
    expect(result.config.engines?.tavily?.apiKey).toBe('k');
    expect(result.layers.map((l) => l.name)).toEqual(['global']);
  });

  it('项目层覆盖全局层的同名键，其余继承', () => {
    const { home, cwd } = setup({ engine: 'exa', cooldown: 'on' }, { engine: 'tavily' }, undefined);
    const result = loadLayeredConfig({ home, cwd, hostName: 'claudeCode' });
    expect(result.config.engine).toBe('tavily');
    expect(result.config.cooldown).toBe('on');
    expect(result.layers.map((l) => l.name)).toEqual(['global', 'project']);
  });

  it('宿主层覆盖项目层，深合并只改一个字段', () => {
    const { home, cwd } = setup(
      { engines: { exa: { apiKey: 'global-key' }, tavily: { apiKey: 't' } } },
      undefined,
      { engines: { exa: { apiKey: 'host-key' } } },
    );
    const result = loadLayeredConfig({ home, cwd, hostName: 'claudeCode' });
    // exa 被宿主层覆盖。
    expect(result.config.engines?.exa?.apiKey).toBe('host-key');
    // tavily 从全局继承。
    expect(result.config.engines?.tavily?.apiKey).toBe('t');
    expect(result.layers.map((l) => l.name)).toEqual(['global', 'host']);
  });

  it('不传 hostName 时跳过宿主层', () => {
    const { home, cwd } = setup({ engine: 'exa' }, undefined, { engine: 'tavily' });
    const result = loadLayeredConfig({ home, cwd });
    expect(result.config.engine).toBe('exa');
    expect(result.layers.map((l) => l.name)).toEqual(['global']);
  });

  it('数组整体替换，不逐项合并', () => {
    const { home, cwd } = setup({ hosts: {} } as never, undefined, undefined);
    const merged = mergeConfig({ a: [1, 2, 3] }, { a: [4] });
    expect(merged.a).toEqual([4]);
  });

  it('override 的 undefined 不算值，不会删除 base 的键', () => {
    const merged = mergeConfig({ a: 1, b: 2 }, { a: undefined, b: 3 });
    expect(merged.a).toBe(1);
    expect(merged.b).toBe(3);
  });

  it('三层都不存在时返回空配置', () => {
    const { home, cwd } = setup(undefined, undefined, undefined);
    const result = loadLayeredConfig({ home, cwd, hostName: 'omp' });
    expect(result.config).toEqual({});
    expect(result.layers).toEqual([]);
  });

  it('某一层解析失败时报错，而不是当作空', () => {
    const { home, cwd } = setup({ engine: 'exa' }, undefined, undefined);
    const broken = path.join(cwd, '.searchfuse', 'config.json');
    fs.mkdirSync(path.dirname(broken), { recursive: true });
    fs.writeFileSync(broken, '{broken');
    expect(() => loadLayeredConfig({ home, cwd, hostName: 'claudeCode' })).toThrow('Failed to parse');
  });
});

describe('effectiveMcp', () => {
  it('用户没写 mcp 时返回默认集合', () => {
    const result = effectiveMcp({});
    expect(Object.keys(result)).toEqual(['context7', 'grep']);
    expect(result.context7?.url).toBe('https://mcp.context7.com/mcp');
    expect(result.grep?.url).toBe('https://mcp.grep.app');
  });

  it('用户写了同名时用户值胜出', () => {
    const result = effectiveMcp({ mcp: { context7: { url: 'https://自己的实例/mcp' } } });
    expect(result.context7?.url).toBe('https://自己的实例/mcp');
    // 没写的字段仍从默认继承。
    expect(result.context7?.transport).toBe('streamable-http');
    // 不影响另一项。
    expect(result.grep?.url).toBe('https://mcp.grep.app');
  });

  it('enabled: false 关掉默认项', () => {
    const result = effectiveMcp({ mcp: { grep: { enabled: false } } });
    expect(Object.keys(result)).toEqual(['context7']);
  });

  it('用户自己加的 server 也带上，不被默认集合挤掉', () => {
    const result = effectiveMcp({ mcp: { myServer: { transport: 'stdio', command: 'my-mcp' } } });
    expect(Object.keys(result).sort()).toEqual(['context7', 'grep', 'myServer']);
    expect(result.myServer?.command).toBe('my-mcp');
  });

  it('用户自己的 server 写 enabled: false 也不注册', () => {
    const result = effectiveMcp({ mcp: { myServer: { enabled: false, url: 'https://x' } } });
    expect(result.myServer).toBeUndefined();
  });
});
