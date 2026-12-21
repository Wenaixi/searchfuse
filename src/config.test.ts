import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  allowsPrivateNetwork,
  chosenEngine,
  cooldownEnabled,
  engineSettings,
  initConfigFile,
  loadConfigFile,
  effectiveMcp,
  migrateLegacyConfig,
  migrateLegacyDir,
  renderEffectiveConfig,
  setConfigValue,
} from './config.ts';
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

  it('does not echo a pasted secret when the JSON is unparseable', () => {
    // V8 的解析错误会引用输入片段（前后各 10 个字符）。旧实现原样拼接，
    // 于是密钥前缀跟着进终端与 agent 上下文。
    const p = tempConfigPath();
    fs.writeFileSync(p, '{"apiKey": sk-live-SECRET1234567890}');
    let message = '';
    try {
      loadConfigFile(p);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('Fix or delete the file');
    expect(message).not.toContain('sk-live');
  });

  it('treats a top-level JSON array as no config, and never rewrites it as an object', () => {
    // 数组也是 typeof 'object'。早先它被当成配置读入，数字下标成了配置键；
    // 下一次 config set 整份回写后，文件从数组变成 {"0": ...} 的对象，
    // 用户原来的形状被永久腐蚀。与卡片读取方同一判据。
    const p = tempConfigPath();
    fs.writeFileSync(p, JSON.stringify([{ engine: 'tavily' }]));
    expect(loadConfigFile(p)).toEqual({});

    setConfigValue('cooldown', 'off', p);
    const written = JSON.parse(fs.readFileSync(p, 'utf-8')) as Record<string, unknown>;
    expect(written).not.toHaveProperty('0');
    expect(written.cooldown).toBe('off');
  });

  it('sets role engines and engine settings, 0600, either key shape', () => {
    const p = tempConfigPath();
    setConfigValue('engine', 'tavily', p);
    setConfigValue('tavily.apiKey', 'tvly-secret-123456', p);
    setConfigValue('engines.antigravity-cli.bin', '/opt/agy', p);

    const config = loadConfigFile(p);
    expect(chosenEngine(config)).toBe('tavily');
    expect(config.engines?.tavily?.apiKey).toBe('tvly-secret-123456');
    expect(config.engines?.['antigravity-cli']?.bin).toBe('/opt/agy');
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

  it('accepts the largest idle exit that fits the timer and rejects one second more', () => {
    // setTimeout 的上限是 2^31-1 毫秒，空闲退出还加 2 秒确认窗：2147482 秒
    // 会溢出成 1ms，服务监听后立刻退出。必须在写盘前拒绝。
    const p = tempConfigPath();
    setConfigValue('serve.idleExitSeconds', '2147481', p);
    expect(loadConfigFile(p).serve?.idleExitSeconds).toBe(2_147_481);
    expect(() => setConfigValue('serve.idleExitSeconds', '2147482', p)).toThrow(
      /at most 2147481/,
    );
    // 被拒之后文件仍是上一个合法值。
    expect(loadConfigFile(p).serve?.idleExitSeconds).toBe(2_147_481);
  });

  it('accepts the full 16-bit port range and rejects anything above it', () => {
    // 配置层放行 70000 时，serve 启动仍会拒绝它（main.ts 的 invalid port）：
    // 用户看到「保存成功」，服务却永远起不来。0 表示由内核挑端口，必须保留。
    const p = tempConfigPath();
    setConfigValue('serve.port', '0', p);
    expect(loadConfigFile(p).serve?.port).toBe(0);
    setConfigValue('serve.port', '65535', p);
    expect(loadConfigFile(p).serve?.port).toBe(65535);

    const before = fs.readFileSync(p, 'utf-8');
    expect(() => setConfigValue('serve.port', '65536', p)).toThrow(/invalid port/i);
    expect(() => setConfigValue('serve.port', '70000', p)).toThrow(/invalid port/i);
    // 被拒之后文件一个字节都不变。
    expect(fs.readFileSync(p, 'utf-8')).toBe(before);
  });

  it('keeps unknown top-level keys across config set', () => {
    // 卡片保存是整份回写，未知键天然保留；CLI 却是白名单重建。
    // 用户在配置里手写的扩展段不能因为跑一次 config set 就消失，
    // 否则同一条规则在两个写入方上行为相反。
    const p = tempConfigPath();
    fs.writeFileSync(
      p,
      JSON.stringify({ engine: 'exa', myExtensionSection: { note: 'keep me' } }),
    );

    setConfigValue('engine', 'tavily', p);

    expect((loadConfigFile(p) as Record<string, unknown>).myExtensionSection).toEqual({
      note: 'keep me',
    });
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

  it('redacts pasted secrets echoed as key text, keeping ordinary typos visible', () => {
    // 密钥粘在键名位置是记录过的事故：三条错误路径都不能回显它。
    const p = tempConfigPath();
    for (const key of [
      'sk-live-SECRET1234567890',
      'tavily.sk-live-SECRET1234567890',
      'engines.exa.expose.sk-live-SECRET1234567890',
    ]) {
      let message = '';
      try {
        setConfigValue(key, 'x', p);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message, key).toMatch(/Invalid config key|Unknown engine setting/);
      expect(message, key).not.toContain('sk-live');
    }
    // 普通拼写错误仍要原样可见：用户才知道自己写错了什么。
    expect(() => setConfigValue('tavily.apiKye', 'x', p)).toThrow(/apiKye/);
  });

  it('rejects an unknown engine name instead of storing an unreachable setting', () => {
    // The file is read back by canonical lowercase key: a typo'd name would be
    // saved, reported saved, and never read again.
    const p = tempConfigPath();
    expect(() => setConfigValue('tavly.apiKey', 'k', p)).toThrow(/Unknown engine: tavly.*tavily/s);
    // 普通拼写错误要可见，密钥形状的名字却不能回显：同一个出口，两种输入。
    const secret = 'sk-live-SECRET12345678';
    let message = '';
    try {
      setConfigValue(`engines.${secret}.apiKey`, 'x', p);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('Unknown engine');
    expect(message).not.toContain(secret);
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
    // 前 4 + 后 2：长度 ≥16 的 key 只露 6 个字符。早先是前 6 + 后 2，
    // 对 9-15 字符的 key 会露出 8 个、只剩 1 个未知，与「可安全粘贴」冲突。
    expect(view).toContain('tvly...90');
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

  it('treats an explicit empty engine as automatic even when legacy provider sections remain', () => {
    // 卡片把首选引擎清成「自动」时写 engine: ''，而旧 provider 段还留在文件里
    // （卡片保存是整份回写、不迁移）。把空串当成「不存在」会让旧段重新钉住
    // 引擎，用户点掉的那个选择从来没有生效过。
    const p = tempConfigPath();
    fs.writeFileSync(
      p,
      JSON.stringify({ provider: 'tavily', providers: { tavily: { apiKey: 'k' } }, engine: '' }),
    );
    expect(chosenEngine(loadConfigFile(p))).toBeUndefined();

    // 字段整个缺失时，旧段仍是唯一线索，必须回退。
    fs.writeFileSync(
      p,
      JSON.stringify({ provider: 'tavily', providers: { tavily: { apiKey: 'k' } } }),
    );
    expect(chosenEngine(loadConfigFile(p))).toBe('tavily');
  });

  it('does not resurrect consumed legacy sections while keeping unknown keys', () => {
    // 未知顶层键要保留，但已折叠进 engines/engine 的旧段不能原样留下：
    // 留下 provider 会让下一次读取再次迁移它，旧结构在配置里复活。
    const migrated = migrateLegacyConfig(
      JSON.parse(
        '{"provider":"tavily","providers":{"tavily":{"apiKey":"k"}},"custom":{"keep":true}}',
      ),
    ) as Record<string, unknown>;
    expect(migrated.custom).toEqual({ keep: true });
    expect(migrated.provider).toBeUndefined();
    expect(migrated.providers).toBeUndefined();
  });

  it('tolerates a non-string engine in a legacy file instead of a parse error', () => {
    // 手写 "engine": 123 曾在 raw.engine?.trim() 上抛 TypeError，
    // loadConfigFile 再把它包装成「Failed to parse」，把用户引向错误的方向。
    const p = tempConfigPath();
    fs.writeFileSync(p, JSON.stringify({ engine: 123, provider: 'tavily' }));
    expect(() => loadConfigFile(p)).not.toThrow();
    // v2 的 provider 仍是首选来源。
    expect(chosenEngine(loadConfigFile(p))).toBe('tavily');
  });

  it('tolerates non-string provider and search.engine in a legacy file', () => {
    // 与上一条同类：这两个旧字段同样来自手写文件，可能是数字或对象。
    // 直接 .trim() 会抛 TypeError，然后被误报成 JSON 解析失败。
    const p = tempConfigPath();
    fs.writeFileSync(p, JSON.stringify({ provider: 123, providers: { exa: { apiKey: 'k' } } }));
    expect(() => loadConfigFile(p)).not.toThrow();
    // providers 映射照常折叠，非字符串的 provider 只是被当作没配置。
    expect(loadConfigFile(p).engines?.exa?.apiKey).toBe('k');
    expect(chosenEngine(loadConfigFile(p))).toBeUndefined();

    fs.writeFileSync(p, JSON.stringify({ search: { engine: 123 } }));
    expect(() => loadConfigFile(p)).not.toThrow();
    expect(chosenEngine(loadConfigFile(p))).toBeUndefined();
  });

  it('maps the retired local/http engine pin to native', () => {
    // local 与 http 都是已删除的本地抓页引擎名；native 是它现在的实现。
    // 不映射的话，旧配置里残留的名字会指向不存在的引擎，解析时报错或静默失效。
    expect(chosenEngine(migrateLegacyConfig({ engine: 'local' }))).toBe('native');
  });

  it('does not let a retired fetch pin become the search engine', () => {
    // fetch.engine 曾经是抓页引擎选择。抓页现在由 ROLE_PREFERENCE.fetch 的
    // 固定顺序决定，配置里不再有位置；它绝不能被搬成「搜索首选引擎」，
    // 否则旧配置会在用户不知情时改变搜索路由。
    expect(chosenEngine(migrateLegacyConfig({ fetch: { engine: 'http' } }))).toBeUndefined();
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

  it('sets and reads the allowPrivateNetwork switch, off by default, rejecting other values', () => {
    // 抓页恢复后这个开关重新有了消费者：`fetchChain` 把它传进 `TargetPolicy`，
    // 内网与保留地址段的放行由它决定。默认关闭。
    const p = tempConfigPath();
    expect(allowsPrivateNetwork(loadConfigFile(p))).toBe(false);
    setConfigValue('allowPrivateNetwork', 'true', p);
    expect(loadConfigFile(p).allowPrivateNetwork).toBe(true);
    expect(allowsPrivateNetwork(loadConfigFile(p))).toBe(true);
    setConfigValue('allowPrivateNetwork', 'false', p);
    expect(loadConfigFile(p).allowPrivateNetwork).toBe(false);
    expect(allowsPrivateNetwork(loadConfigFile(p))).toBe(false);
    // 大小写与空白容忍，与 on/off 一样。
    setConfigValue('allowPrivateNetwork', ' ON ', p);
    expect(allowsPrivateNetwork(loadConfigFile(p))).toBe(true);
    setConfigValue('allowPrivateNetwork', 'Off', p);
    expect(allowsPrivateNetwork(loadConfigFile(p))).toBe(false);
    // 其它值一律拒收，并点名接受的写法。
    for (const bad of ['yes', '1', 'maybe', '']) {
      expect(() => setConfigValue('allowPrivateNetwork', bad, p)).toThrow(
        /Use true\/false\/on\/off/,
      );
    }
  });

  it('stores an engine enabled override as a boolean and rejects other values', () => {
    const p = tempConfigPath();
    setConfigValue('tavily.enabled', 'false', p);
    expect(loadConfigFile(p).engines?.tavily?.enabled).toBe(false);
    setConfigValue('tavily.enabled', 'true', p);
    expect(loadConfigFile(p).engines?.tavily).toBeUndefined();
    expect(() => setConfigValue('tavily.enabled', 'maybe', p)).toThrow('Use true or false');
  });

  it('keeps an explicit enabled true for an engine that is off unless enabled', () => {
    // antigravity-cli 默认关闭（OFF_UNLESS_ENABLED），README 教的开启命令是
    // `searchfuse config set engines.antigravity-cli.enabled true`。若 true 走
    // 「删键回到默认」，删完仍是关的，那条命令就成了空操作。
    const p = tempConfigPath();
    setConfigValue('engines.antigravity-cli.enabled', 'true', p);
    const config = loadConfigFile(p);
    expect(config.engines?.['antigravity-cli']?.enabled).toBe(true);
    expect(engineSettings('antigravity-cli', config, {}).enabled).toBe(true);
  });

  it('rejects pinning engine to an engine that cannot search', () => {
    // native 已注册但只有 fetch 角色：钉住它之后搜索路由会静默忽略，
    // 用户却得到「已保存」而毫无反馈。
    const p = tempConfigPath();
    expect(() => setConfigValue('engine', 'native', p)).toThrow(/cannot search/);
    expect(() => setConfigValue('engine', 'native', p)).toThrow(/fetch/);
    expect(loadConfigFile(p).engine).toBeUndefined();
    // 旧拼法 search.engine 走同一个分支，同样拒绝。
    expect(() => setConfigValue('search.engine', 'native', p)).toThrow(/cannot search/);
  });

  it('keeps fetchEngines across load and config set', () => {
    // fetchChain 读 config.fetchEngines，但配置层没有它的 schema；
    // 白名单重建一旦漏搬它，CLI/kernel 路径永远看不到用户写的顺序。
    const p = tempConfigPath();
    fs.writeFileSync(p, JSON.stringify({ fetchEngines: ['native', 'exa'] }));
    expect(loadConfigFile(p).fetchEngines).toEqual(['native', 'exa']);
    setConfigValue('engine', 'tavily', p);
    expect(loadConfigFile(p).fetchEngines).toEqual(['native', 'exa']);
  });

  it('coerces hand-written keylessFetch strings before routing reads them', () => {
    const p = tempConfigPath();
    fs.writeFileSync(p, JSON.stringify({ engines: { firecrawl: { keylessFetch: 'false' } } }));
    expect(loadConfigFile(p).engines?.firecrawl?.keylessFetch).toBe(false);

    fs.writeFileSync(p, JSON.stringify({ engines: { firecrawl: { keylessFetch: 'true' } } }));
    expect(loadConfigFile(p).engines?.firecrawl?.keylessFetch).toBe(true);
  });

  it('sets keylessFetch through the CLI and reads it back', () => {
    // 回归：白名单没有 keylessFetch 时，字段检查先于 keylessFetch 分支拒绝，
    // 那个分支永远不可达；而抓页 provider 仍读它，用户只能手改文件。
    const p = tempConfigPath();
    setConfigValue('firecrawl.keylessFetch', 'false', p);
    expect(loadConfigFile(p).engines?.firecrawl?.keylessFetch).toBe(false);
    setConfigValue('firecrawl.keylessFetch', 'true', p);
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

  it('advertises allowPrivateNetwork in the effective config view, now that it works again', () => {
    // 抓页恢复后这个开关是 TargetPolicy 的唯一来源，所以必须回显——
    // 设了却不显示，用户会以为没生效。旧行为（刻意不回显）守的是
    // 「抓页已移除」那个已经不存在的世界。
    const on = JSON.parse(renderEffectiveConfig({ allowPrivateNetwork: true }, {}));
    expect(on.allowPrivateNetwork).toBe('on (file)');
    const off = JSON.parse(renderEffectiveConfig({}, {}));
    expect(off.allowPrivateNetwork).toBe('off (default)');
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

    // 拒绝消息不回显内嵌凭据：它会进终端历史与日志。
    let message = '';
    try {
      setConfigValue('exa.baseURL', 'ftp://user:hunter2-secret@host', p);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/baseURL/);
    expect(message).not.toContain('hunter2-secret');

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
    expect(rendered).toContain('tvly...op');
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
        engines: { agy: { bin: '/opt/agy' }, tavily: { apiKey: 'k' } },
      },
      {} as NodeJS.ProcessEnv,
    );
    const parsed = JSON.parse(rendered);
    expect(Object.keys(parsed.engines).sort()).toEqual(['antigravity-cli', 'tavily']);
    expect(parsed.engines['antigravity-cli'].bin).toBe('/opt/agy (file)');
    expect(parsed.engine).toBe('agy (file)');
  });

  it('shows every known top-level section the runtime reads', () => {
    // config show 曾只渲染 engine/cooldown/allowPrivateNetwork/engines 四个键，
    // 而 KNOWN_TOP_LEVEL_KEYS 有 9 个。用户排查 aggregate/serve/hosts/mcp
    // 是否被读到时，最自然的结论就是「没读到」。
    const rendered = renderEffectiveConfig(
      {
        aggregate: { mode: 'rrf', deadlineMs: 3000 },
        serve: { port: 7799, idleExitSeconds: 5 },
        hosts: { dsh: { enabled: false } },
        fetchEngines: ['firecrawl', 'native'],
        mcp: { probe: { transport: 'streamable-http', url: 'https://mcp.example/mcp' } },
      },
      {} as NodeJS.ProcessEnv,
    );
    const parsed = JSON.parse(rendered);
    expect(parsed.aggregate).toEqual({ mode: 'rrf', deadlineMs: 3000 });
    expect(parsed.serve).toEqual({ port: 7799, idleExitSeconds: 5 });
    expect(parsed.hosts).toEqual({ dsh: { enabled: false } });
    expect(parsed.fetchEngines).toEqual(['firecrawl', 'native']);
    expect(parsed.mcp.probe.url).toBe('https://mcp.example/mcp');
  });

  it('masks MCP credentials field by field instead of stringifying the section', () => {
    const rendered = renderEffectiveConfig(
      {
        mcp: {
          probe: {
            transport: 'streamable-http',
            url: 'https://user:hunter2@mcp.example/mcp',
            headers: { Authorization: 'Bearer super-secret-token', 'X-Custom': 'plain-secret' },
            env: { API_TOKEN: 'env-secret' },
            apiKey: 'another-secret',
          },
        },
      },
      {} as NodeJS.ProcessEnv,
    );
    for (const secret of [
      'hunter2',
      'super-secret-token',
      'plain-secret',
      'env-secret',
      'another-secret',
    ]) {
      expect(rendered).not.toContain(secret);
    }
    const parsed = JSON.parse(rendered);
    expect(parsed.mcp.probe.headers.Authorization).toBe('****');
    expect(parsed.mcp.probe.env.API_TOKEN).toBe('****');
    expect(parsed.mcp.probe.url).toContain('mcp.example');
  });

  it('masks arbitrary and short query values in MCP URLs and engine baseURL/proxy', () => {
    const rendered = renderEffectiveConfig(
      {
        engines: {
          youcom: {
            baseURL:
              'https://gw.example/v1?access_token=supersecretvalue123&api_key=abc123&foo=customsecretvalue123',
            proxy:
              'http://user:proxypass99@proxy.example:8080?token=customsecretvalue456',
          },
        },
        mcp: {
          q: {
            transport: 'streamable-http',
            url: 'https://user:mcpsecret99@mcp.example.test/mcp?api_key=hunter2-secret&access_token=supersecretvalue123',
          },
        },
      },
      {} as NodeJS.ProcessEnv,
    );
    for (const secret of [
      'supersecretvalue123',
      'abc123',
      'customsecretvalue123',
      'proxypass99',
      'customsecretvalue456',
      'mcpsecret99',
      'hunter2-secret',
    ]) {
      expect(rendered).not.toContain(secret);
    }
    expect(rendered).toContain('[redacted]');
    // 末道 redactSecrets 会把 `***@` 继续归一成 `[redacted]@`，两者都算已掩码。
    expect(rendered).toMatch(/(\*\*\*|\[redacted\])@proxy\.example:8080/);
    expect(rendered).toMatch(/https:\/\/.+\@mcp\.example\.test\/mcp/);
    expect(rendered).not.toContain('user:');
  });

  it('does not invent sections the file never had', () => {
    const parsed = JSON.parse(renderEffectiveConfig({}, {} as NodeJS.ProcessEnv));
    for (const key of ['aggregate', 'serve', 'hosts', 'fetchEngines', 'mcp']) {
      expect(parsed).not.toHaveProperty(key);
    }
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

  it('备份将被覆盖的当前配置，并以原子写落盘', () => {
    // 回归：备份的是旧文件，却被单次 writeFileSync 非原子地覆盖当前文件。
    // 中途失败会留下半截当前配置，而且没有任何当前内容的回退材料。
    const { restore, currentFile } = setup(
      { mcp: { probe: { url: 'https://x' } } },
      { engine: 'tavily', serve: { port: 1234 } },
    );
    const before = fs.readFileSync(currentFile, 'utf-8');
    // 注入一个确定性的写入失败：临时文件名的随机部分由 Date.now 与
    // Math.random 决定，提前占住那个路径（建成目录），writeFileSync 就会
    // 以 EISDIR 失败。没有 mock fs 模块，跨平台成立。
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const tmp = path.join(
      path.dirname(currentFile),
      `.config.${process.pid}.${1_700_000_000_000}.${(0.5).toString(36).slice(2)}.tmp`,
    );
    fs.mkdirSync(tmp);
    try {
      migrateLegacyDir();
    } finally {
      nowSpy.mockRestore();
      randomSpy.mockRestore();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    try {
      // 当前配置一个字节都没变：不是直写留下的半截。
      expect(fs.readFileSync(currentFile, 'utf-8')).toBe(before);
      // 当前文件的备份存在，内容就是覆盖前的内容。
      const dir = path.dirname(currentFile);
      const backups = fs.readdirSync(dir).filter((n) => n.startsWith('config.json.bak-'));
      const containsBefore = backups.some(
        (n) => fs.readFileSync(path.join(dir, n), 'utf-8') === before,
      );
      expect(containsBefore).toBe(true);
    } finally {
      restore();
    }
  });

  it('不把用户在新区里有意删掉的键从旧目录补回来', () => {
    // 旧目录是复制而非移动、永不删除，合并规则又是「新文件缺的键从旧文件补」。
    // 没有「已合并」标记时，用户在新文件里删掉一个引擎或字段，下一条命令
    // 就又把它复活了。标记只在成功合并后写，所以这条第二次迁移必须什么都不补。
    const { restore, legacyFile, currentFile } = setup(
      { keyA: 'legacy-a', keyB: 'legacy-b' },
      {},
    );
    try {
      migrateLegacyDir();
      const first = JSON.parse(fs.readFileSync(currentFile, 'utf-8'));
      expect(first.keyA).toBe('legacy-a');
      expect(first.keyB).toBe('legacy-b');

      // 用户在新文件里有意删掉 keyA。
      delete first.keyA;
      fs.writeFileSync(currentFile, JSON.stringify(first));

      migrateLegacyDir();

      const second = JSON.parse(fs.readFileSync(currentFile, 'utf-8'));
      expect(second).not.toHaveProperty('keyA');
      expect(second.keyB).toBe('legacy-b');
      // 旧目录保留（可回退），标记写在它里面。
      expect(fs.existsSync(legacyFile)).toBe(true);
      expect(fs.existsSync(path.join(path.dirname(legacyFile), '.merged-into-searchfuse'))).toBe(true);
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
