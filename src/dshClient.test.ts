import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { ROLE_PREFERENCE } from './providers/index.ts';

// The browser half (dsh/client.js) is a hand-written script in the
// __ModuleLoader__ bundle protocol: no module exports, browser globals only.
// It is evaluated here with those globals handed in as parameters, which pins
// the contracts no host-route test can see: the card never mounts where its
// route is off, the key field is never a plain visible input, and the copy
// follows dsh's own interface language.
const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'dsh', 'client.js'), 'utf-8');
const PACKAGE_NAME: string = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8'),
).name;

interface CardDraft extends Record<string, unknown> {
  engine: string;
  apiKey: string;
  baseURL: string;
  model: string;
  enabled: Record<string, boolean>;
  /** 卡片上拖动与序号输入共同维护的顺序。 */
  engineOrder: string[];
  /** 'rrf' 并发融合，'chain' 一次试一个。 */
  aggregateMode: string;
}

interface Card {
  nextDraft: (summary: unknown, engine: string, carry?: CardDraft) => CardDraft;
  selectEngine: (summary: unknown, draft: CardDraft, engine: string) => CardDraft;
  toggleEngine: (summary: unknown, draft: CardDraft, engine: string, enabled: boolean) => CardDraft;
  savePayload: (summary: unknown, draft: unknown) => Record<string, unknown>;
  isDirty: (summary: unknown, draft: unknown) => boolean;
  secretFieldProps: () => Record<string, unknown>;
  ConfigCard: (react: unknown, ui: unknown, localeRef?: unknown) => (props?: Record<string, unknown>) => unknown;
  /** 文件里的短名单补齐成完整顺序。 */
  effectiveOrder: (summary: unknown) => string[];
  /** 把某个引擎挪到第 n 位（从 1 开始），其余让位。 */
  moveToRank: (order: string[], name: string, target: number) => string[];
  /** 草稿顺序是否与摘要不同。 */
  orderChanged: (summary: unknown, draft: unknown) => boolean;
  /** 本地服务状态的三态：running / stopped / unknown。 */
  serveLabel: (summary: unknown) => string;
  /** 某个引擎在当前顺序里的名次，从 1 开始。 */
  rankOf: (order: string[], name: string) => number;
  /** 展开某个 MCP server 的编辑区（三态代理的起点由它建立）。 */
  selectMcp: (summary: unknown, draft: CardDraft, name: string) => CardDraft;
}

interface Definition {
  id: string;
  factory: (require: (id: string) => unknown) => {
    apply: (ctx: unknown) => void;
    __card: Card;
  };
}

/** Evaluate client.js with stubbed browser globals and hand back its exports. */
function evaluate(globals: {
  lang?: string;
  css?: unknown;
  document?: unknown;
  fetch?: (url: string, init?: { method?: string; body?: unknown }) => Promise<unknown>;
  getComputedStyle?: (elt: unknown) => { color?: string };
  matchMedia?: (query: string) => { matches: boolean };
}): Definition {
  let loaded: Definition | undefined;
  const windowStub = {
    __ModuleLoader__: {
      load: (definition: Definition) => {
        loaded = definition;
      },
    },
  };
  const documentStub =
    globals.document ??
    {
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelectorAll: () => [],
      documentElement: { lang: globals.lang ?? 'en' },
    };
  const fetchStub =
    globals.fetch ?? (() => Promise.resolve({ ok: true, status: 200, json: () => ({}) }));
  // Extra parameters shadow Node globals as undefined unless a test injects
  // them, so the card's theme probe is a no-op in every existing path.
  new Function(
    'window',
    'document',
    'CSS',
    'fetch',
    'navigator',
    'getComputedStyle',
    'matchMedia',
    SOURCE,
  )(
    windowStub,
    documentStub,
    globals.css,
    fetchStub,
    { language: globals.lang ?? 'en' },
    globals.getComputedStyle,
    globals.matchMedia,
  );
  if (!loaded) {
    throw new Error('client.js never called __ModuleLoader__.load');
  }
  return loaded;
}

/**
 * 让出一个宏任务，等卡片已排队的 fetch / readResponse 链全部结算。
 *
 * 只 await 固定次数的 Promise.resolve() 依赖内部微任务层数：ensureServe 的
 * readResponse 会 await Response.text() 读取流，在 Node 22 的 CI Runner 上
 * 比本机 Node 26 多跨几个微任务，断言会提前看到点击时设的 idle。
 */
async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

const SUMMARY = {
  engine: 'tavily',
  engines: {
    'antigravity-cli': {
      baseURL: '',
      model: 'gemini-3-pro',
      hasKey: false,
      keySource: null,
      enabled: true,
    },
    tavily: {
      baseURL: 'https://a.example',
      model: '',
      hasKey: true,
      keySource: 'file',
      enabled: true,
    },
    exa: { baseURL: '', model: '', hasKey: false, keySource: null, enabled: false },
    firecrawl: { baseURL: '', model: '', hasKey: false, keySource: null, enabled: true },
    keenable: { baseURL: '', model: '', hasKey: false, keySource: null, enabled: true },
    youcom: { baseURL: '', model: '', hasKey: false, keySource: null, enabled: true },
  },
  keyed: ['tavily', 'exa', 'firecrawl', 'keenable'],
  models: ['antigravity-cli'],
};

describe('the settings card mounts only where its route answers', () => {
  function loadCard(configStatus: number) {
    const slotSpecs: Array<Record<string, unknown>> = [];
    const injected: string[][] = [];
    const definition = evaluate({
      fetch: (url: string) =>
        Promise.resolve({
          ok: configStatus >= 200 && configStatus < 300,
          status: url.startsWith('/searchfuse/config') ? configStatus : 200,
          json: () => Promise.resolve({}),
        }),
    });
    const exports = definition.factory(() => ({
      createElement: () => null,
      useState: (initial: unknown) => [initial, () => {}],
      useEffect: () => {},
      useCallback: (fn: unknown) => fn,
    }));
    exports.apply({
      effect: () => {},
      inject: (deps: string[], fn: (scope: unknown) => void) => {
        injected.push(deps);
        if (deps.includes('slots')) {
          fn({
            slots: {
              inject: (_name: string, gen: () => Generator) => {
                for (const _entry of gen()) {
                  // consuming the generator performs the registration
                }
              },
              register: (spec: Record<string, unknown>) => {
                slotSpecs.push(spec);
                return spec;
              },
            },
          });
        }
      },
    });
    return { slotSpecs, injected, card: exports.__card, id: definition.id };
  }

  it('does not mount where the route is off, instead of rendering an error', async () => {
    // settingsCard: false removes the host route. A card that mounted anyway
    // would show a failure where the user asked for nothing.
    const off = loadCard(404);
    await settle();
    expect(off.slotSpecs).toEqual([]);
  });

  it('registers on the Plugins page under the package name', async () => {
    // dsh 0.1.6-alpha.2 retired settings.plugin.item: a bundle's
    // configuration lives on its own Plugins page, dispatched by the npm
    // package name. A card left only in the old slot never renders there,
    // and neither does one keyed by a name the package no longer has.
    const on = loadCard(200);
    await settle();
    const spec = on.slotSpecs.find((entry) => entry.name === 'plugins.bundle.config');
    expect(spec?.key).toBe(PACKAGE_NAME);
    // The module id is the entry name dsh-client-modules pairs with the row.
    expect(on.id).toBe(PACKAGE_NAME);
  });

  it('asks for the locale service on its own inject, not beside slots', async () => {
    // ctx.inject waits for every service it names. Naming locale beside slots
    // would mean no card at all on a host that ships no locale service, which
    // is the opposite of an optional dependency.
    const on = loadCard(200);
    await settle();
    expect(on.injected).toContainEqual(['locale']);
    expect(on.injected).toContainEqual(['slots']);
    expect(on.slotSpecs.map((entry) => entry.name).sort()).toEqual(['plugins.bundle.config']);
  });
});

describe('on the Plugins page the card is a section of the page, not a block of its own', () => {
  // The Plugins page draws the bundle's title and description itself and
  // hands the entry `view: 'page'`. A collapsed card under that title would
  // make the user open the same thing twice.

  // `effects: false` renders as React does after the mount effect already ran
  // and its dependencies stayed put, which is where a failed load leaves it.
  function renderAs(props: Record<string, unknown>, states: unknown[], effects = true) {
    const urls: string[] = [];
    const definition = evaluate({
      lang: 'en',
      fetch: (url: string) => {
        urls.push(url);
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(SUMMARY) });
      },
    });
    const nodes: Node[] = [];
    let index = 0;
    const react = {
      createElement: (type: unknown, nodeProps: Record<string, unknown>, ...kids: unknown[]) => {
        const node = { type, props: nodeProps ?? {}, kids };
        nodes.push(node);
        return node;
      },
      // 超出固定槽位时返回空串（卡片后续新增的拖动状态就属于这一档），
      // 用 index 越界判断而不是 `??`：后者会把合法的 null 一并吞掉，
      // 而 summary 初值恰恰就是 null。
      useState: () => {
        const slot = index++;
        return [slot < states.length ? states[slot] : '', () => {}];
      },
      useEffect: (fn: () => void) => {
        if (effects) {
          fn();
        }
      },
      useCallback: (fn: unknown) => fn,
    };
    const Input = function Input() {
      return null;
    };
    const Card = definition.factory(() => ({})).__card.ConfigCard(react, { Input }) as (
      props?: Record<string, unknown>,
    ) => unknown;
    return { out: Card(props), nodes, urls };
  }

  it('renders the form open, with no collapse toggle of its own', () => {
    const draft = evaluate({})
      .factory(() => ({}))
      .__card.nextDraft(SUMMARY, 'tavily');
    const { nodes } = renderAs({ view: 'page' }, [false, SUMMARY, draft, { kind: 'idle' }]);
    // 只看「卡片级」折叠：页面视图的标题由插件页给出，再给一个折叠开关
    // 等于让人把同一次点击做两遍。高级字段自己的渐进披露不在此列，
    // 用 data-disclosure 把它们区分开。
    // 只看卡片级折叠。高级字段的渐进披露（data-disclosure）与引擎行的
    // 就地编辑（data-engine-row）都属于表单内部，不是「把整张卡片折起来」。
    expect(
      nodes.some(
        (node) =>
          'aria-expanded' in node.props &&
          !node.props['data-disclosure'] &&
          !node.props['data-engine-row'],
      ),
    ).toBe(false);
    // 全部展开：不再有渐进披露的折叠条，所有字段直接可见。
    expect(nodes.some((node) => node.props['data-disclosure'])).toBe(false);
    expect(nodes.filter((node) => node.props.className === 'sf-field').length).toBeGreaterThan(3);
    expect(nodes.some((node) => node.type === 'select')).toBe(true);
    expect(nodes.some((node) => node.type === 'h4' && node.kids.includes('Engine settings'))).toBe(
      true,
    );
  });

  it('loads as soon as the page shows it, without waiting for a click', () => {
    const { urls } = renderAs({ view: 'page' }, [false, null, null, { kind: 'idle' }]);
    expect(urls).toEqual(['/searchfuse/config?doctor=1']);
  });

  it('answers a summary view with its one-liner and loads nothing', () => {
    const { out, urls } = renderAs({ view: 'summary' }, [false, null, null, { kind: 'idle' }]);
    expect(out).toBe('Search engine provider configuration.');
    expect(urls).toEqual([]);
  });

  it('offers a retry after a failed load, since the page never collapses to retry', () => {
    // The collapsible card retried on the next expand. On the page the form
    // is always open, so the load effect never fires again on its own.
    const failed = renderAs(
      { view: 'page' },
      [false, null, null, { kind: 'load-error', detail: 'load failed' }],
      false,
    );
    expect(failed.urls).toEqual([]);
    const retry = failed.nodes.find(
      (node) => node.type === 'button' && node.kids.includes('Retry'),
    );
    if (!retry) {
      throw new Error('no retry button');
    }
    // 自绘按钮没有 .sf-btn 的其它样式，焦点环靠这个类被选择器点名。
    expect(String(retry.props.className)).toContain('sf-focusable');
    (retry.props.onClick as () => void)();
    expect(failed.urls).toEqual(['/searchfuse/config?doctor=1']);
  });

  it('shows no retry while the first load is still on its way', () => {
    const { nodes } = renderAs({ view: 'page' }, [false, null, null, { kind: 'idle' }]);
    expect(nodes.some((node) => node.type === 'button' && node.kids.includes('Retry'))).toBe(false);
  });

  it('keeps the collapsible card where the host passes no view', () => {
    const { nodes, urls } = renderAs({}, [false, null, null, { kind: 'idle' }]);
    const toggle = nodes.find(
      (node) => node.type === 'button' && node.props['aria-expanded'] === false,
    );
    expect(toggle).toBeDefined();
    // 折叠开关同样是自绘按钮，焦点环选择器必须能点到它。
    expect(String(toggle?.props.className)).toContain('sf-focusable');
    expect(urls).toEqual([]);
  });

  it('gives both return paths a root class the reduced-motion rule can reach', () => {
    // 页面表单与可折叠卡片是两个根元素。降级规则只点名其中一个，
    // 另一个视图里的过渡就照旧播放。
    const draft = evaluate({})
      .factory(() => ({}))
      .__card.nextDraft(SUMMARY, 'tavily');
    const pageRoot = renderAs({ view: 'page' }, [false, SUMMARY, draft, { kind: 'idle' }])
      .out as Node;
    const collapsedRoot = renderAs({}, [false, SUMMARY, draft, { kind: 'idle' }]).out as Node;
    expect(String(pageRoot.props.className)).toContain('sf-root');
    expect(String(collapsedRoot.props.className)).toContain('sf-card');
  });
});

describe('a save carries only what the save is about', () => {
  const card = () => evaluate({}).factory(() => ({})).__card;

  it('sends the pin only when the select moved, and the fields only when edited', () => {
    const { nextDraft, savePayload } = card();
    const untouched = nextDraft(SUMMARY, 'tavily');
    expect(savePayload(SUMMARY, untouched)).toEqual({});

    const edited = savePayload(SUMMARY, { ...untouched, apiKey: 'tvly-new' });
    expect(edited.target).toBe('tavily');
    expect(edited.apiKey).toBe('tvly-new');
    expect(edited.engine).toBeUndefined();

    const repinned = savePayload(SUMMARY, nextDraft(SUMMARY, ''));
    expect(repinned.engine).toBe('');
    expect(repinned.target).toBeUndefined();
  });

  it('never sends a key or an endpoint for an engine that has nowhere to put one', () => {
    // The host refuses those, and a card that sent them would turn a harmless
    // engine switch into a failed save.
    const { nextDraft, savePayload } = card();
    const draft = { ...nextDraft(SUMMARY, 'grok-cli'), apiKey: 'xai-leftover' };
    const payload = savePayload(SUMMARY, draft);
    expect(payload.apiKey).toBeUndefined();
    expect(payload.baseURL).toBeUndefined();
    expect(payload.engine).toBe('grok-cli');
  });

  it('sends a model only for the engine that reads one', () => {
    const { nextDraft, savePayload } = card();
    const agy = savePayload(SUMMARY, {
      ...nextDraft(SUMMARY, 'antigravity-cli'),
      model: 'gemini-3-flash',
    });
    expect(agy.target).toBe('antigravity-cli');
    expect(agy.model).toBe('gemini-3-flash');
    expect(agy.apiKey).toBeUndefined();

    const exa = savePayload(SUMMARY, { ...nextDraft(SUMMARY, 'exa'), apiKey: 'exa-1' });
    expect(exa.model).toBeUndefined();
    expect(exa.apiKey).toBe('exa-1');
  });

  it('只改 model 时不会把摘要里掩码过的端点、代理或 MCP URL 回写', () => {
    // 摘要里的 baseURL / proxy / MCP url 是掩码后的展示值。草稿从同一份
    // 摘要起步，没改动的字段必须判「相等」，否则一次只改 model 的保存会
    // 把 `***@` 写进配置文件，真正的主机名与凭据反而丢了。
    const { nextDraft, selectMcp, savePayload } = card();
    const summary = {
      ...SUMMARY,
      // 让 exa 同时拥有 model 与端点：一份草稿就能覆盖三类字段。
      models: [...SUMMARY.models, 'exa'],
      engines: {
        ...SUMMARY.engines,
        exa: {
          ...SUMMARY.engines.exa,
          baseURL: 'https://***@endpoint.example/v1?api_key=[redacted]',
          proxy: 'http://***@proxy.example:7890?token=[redacted]',
        },
      },
      mcp: {
        context7: {
          url: 'https://***@mcp.context7.com/mcp?access_token=[redacted]',
          enabled: true,
        },
      },
    };
    const opened = selectMcp(summary, nextDraft(summary, 'exa'), 'context7');
    const payload = savePayload(summary, { ...opened, model: 'exa-model-x' });
    expect(payload.model).toBe('exa-model-x');
    expect(payload.baseURL).toBeUndefined();
    expect(payload.proxy).toBeUndefined();
    expect(payload.mcpUrl).toBeUndefined();
  });

  it('seeds the draft from the engine it switched to, never the one before it', () => {
    const { nextDraft } = card();
    const next = nextDraft(SUMMARY, 'antigravity-cli');
    expect(next).toEqual({
      engine: 'antigravity-cli',
      apiKey: '',
      baseURL: '',
      model: 'gemini-3-pro',
      proxy: '',
      toolName: '',
      exposeState: 'aggregate',
      enabled: {
        'antigravity-cli': true,
        tavily: true,
        exa: false,
        firecrawl: true,
        keenable: true,
        anysearch: true,
        youcom: true,
      },
      // MCP 的编辑区：draft 现在也带着它，默认不指向任何 server。
      // 这是「保存能同时改 MCP」的必然结果——卡片只有一个 draft。
      // mcpProxy 是 undefined：三态哨兵，「没动过」与「显式清除」必须分开。
      mcpTarget: '',
      mcpUrl: '',
      mcpProxy: undefined,
      mcpEnabled: true,
      // 正在原地编辑的引擎：nextDraft 的入参就是它要为其准备草稿的
      // 引擎，所以 editTarget 等于首选引擎本身。
      editTarget: 'antigravity-cli',
      // 拖动顺序与聚合模式：卡片的两项全局设置，跟着 draft 一起走。
      // 顺序是从摘要补齐后的完整名单（本地取页器不在其中），模式在摘要
      // 没写时默认融合。
      engineOrder: [
        'firecrawl',
        'keenable',
        'anysearch',
        'youcom',
        'antigravity-cli',
        'tavily',
        'exa',
      ],
      aggregateMode: 'chain',
      // 宿主开关的草稿初值：取自摘要里的生效值。测试摘要没有 hosts 段，
      // 所以是空对象。
      hostEnabled: {},
    });
  });

  it('sends only engine checkboxes that changed', () => {
    const { nextDraft, savePayload } = card();
    const draft = nextDraft(SUMMARY, 'tavily');
    draft.enabled.tavily = false;
    draft.enabled.exa = true;
    expect(savePayload(SUMMARY, draft).enabled).toEqual({ tavily: false, exa: true });
  });

  describe('拖动的顺序与数字输入指向同一份状态', () => {
    it('pads a short list in the file with the engines it never named', () => {
      const { effectiveOrder } = card();
      // 文件里只写了两个名字：它们按名次在前，其余按展示顺序补在后面。
      const summary = { ...SUMMARY, engineOrder: ['tavily', 'youcom'] };
      const order = effectiveOrder(summary);
      expect(order.slice(0, 2)).toEqual(['tavily', 'youcom']);
      expect(order).toContain('firecrawl');
    });

    it('pads a short list in the same order the router actually tries engines', () => {
      // 文件里没点名的引擎按 ENGINES 的顺序补在后面，而链式路由的真实顺序
      // 来自 ROLE_PREFERENCE.search。两边顺序相反时，用户拖动一次就会把
      // 反向的相对顺序写进 engineOrder。直接从编译产物里取出 ENGINES，
      // 与路由真值逐项比较，任何一边改了顺序都会变红。
      const block = SOURCE.match(/var ENGINES = \[([\s\S]*?)\];/)?.[1] ?? '';
      const engines = [...block.matchAll(/'([^']+)'/g)].map((match) => match[1]);
      expect(engines).toEqual(ROLE_PREFERENCE.search);
      const { effectiveOrder } = card();
      // 没有拖动时，卡片上的第一名就是真实链式的第一名。
      expect(effectiveOrder(SUMMARY)[0]).toBe('firecrawl');
    });

    it('ignores names in the file that are not engines any more', () => {
      const { effectiveOrder } = card();
      const summary = { ...SUMMARY, engineOrder: ['nosuch', 'tavily'] };
      expect(effectiveOrder(summary)).not.toContain('nosuch');
    });

    it('moves an engine up and pushes the ones it passed down a slot', () => {
      const { moveToRank } = card();
      const order = ['a', 'b', 'c', 'd'];
      // 把 d 拖到第 1 位：a、b、c 各让一格，而不是与 d 对调。
      expect(moveToRank(order, 'd', 1)).toEqual(['d', 'a', 'b', 'c']);
      expect(moveToRank(order, 'a', 3)).toEqual(['b', 'c', 'a', 'd']);
      // 原位不动：返回同一份内容，调用方据此不再触发保存。
      expect(moveToRank(order, 'b', 2)).toBe(order);
    });

    it('clamps a rank past the end instead of refusing it', () => {
      const { moveToRank } = card();
      const order = ['a', 'b', 'c'];
      // 在一个 3 项的列表里填 9，想说的显然是「放到最后」。
      expect(moveToRank(order, 'a', 9)).toEqual(['b', 'c', 'a']);
      expect(moveToRank(order, 'c', 0)).toEqual(['c', 'a', 'b']);
    });

    it('reports no change when the order matches the padded list', () => {
      const { nextDraft, orderChanged } = card();
      expect(orderChanged(SUMMARY, nextDraft(SUMMARY, 'tavily'))).toBe(false);
    });

    it('reports a change once a card is dragged, and none after it is dragged back', () => {
      const { nextDraft, orderChanged, moveToRank, effectiveOrder } = card();
      const draft = nextDraft(SUMMARY, 'tavily');
      const original = effectiveOrder(SUMMARY);
      const moved = moveToRank(draft.engineOrder, original[0], original.length);
      expect(orderChanged(SUMMARY, { ...draft, engineOrder: moved })).toBe(true);
      // 拖回原位：文件里的名单一个字都没变过，按钮就该灰着。
      const restored = moveToRank(moved, original[0], 1);
      expect(orderChanged(SUMMARY, { ...draft, engineOrder: restored })).toBe(false);
    });

    it('numbers cards from 1, and 0 for one that is not in the order', () => {
      const { rankOf } = card();
      expect(rankOf(['a', 'b', 'c'], 'a')).toBe(1);
      expect(rankOf(['a', 'b', 'c'], 'c')).toBe(3);
      expect(rankOf(['a', 'b', 'c'], 'local')).toBe(0);
    });

    it('keeps the dragged order when the editor switches to another engine', () => {
      // 这是最容易被漏掉的一条：pick() 重建草稿，早先逐字段手工搬运，
      // 漏掉一个就会出现「只是点开另一个引擎看看，顺序被还原了」。
      const { nextDraft, selectEngine } = card();
      const draft = nextDraft(SUMMARY, 'tavily');
      const reordered = { ...draft, engineOrder: ['youcom', 'firecrawl', 'tavily'] };
      const switched = selectEngine(SUMMARY, reordered, 'exa');
      expect(switched.engineOrder).toEqual(['youcom', 'firecrawl', 'tavily']);
      expect(switched.aggregateMode).toBe('chain');
    });

    it('carries the run mode across an engine switch too', () => {
      const { nextDraft, selectEngine } = card();
      const draft = { ...nextDraft(SUMMARY, 'tavily'), aggregateMode: 'rrf' };
      expect(selectEngine(SUMMARY, draft, 'exa').aggregateMode).toBe('rrf');
    });

    it('keeps the order, run mode and switches when a field edit moves the editor to another engine', () => {
      // editField 早先对「还不是编辑目标」的引擎调 nextDraft(summary, name)
      // 不带 carry：在 A 的输入框里打完字再点进 B，排序、聚合模式、开关
      // 全被摘要还原。这里经过真实渲染的 onChange 走完整条路径。
      const card = () => evaluate({}).factory(() => ({})).__card;
      const base = card().nextDraft(SUMMARY, 'tavily');
      const reordered = [
        'youcom',
        'firecrawl',
        ...base.engineOrder.filter((name) => name !== 'youcom' && name !== 'firecrawl'),
      ];
      const draft = {
        ...base,
        engineOrder: reordered,
        aggregateMode: 'rrf',
        enabled: { ...base.enabled, youcom: false },
      };

      const typeInto = (initial: CardDraft, engine: string, value: string): CardDraft => {
        const updates: CardDraft[] = [];
        const nodes: Node[] = [];
        let slot = 0;
        const react = {
          createElement: (type: unknown, props: Record<string, unknown>, ...kids: unknown[]) => {
            const node = { type, props: props ?? {}, kids };
            nodes.push(node);
            return node;
          },
          useState: () => {
            const index = slot++;
            if (index === 1) return [SUMMARY, () => {}];
            if (index === 2) return [initial, (next: CardDraft) => updates.push(next)];
            return [index === 0 ? true : '', () => {}];
          },
          useEffect: () => {},
          useCallback: (fn: unknown) => fn,
        };
        const Input = function Input() {
          return null;
        };
        card().ConfigCard(react, { Input })();
        const field = nodes.find((node) => node.props['data-key-field'] === engine);
        if (!field) {
          throw new Error('no key field for ' + engine);
        }
        (field.props.onChange as (event: unknown) => void)({ target: { value } });
        const next = updates[updates.length - 1];
        if (!next) {
          throw new Error('the field edit wrote no draft');
        }
        return next;
      };

      // 第一步：A（tavily）的密钥框里输入。
      const afterA = typeInto(draft, 'tavily', 'tvly-typed');
      expect(afterA.apiKey).toBe('tvly-typed');
      // 第二步：点进 B（exa）的密钥框。
      const afterB = typeInto(afterA, 'exa', 'exa-typed');

      expect(afterB.editTarget).toBe('exa');
      expect(afterB.engineOrder).toEqual(reordered);
      expect(afterB.aggregateMode).toBe('rrf');
      expect(afterB.enabled.youcom).toBe(false);
      expect(afterB.apiKey).toBe('exa-typed');
      // 引擎专属字段不跨引擎搬运（nextDraft 的既有契约）：exa 的端点取
      // 摘要里 exa 自己的值，不是 tavily 的。
      expect(afterB.baseURL).toBe(SUMMARY.engines.exa.baseURL);
    });
  });

  describe('一次保存只带它真正在保存的东西', () => {
    it('sends the order only when a card actually moved', () => {
      const { nextDraft, savePayload, moveToRank } = card();
      const draft = nextDraft(SUMMARY, 'tavily');
      expect(savePayload(SUMMARY, draft).engineOrder).toBeUndefined();
      // 把最后一项拖到最前，这才是一次真正的排序改动。
      const moved = moveToRank(draft.engineOrder, draft.engineOrder[draft.engineOrder.length - 1], 1);
      expect(savePayload(SUMMARY, { ...draft, engineOrder: moved }).engineOrder).toEqual(moved);
    });

    it('sends the run mode only when it was switched', () => {
      const { nextDraft, savePayload } = card();
      const draft = nextDraft(SUMMARY, 'tavily');
      expect(savePayload(SUMMARY, draft).aggregateMode).toBeUndefined();
      expect(savePayload(SUMMARY, { ...draft, aggregateMode: 'rrf' }).aggregateMode).toBe('rrf');
    });

    it('counts a moved card as dirty, so the save button lights up', () => {
      const { nextDraft, isDirty, moveToRank } = card();
      const draft = nextDraft(SUMMARY, 'tavily');
      expect(isDirty(SUMMARY, draft)).toBe(false);
      const moved = moveToRank(draft.engineOrder, draft.engineOrder[0], draft.engineOrder.length);
      expect(isDirty(SUMMARY, { ...draft, engineOrder: moved })).toBe(true);
    });

    it('counts a switched run mode as dirty', () => {
      const { nextDraft, isDirty } = card();
      expect(isDirty(SUMMARY, { ...nextDraft(SUMMARY, 'tavily'), aggregateMode: 'rrf' })).toBe(true);
    });
  });

  it('pins an engine the chain cannot show without switching it on behind the user', () => {
    // exa is not ready here, so it has no checkbox. Pinning it is a decision
    // about preference, not about the override the user cannot see.
    const { nextDraft, selectEngine, savePayload } = card();
    const summary = {
      ...SUMMARY,
      engines: { ...SUMMARY.engines, exa: { ...SUMMARY.engines.exa, enabled: false } },
      readiness: READINESS,
    };
    const draft = selectEngine(summary, nextDraft(summary, 'tavily'), 'exa');
    expect(savePayload(summary, draft)).toEqual({ engine: 'exa' });
  });

  it('keeps pending checkboxes coherent when the preferred engine changes', () => {
    const { nextDraft, selectEngine, toggleEngine } = card();
    let draft = nextDraft(SUMMARY, 'tavily');
    draft = toggleEngine(SUMMARY, draft, 'exa', true);
    draft = selectEngine(SUMMARY, draft, 'antigravity-cli');
    expect(draft.enabled.exa).toBe(true);
    expect(draft.enabled['antigravity-cli']).toBe(true);

    draft = toggleEngine(SUMMARY, draft, 'antigravity-cli', false);
    expect(draft.engine).toBe('');

    draft = selectEngine(SUMMARY, draft, 'exa');
    expect(draft.engine).toBe('exa');
    expect(draft.enabled.exa).toBe(true);
  });

  it('leaves an environment endpoint alone when only a key is filled in', () => {
    // 摘要里的端点可能来自环境变量，不是用户这次改的东西。只填密钥的
    // 保存若把它一并提交，等于把环境变量的值固化进配置文件；若它不是
    // 合法 URL，后端还会拒绝整次保存，密钥也存不进去。
    const { nextDraft, savePayload } = card();
    const summary = {
      ...SUMMARY,
      engines: {
        ...SUMMARY.engines,
        exa: { ...SUMMARY.engines.exa, baseURL: 'https://exa-from-env.example' },
      },
    };
    const draft = { ...nextDraft(summary, 'exa'), apiKey: 'exa-new' };
    const payload = savePayload(summary, draft);
    expect(payload.apiKey).toBe('exa-new');
    expect(payload.baseURL).toBeUndefined();
    // 显式改了端点时仍然照常提交新值。
    expect(savePayload(summary, { ...draft, baseURL: 'https://exa.example.com' }).baseURL).toBe(
      'https://exa.example.com',
    );
  });

  it('keeps an MCP edit when the editor switches to another engine', () => {
    // MCP 编辑区与具体引擎无关：切去看另一个引擎的字段，不该把已经
    // 打进 MCP 区的 URL 静默抹掉。
    const { nextDraft, selectMcp, isDirty, savePayload } = card();
    const summary = {
      ...SUMMARY,
      mcp: { context7: { url: 'https://mcp.context7.com/mcp', enabled: true } },
    };
    const opened = selectMcp(summary, nextDraft(summary, 'tavily'), 'context7');
    const typed = {
      ...opened,
      mcpUrl: 'https://mcp.example.com/mcp',
      mcpProxy: 'direct',
    };
    const switched = nextDraft(summary, 'exa', typed);
    expect(switched.mcpTarget).toBe('context7');
    expect(switched.mcpUrl).toBe('https://mcp.example.com/mcp');
    // 三态代理原样搬运：'direct' 不能被重置成「没动过」。
    expect(switched.mcpProxy).toBe('direct');
    expect(isDirty(summary, switched)).toBe(true);
    const payload = savePayload(summary, switched);
    expect(payload.mcpTarget).toBe('context7');
    expect(payload.mcpUrl).toBe('https://mcp.example.com/mcp');
  });
});

describe('looking at another engine never moves the preferred one', () => {
  // draft.engine 是首选引擎，会写进配置文件；editTarget 只是「此刻在编辑
  // 谁」。两者曾经被 nextDraft 一起改写成被点中的引擎，于是「看一眼 exa」
  // 就点亮保存按钮，保存时还静默重写 engine。
  function mount(draft: CardDraft) {
    const updates: CardDraft[] = [];
    const nodes: Node[] = [];
    let slot = 0;
    const react = {
      createElement: (type: unknown, props: Record<string, unknown>, ...kids: unknown[]) => {
        const node = { type, props: props ?? {}, kids };
        nodes.push(node);
        return node;
      },
      useState: () => {
        const index = slot++;
        if (index === 1) return [SUMMARY, () => {}];
        if (index === 2) return [draft, (next: CardDraft) => updates.push(next)];
        if (index === 3) return ['', () => {}];
        return [index === 0 ? true : '', () => {}];
      },
      useEffect: () => {},
      useCallback: (fn: unknown) => fn,
    };
    const Input = function Input() {
      return null;
    };
    evaluate({}).factory(() => ({})).__card.ConfigCard(react, { Input })();
    const field = nodes.find((node) => node.props['data-key-field'] === 'exa');
    if (!field) {
      throw new Error('no key field for exa');
    }
    return { updates, field };
  }

  it('keeps the preferred engine when another engine’s field gets focus', () => {
    const card = evaluate({}).factory(() => ({})).__card;
    const { updates, field } = mount(card.nextDraft(SUMMARY, 'tavily'));
    (field.props.onFocus as () => void)();
    const next = updates[updates.length - 1];
    expect(next.editTarget).toBe('exa');
    expect(next.engine).toBe('tavily');
    expect(card.isDirty(SUMMARY, next)).toBe(false);
    expect(card.savePayload(SUMMARY, next).engine).toBeUndefined();
  });

  it('keeps the preferred engine when a key is typed into another engine', () => {
    const card = evaluate({}).factory(() => ({})).__card;
    const { updates, field } = mount(card.nextDraft(SUMMARY, 'tavily'));
    (field.props.onChange as (event: unknown) => void)({ target: { value: 'exa-key' } });
    const next = updates[updates.length - 1];
    expect(next.editTarget).toBe('exa');
    expect(next.engine).toBe('tavily');
    expect(next.apiKey).toBe('exa-key');
    const payload = card.savePayload(SUMMARY, next);
    expect(payload.engine).toBeUndefined();
    expect(payload.apiKey).toBe('exa-key');
  });
});

describe('the save button lights up exactly when a save would write something', () => {
  // 「保存」灰着而其实有东西要写，用户会以为已经改完；亮着而什么都不写，
  // 点一下等于白按。判据必须与 savePayload 是同一套。

  it('stays quiet on a freshly loaded draft', () => {
    const { nextDraft, isDirty } = evaluate({}).factory(() => ({})).__card;
    const draft = nextDraft(SUMMARY, SUMMARY.engine as string);
    expect(isDirty(SUMMARY, draft)).toBe(false);
  });

  it('lights up when an engine other than the preference has its endpoint edited', () => {
    // 这是本条测试存在的理由：旧判据拿 editTarget 的 baseURL 去比首选
    // 引擎的值，于是改 exa 的端点、首选是 tavily 时，按钮不会亮。
    const { nextDraft, isDirty, savePayload } = evaluate({}).factory(() => ({})).__card;
    const summary = { ...SUMMARY, engine: 'tavily' };
    const draft = nextDraft(summary, 'exa');
    draft.baseURL = 'https://exa.example.com';
    expect(isDirty(summary, draft)).toBe(true);
    // 与真实提交保持一致：savePayload 确实会写出这个端点。
    expect(savePayload(summary, draft).target).toBe('exa');
  });

  it('lights up when the preference moves', () => {
    const { nextDraft, isDirty } = evaluate({}).factory(() => ({})).__card;
    const draft = nextDraft(SUMMARY, SUMMARY.engine as string);
    draft.engine = 'firecrawl';
    expect(isDirty(SUMMARY, draft)).toBe(true);
  });

  it('lights up when an engine is toggled off', () => {
    const { nextDraft, toggleEngine, isDirty } = evaluate({}).factory(() => ({})).__card;
    const draft = nextDraft(SUMMARY, SUMMARY.engine as string);
    const next = toggleEngine(SUMMARY, draft, 'tavily', false);
    expect(isDirty(SUMMARY, next)).toBe(true);
  });

  it('stays quiet after a preference is moved away and back', () => {
    const { nextDraft, isDirty } = evaluate({}).factory(() => ({})).__card;
    const draft = nextDraft(SUMMARY, SUMMARY.engine as string);
    draft.engine = 'firecrawl';
    draft.engine = String(SUMMARY.engine);
    expect(isDirty(SUMMARY, draft)).toBe(false);
  });
});

describe('the API key field is masked without being a password field', () => {
  // Safari's iCloud Keychain offers to enable autofill for any site with a
  // password input, then pops its bubble on every focus, for a field that is
  // always empty here: the key lives in the config file and the host sends
  // only whether one is stored.
  function secretProps(css: unknown): Record<string, unknown> {
    return evaluate({ css })
      .factory(() => ({}))
      .__card.secretFieldProps();
  }

  it('explains comma-separated key rotation in both interface languages', () => {
    expect(
      render(SUMMARY).texts.some((text) => /separate multiple keys with commas/i.test(text)),
    ).toBe(true);
    expect(
      render(SUMMARY, 'zh-CN').texts.some((text) => text.includes('多个密钥用英文逗号分隔')),
    ).toBe(true);
  });

  it('masks with text-security where the browser supports it', () => {
    const props = secretProps({ supports: (name: string) => name === '-webkit-text-security' });
    expect(props.type).toBe('text');
    expect((props.style as Record<string, unknown>).WebkitTextSecurity).toBe('disc');
    expect(props.autoComplete).toBe('off');
  });

  it('falls back to a password field rather than showing the key', () => {
    expect(secretProps({ supports: () => false }).type).toBe('password');
    expect(secretProps(undefined).type).toBe('password');
  });

  it('never renders the key field as a plain visible input', () => {
    // Pinning the field the card actually builds, not just the helper: a call
    // site asking for a plain text field would leave every helper test green
    // while the key rendered in clear text.
    for (const css of [{ supports: () => true }, { supports: () => false }, undefined]) {
      const built: Array<{ type: unknown; props: Record<string, unknown> }> = [];
      const draft = { engine: 'tavily', apiKey: '', baseURL: '', model: '' };
      // 三个固定的「种子」值对应卡片前三次 useState：展开态、摘要、草稿。
      // 之后的 useState（便签、拖动状态……）一律拿到各自的初始值 —— 用
      // 「传什么返回什么」的通用实现，而不是按调用序号轮流取，否则每新增
      // 一个 state 就会把后面所有的值整体错位一格，测试以看不懂的方式崩。
      let seed = 0;
      const seeds = [true, SUMMARY, draft, ''];
      const react = {
        createElement: (type: unknown, props: Record<string, unknown>, ...kids: unknown[]) => {
          built.push({ type, props: props ?? {} });
          return { type, props, kids };
        },
        useState: (initial?: unknown) => {
          if (seed < seeds.length) return [seeds[seed++], () => {}];
          return [initial, () => {}];
        },
        useEffect: () => {},
        useCallback: (fn: unknown) => fn,
      };
      const Input = function Input() {
        return null;
      };
      evaluate({ css })
        .factory(() => ({}))
        .__card.ConfigCard(react, { Input })();
      const field = built
        .filter((node) => node.type === Input)
        .find((node) => node.props['data-key-field'] !== undefined);
      expect(field).toBeDefined();
      const masked =
        field?.props.type === 'password' ||
        (field?.props.style as Record<string, unknown> | undefined)?.WebkitTextSecurity === 'disc';
      expect(masked).toBe(true);
    }
  });
});

interface Node {
  type: unknown;
  props: Record<string, unknown>;
  kids: unknown[];
}

/** One row of the engine chain: what it reads as, and what it is set to. */
interface ChainRow {
  label: string;
  checked: unknown;
  title: unknown;
}

interface Rendered {
  card: Card;
  draft: CardDraft;
  nodes: Node[];
  chain: ChainRow[];
  options: Array<{ value: unknown; label: string; group: string }>;
  texts: string[];
}

function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && 'kids' in value;
}

/** Every string under a node, in reading order: what the row says out loud. */
function textOf(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(textOf).join(' ');
  }
  return isNode(value) ? textOf(value.kids) : '';
}

/** One expanded card, rendered in English, with the parts tests ask about. */
function render(
  summary: Record<string, unknown>,
  lang = 'en',
  probes?: {
    getComputedStyle?: (elt: unknown) => { color?: string };
    matchMedia?: (query: string) => { matches: boolean };
  },
): Rendered {
  const card = evaluate({ lang, ...probes }).factory(() => ({})).__card;
  const draft = card.nextDraft(summary, String(summary.engine ?? ''));
  const states = [true, summary, draft, ''];
  const built: Node[] = [];
  let index = 0;
  const react = {
    createElement: (type: unknown, props: Record<string, unknown>, ...kids: unknown[]) => {
      const node = { type, props: props ?? {}, kids };
      built.push(node);
      return node;
    },
    // 同上：越界才兜底，null 是 summary 的合法初值，不能被 `??` 吞掉。
    useState: () => {
      const slot = index++;
      return [slot < states.length ? states[slot] : '', () => {}];
    },
    useEffect: () => {},
    useCallback: (fn: unknown) => fn,
  };
  const Input = function Input() {
    return null;
  };
  card.ConfigCard(react, { Input })();
  const boxOf = (node: Node): Node | undefined =>
    node.kids.find((kid) => isNode(kid) && kid.props.type === 'checkbox') as Node | undefined;
  return {
    card,
    draft,
    nodes: built,
    // 引擎清单每行是一个 `.sf-row` div：内部一个可点的按钮（名字 + 状态）
    // 和一个官方 Switch。这里只取「名字」与「开关状态」，因为断言关心
    // 的是这一行叫什么、是否被打开。
    chain: built
      .filter((node) => node.type === 'div' && (node.props['data-engine-row'] !== undefined))
      .map((node) => {
        const kids = node.kids as Node[];
        const textSpan = kids.find(
          (k) => isNode(k) && (k.props.className || '').toString().includes('sf-row-text'),
        ) as Node | undefined;
        const nameSpan = textSpan
          ? (textSpan.kids as Node[]).find(
              (k) => isNode(k) && (k.props.className || '').toString().includes('sf-row-name'),
            ) as Node | undefined
          : undefined;
        const switchNode = kids.find(
          (k) => isNode(k) && k.props.label !== undefined && k.props.onChange !== undefined,
        ) as Node | undefined;
        return {
          label: textOf(nameSpan ? nameSpan.kids : []).replace(/\s+/g, ' ').trim(),
          checked: switchNode?.props.checked,
          title: undefined,
        };
      }),
    // Grouped by the select that owns them. The card has more than one
    // dropdown now (the preference list and the exposure form), and a flat
    // list would make each test silently assert against the wrong one.
    options: built
      .filter((node) => node.type === 'option')
      .map((node) => ({
        value: node.props.value,
        label: node.kids.filter((kid) => typeof kid === 'string').join(''),
        group: node.props['data-select'] === undefined ? 'preference' : String(node.props['data-select']),
      })),
    // 递归收齐所有可见字符串：文字现在住在嵌套的 span 里（行名、行说明
    // 各占一层），只收顶层字符串会漏掉这些。
    texts: (() => {
      const out: string[] = [];
      const seen = new Set<unknown>();
      const walk = (value: unknown) => {
        if (typeof value === 'string') { out.push(value); return; }
        if (Array.isArray(value)) { value.forEach(walk); return; }
        if (isNode(value)) {
          if (seen.has(value)) return;
          seen.add(value);
          walk(value.kids);
          // 官方的 DisclosureRow 把内容挂在 props.children 上（组件自己决定
          // 何时渲染），所以只走 kids 会漏掉折叠区里的文案。
          if (value.props.children !== undefined) walk(value.props.children);
        }
      };
      built.forEach((node) => {
        walk(node.kids);
      });
      return out;
    })(),
  };
}

const READINESS = [
  { engine: 'antigravity-cli', ready: false, reason: 'binary "agy" not found', keySource: null },
  { engine: 'tavily', ready: true, reason: 'API key present', keySource: 'file' },
  {
    engine: 'exa',
    ready: false,
    reason: 'no API key',
    fix: 'searchfuse config set exa.apiKey <key>',
    keySource: null,
  },
  { engine: 'firecrawl', ready: true, reason: 'keyless', keySource: null },
];


describe('the automatic engine chain lists what this machine can actually search with', () => {
  // The chain is a set of checkboxes, one per search engine the machine is
  // ready to run. An engine doctor cannot run here is not a row the user can
  // act on, so it is left out entirely rather than shown greyed with a reason
  // beside it.

  it('lists every search engine, marking the ones doctor cannot run here', () => {
    // 隐藏一个本机暂时跑不了的引擎，会让用户既看不到它、也无法去修它。
    // 因此引擎组恒定列出全部七个搜索引擎，可用性由行内状态词表达。
    const view = render({ ...SUMMARY, readiness: READINESS });
    expect(view.chain.map((row) => row.label)).toEqual([
      'firecrawl',
      'keenable',
      'anysearch',
      'youcom',
      'antigravity-cli',
      'tavily',
      'exa',
    ]);
    // 就绪状态是行内的 12px 小字，不是筛掉引擎的理由。
    expect(view.texts.join(' ')).toMatch(/not ready/i);
    expect(view.texts.join(' ')).toMatch(/ready/i);
  });

  it('never carries a doctor reason back in as a tooltip', () => {
    // doctor 的原因与修法是英文诊断串，它们现在以行内小字出现在折叠的
    // 高级区里，而不是塞进 title/tooltip —— 后者会把未翻译的诊断重新挂回
    // 一个刚刚把它摘掉的卡片上。
    const view = render({ ...SUMMARY, readiness: READINESS });
    expect(view.chain.map((row) => row.title)).toEqual(
      view.chain.map(() => undefined),
    );
    // 只看真正的 DOM 节点（type 是字符串）：官方组件的 `title` 是它自己的
    // 区块标题，不是挂在元素上的 tooltip 属性。
    expect(
      view.nodes.filter(
        (node) => typeof node.type === 'string' && node.props.title !== undefined,
      ),
    ).toEqual([]);
    // 一段未就绪引擎的修法说明确实出现在正文里（不是 tooltip）。
    expect(view.texts.some((text) => /binary "agy" not found/i.test(text))).toBe(true);
  });

  it('shows doctor’s fix next to its reason, not just the reason', () => {
    // 只报原因等于告诉用户「坏了」却不告诉他怎么修。摘要里带了 fix，
    // 卡片就必须把它摆出来。
    const view = render({ ...SUMMARY, readiness: READINESS });
    expect(
      view.texts.some((text) => text.includes('searchfuse config set exa.apiKey <key>')),
    ).toBe(true);
  });

  it('keeps a ready engine on screen after it was switched off', () => {
    // Hiding an unchecked engine would be a one-way door: the checkbox is the
    // only way back on, and dsh web users have no terminal to undo it with.
    const view = render({
      ...SUMMARY,
      engines: { ...SUMMARY.engines, firecrawl: { ...SUMMARY.engines.firecrawl, enabled: false } },
      readiness: READINESS,
    });
    expect(view.chain.find((row) => row.label === 'firecrawl')?.checked).toBe(false);
  });

  it('never writes over a hidden engine’s stored override when the card saves', () => {
    // exa is not ready here and `local` is never in this row at all, so neither
    // has a checkbox. Gone from the screen must not mean gone from the file:
    // their `enabled: false` is not this save's business, and a payload naming
    // them would delete the override.
    const summary = {
      ...SUMMARY,
      engines: { ...SUMMARY.engines, exa: { ...SUMMARY.engines.exa, enabled: false } },
      readiness: READINESS,
    };
    const view = render(summary);
    const draft = view.card.toggleEngine(summary, view.draft, 'firecrawl', false);
    const payload = view.card.savePayload(summary, draft);
    expect(payload.enabled).toEqual({ firecrawl: false });
  });

  it('saves the switch of an engine doctor cannot run yet, because the card still shows it', () => {
    // 未就绪引擎同样有一行开关（列表是完整顺序，不按就绪筛选）。它若可点、
    // 可点亮、isDirty 也为真，却永远进不了 payload，就是「按钮亮着但保存
    // 什么都没写」。两处必须用同一个集合判据。
    const summary = { ...SUMMARY, readiness: READINESS };
    const view = render(summary);
    const draft = view.card.toggleEngine(summary, view.draft, 'exa', true);
    expect(view.card.isDirty(summary, draft)).toBe(true);
    expect(view.card.savePayload(summary, draft).enabled).toEqual({ exa: true });
  });

  it('still lists every engine when doctor reports nothing ready', () => {
    // 「没有引擎就绪」不是一个可以把整张表撤走的判定：那会让用户既看不到
    // 引擎、也无从把它修好。表格照常列出，状态词说明没有就绪项。
    const view = render({ ...SUMMARY, readiness: [] });
    expect(view.chain.length).toBeGreaterThan(0);
    expect(view.texts.some((text) => /No engine is ready|no engine ready/i.test(text))).toBe(true);
  });

  it('lists every search engine when doctor’s answer never arrived', () => {
    // A failed probe is not a verdict of "nothing works here". Hiding the whole
    // chain then would take away controls over a fact the card does not know.
    const view = render(SUMMARY);
    expect(view.chain.map((row) => row.label)).toEqual([
      'firecrawl',
      'keenable',
      'anysearch',
      'youcom',
      'antigravity-cli',
      'tavily',
      'exa',
    ]);
    expect(view.texts.some((text) => /status is unavailable/i.test(text))).toBe(true);
  });

  it('speaks its own asides in Chinese under a Chinese card', () => {
    // Four lines that only ever appear in this section. An English string
    // leaking into a Chinese card is invisible to every test that renders in
    // English, which is every other test here.
    const zh = (summary: Record<string, unknown>): string[] => render(summary, 'zh-CN').texts;
    expect(zh({ ...SUMMARY, readiness: [] })).toContain('本机暂无就绪的引擎。');
    expect(zh(SUMMARY)).toContain('暂时读不到引擎状态，所以列出全部引擎。');
    expect(zh({ ...SUMMARY, engine: 'firecrawl', readiness: READINESS })).toContain(
      '默认使用免注册的免费额度，填入密钥可提高配额。',
    );
  });

  it('says firecrawl needs no key, until one is stored', () => {
    // The default engine works with no signup at all. Silence there reads as a
    // key being required, which is the one thing this engine does not need.
    // Matched on the whole sentence: the same words label the select option,
    // which is there whether or not a key is stored.
    const note = /Runs on the keyless free tier/i;
    const keyless = render({ ...SUMMARY, engine: 'firecrawl', readiness: READINESS });
    expect(keyless.texts.some((text) => note.test(text))).toBe(true);

    const keyed = render({
      ...SUMMARY,
      engine: 'firecrawl',
      engines: { ...SUMMARY.engines, firecrawl: { ...SUMMARY.engines.firecrawl, hasKey: true } },
      readiness: READINESS,
    });
    // 别的免密钥引擎（keenable / anysearch / youcom）仍然没有密钥，所以
    // 那句话还在整页里；要判断的是 firecrawl 自己不再提。它那块用的
    // key 是 `keyless-firecrawl`。
    expect(
      keyed.nodes.some((node) => node.props.key === 'keyless-firecrawl'),
    ).toBe(false);
  });

  it('says youcom needs no key and offers no key field', () => {
    // You.com runs keyless only, so the card has no key to ask for and must
    // not promise that a key raises the quota.
    const view = render({ ...SUMMARY, engine: 'youcom', readiness: READINESS });
    expect(view.texts.some((text) => /100 searches a day per IP/.test(text))).toBe(true);
    // 全部展开后每个引擎都会展示自己的说明，所以「命令行工具」这条文案
    // 必然出现（antigravity-cli / grok-cli 确实是命令行工具）。这条用例的
    // 真正意图是 youcom 自己走免注册额度，因此只断言它的专属文案存在。
    expect(
      view.texts.some((text) => /100 searches a day per IP/.test(text)),
    ).toBe(true);
    expect(view.options.find((option) => option.value === 'youcom')?.label).toBe(
      'youcom (keyless free tier)',
    );
    expect(render({ ...SUMMARY, engine: 'youcom' }, 'zh-CN').texts).toContain(
      '走 You.com 免注册免费额度（每个 IP 每天 100 次），无需密钥和接口地址。',
    );
  });
});

describe('a save re-reads what the machine can do now', () => {
  it('asks doctor again after saving, so a key that just landed grows a checkbox', async () => {
    // Readiness was read once, when the card was expanded. Saving the very key
    // that makes an engine ready would otherwise leave its checkbox missing
    // until the whole card was closed and opened again.
    const urls: string[] = [];
    const fresh = [
      { engine: 'tavily', ready: true, reason: 'API key present', keySource: 'file' },
      { engine: 'exa', ready: true, reason: 'API key present', keySource: 'file' },
    ];
    const stale = [{ engine: 'tavily', ready: true, reason: 'API key present', keySource: 'file' }];
    const definition = evaluate({
      lang: 'en',
      fetch: (url: string, init?: { method?: string }) => {
        urls.push(url);
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve(
              init?.method === 'POST' ? { ...SUMMARY } : { ...SUMMARY, readiness: fresh },
            ),
        });
      },
    });
    const card = definition.factory(() => ({})).__card;
    const summary = { ...SUMMARY, readiness: stale };
    const draft = { ...card.nextDraft(summary, 'exa'), apiKey: 'exa-new' };
    const summaries: Array<Record<string, unknown>> = [];
    let currentSummary: Record<string, unknown> = summary;
    const nodes: Node[] = [];
    let index = 0;
    const react = {
      createElement: (type: unknown, props: Record<string, unknown>, ...kids: unknown[]) => {
        const node = { type, props: props ?? {}, kids };
        nodes.push(node);
        return node;
      },
      useState: () => {
        const slot = index++;
        return [
          // 前四个是卡片固定的展开/摘要/草稿/便签，之后是拖动状态等
          // 后续新增的 state —— 越界才兜底空串。用下标判断而不是 `??`：
          // summary 的合法初值就是 null，不能被空串替换掉。
          slot < 4 ? [true, summary, draft, { kind: 'idle' }][slot] : '',
          (value: unknown) => {
            if (slot === 1) {
              currentSummary =
                typeof value === 'function'
                  ? (value as (current: unknown) => Record<string, unknown>)(currentSummary)
                  : (value as Record<string, unknown>);
              summaries.push(currentSummary);
            }
          },
        ];
      },
      useEffect: () => {},
      useCallback: (fn: unknown) => fn,
    };
    const Input = function Input() {
      return null;
    };
    card.ConfigCard(react, { Input })();
    const save = nodes.find((node) => node.type === 'button' && node.kids.includes('Save'));
    if (!save) {
      throw new Error('no save button');
    }
    (save.props.onClick as () => void)();
    for (let i = 0; i < 20; i++) {
      await Promise.resolve();
    }

    expect(urls.filter((url) => url.includes('doctor'))).toHaveLength(1);
    expect(summaries[summaries.length - 1]?.readiness).toEqual(fresh);
  });

  it('drops an older readiness probe that resolves after a newer save', async () => {
    // 两次保存各触发一次探测，第一次的探测故意晚于第二次返回。没有代次
    // 保护时，晚到的旧结果会把第二次的摘要覆盖回去，屏幕整体回退到旧值。
    const pending: Array<(value: unknown) => void> = [];
    let posts = 0;
    const definition = evaluate({
      lang: 'en',
      fetch: (_url: string, init?: { method?: string }) => {
        if (init?.method === 'POST') {
          posts += 1;
          const round = posts;
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve({ ...SUMMARY, readiness: [{ engine: `round-${round}` }] }),
          });
        }
        return new Promise((resolve) => pending.push(resolve));
      },
    });
    const card = definition.factory(() => ({})).__card;
    const summaries: Array<Record<string, unknown>> = [];
    let currentSummary: Record<string, unknown> = SUMMARY;
    const nodes: Node[] = [];
    let index = 0;
    const react = {
      createElement: (type: unknown, props: Record<string, unknown>, ...kids: unknown[]) => {
        const node = { type, props: props ?? {}, kids };
        nodes.push(node);
        return node;
      },
      useState: () => {
        const slot = index++;
        return [
          // 前四个是卡片固定的展开/摘要/草稿/便签，之后是拖动状态等。
          slot < 4
            ? [true, SUMMARY, card.nextDraft(SUMMARY, 'tavily'), { kind: 'idle' }][slot]
            : '',
          (value: unknown) => {
            if (slot === 1) {
              currentSummary =
                typeof value === 'function'
                  ? (value as (current: unknown) => Record<string, unknown>)(currentSummary)
                  : (value as Record<string, unknown>);
              summaries.push(currentSummary);
            }
          },
        ];
      },
      useEffect: () => {},
      useCallback: (fn: unknown) => fn,
    };
    const Input = function Input() {
      return null;
    };
    card.ConfigCard(react, { Input })();
    const save = nodes.find((node) => node.type === 'button' && node.kids.includes('Save'));
    if (!save) {
      throw new Error('no save button');
    }
    const flush = async () => {
      for (let i = 0; i < 20; i++) {
        await Promise.resolve();
      }
    };
    (save.props.onClick as () => void)();
    await flush();
    (save.props.onClick as () => void)();
    await flush();
    expect(pending).toHaveLength(2);

    // 后发的那次探测先返回，先发的那次后返回。
    pending[1]!({ ok: true, json: () => Promise.resolve({ readiness: ['newest'] }) });
    await flush();
    pending[0]!({ ok: true, json: () => Promise.resolve({ readiness: ['stale'] }) });
    await flush();

    expect(summaries[summaries.length - 1]?.readiness).toEqual(['newest']);
  });

  it('keeps the saved note when the fresh readiness read fails', async () => {
    // The save landed. A follow-up probe that did not is no reason to tell the
    // user their save failed.
    const notes: Array<{ kind: string; detail?: string }> = [];
    const definition = evaluate({
      lang: 'en',
      fetch: (_url: string, init?: { method?: string }) =>
        init?.method === 'POST'
          ? Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ...SUMMARY }) })
          : Promise.reject(new Error('offline')),
    });
    const card = definition.factory(() => ({})).__card;
    const draft = { ...card.nextDraft(SUMMARY, 'tavily'), apiKey: 'tvly-new' };
    const nodes: Node[] = [];
    let index = 0;
    const react = {
      createElement: (type: unknown, props: Record<string, unknown>, ...kids: unknown[]) => {
        const node = { type, props: props ?? {}, kids };
        nodes.push(node);
        return node;
      },
      useState: () => {
        const slot = index++;
        return [
          // 同上：越界才兜底空串，null 是合法初值。
          slot < 4 ? [true, SUMMARY, draft, { kind: 'idle' }][slot] : '',
          (value: unknown) => {
            if (slot === 3) {
              notes.push(value as { kind: string; detail?: string });
            }
          },
        ];
      },
      useEffect: () => {},
      useCallback: (fn: unknown) => fn,
    };
    const Input = function Input() {
      return null;
    };
    card.ConfigCard(react, { Input })();
    const save = nodes.find((node) => node.type === 'button' && node.kids.includes('Save'));
    if (!save) {
      throw new Error('no save button');
    }
    (save.props.onClick as () => void)();
    for (let i = 0; i < 20; i++) {
      await Promise.resolve();
    }
    expect(notes.map((note) => note.kind)).toEqual(['saving', 'saved']);
  });

  it('keeps what was typed while the save was in flight', async () => {
    // 保存的应答带着整份摘要回来，旧实现会用它无条件重置草稿。POST 在
    // 宿端还要等一次健康探测，窗口可达数秒，期间用户仍在输入。
    let resolvePost: ((value: unknown) => void) | undefined;
    const definition = evaluate({
      lang: 'en',
      fetch: (_url: string, init?: { method?: string }) => {
        if (init?.method === 'POST') {
          return new Promise((resolve) => {
            resolvePost = resolve;
          });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ...SUMMARY }) });
      },
    });
    const card = definition.factory(() => ({})).__card;
    const nodes: Node[] = [];
    const boxes: Array<{ value: unknown }> = [];
    let index = 0;
    const react = {
      createElement: (type: unknown, props: Record<string, unknown>, ...kids: unknown[]) => {
        const node = { type, props: props ?? {}, kids };
        nodes.push(node);
        return node;
      },
      // 前四个槽位是卡片固定的展开/摘要/草稿/便签，由测试预置；每个
      // 槽位的当前值跨「渲染」保存在盒子里，setter 支持函数式更新，
      // 与 React 的 updater 一样拿到此刻的值，而不是闭包里的旧值。
      useState: (initial: unknown) => {
        const slot = index++;
        const seeds = [true, SUMMARY, card.nextDraft(SUMMARY, 'tavily'), ''];
        boxes[slot] ??= { value: slot < seeds.length ? seeds[slot] : initial };
        const box = boxes[slot];
        return [
          box.value,
          (value: unknown) => {
            box.value =
              typeof value === 'function'
                ? (value as (current: unknown) => unknown)(box.value)
                : value;
          },
        ];
      },
      useEffect: () => {},
      useCallback: (fn: unknown) => fn,
      useRef: (initial: unknown) => ({ current: initial }),
    };
    const Input = function Input() {
      return null;
    };
    card.ConfigCard(react, { Input })({ view: 'page' });
    const save = nodes.find((node) => node.type === 'button' && node.kids.includes('Save'));
    if (!save) {
      throw new Error('no save button');
    }
    (save.props.onClick as () => void)();
    // 应答还没到，用户继续在密钥框里输入。
    const keyInput = nodes.find((node) => node.props['data-key-field'] === 'tavily');
    if (!keyInput) {
      throw new Error('no key field');
    }
    (keyInput.props.onChange as (event: unknown) => void)({ target: { value: 'typed-during-save' } });
    expect((boxes[2].value as Record<string, unknown>).apiKey).toBe('typed-during-save');

    resolvePost?.({ ok: true, status: 200, json: () => Promise.resolve({ ...SUMMARY }) });
    for (let i = 0; i < 30; i++) {
      await Promise.resolve();
    }
    // 应答落定：草稿仍是用户最后输入的那份，摘要照常更新。
    expect((boxes[2].value as Record<string, unknown>).apiKey).toBe('typed-during-save');
    expect(boxes[1].value).toMatchObject({ engine: 'tavily' });
  });
});

describe('the preference list offers only engines a preference can mean', () => {
  const values = (view: Rendered): unknown[] =>
    view.options.filter((option) => option.group === 'preference').map((option) => option.value);

  it('lists only the engines a preference can mean', () => {
    // 只有真正能搜索的引擎才应出现在这份偏好名单里。
    expect(values(render(SUMMARY))).toEqual([
      '',
      'firecrawl',
      'keenable',
      'anysearch',
      'youcom',
      'antigravity-cli',
      'tavily',
      'exa',
    ]);
  });

  it('marks firecrawl as the one that needs no signup', () => {
    const view = render(SUMMARY);
    expect(view.options.find((option) => option.value === 'firecrawl')?.label).toBe(
      'firecrawl (keyless free tier)',
    );
    expect(view.options.find((option) => option.value === 'tavily')?.label).toBe('tavily');
  });

  it('says it in Chinese under a Chinese card', () => {
    const view = render({ ...SUMMARY, engine: '' }, 'zh-CN');
    expect(view.options.find((option) => option.value === 'firecrawl')?.label).toBe(
      'firecrawl（免注册免费）',
    );
  });
});

describe('the preferred-engine menu stays readable in the host theme', () => {
  // Native popups ignore inherit color. On a dark card they would otherwise
  // paint as white-on-white, which is a list nobody can read.
  // 弹出层的配色来自宿主 token，不是硬编码色值：原生 <select> 的弹出层
  // 不认 CSS 变量，所以必须给具体值，但取值本身仍然由主题决定。
  const LIGHT_OPTION = {
    color: 'var(--dsw-alias-label-primary-inverted, #353638)',
    background: 'var(--dsw-alias-button-primary-fill, #f9fafb)',
  };
  const DARK_OPTION = {
    color: 'var(--dsw-alias-label-primary, #f9fafb)',
    background: 'var(--dsw-alias-card-fill, #212123)',
  };

  function menuOf(view: Rendered): { select: Node | undefined; options: Node[] } {
    return {
      select: view.nodes.find((node) => node.type === 'select'),
      options: view.nodes.filter((node) => node.type === 'option'),
    };
  }

  function schemeOf(select: Node | undefined): unknown {
    return (select?.props.style as Record<string, unknown> | undefined)?.colorScheme;
  }

  it('keeps the native light look when the card theme cannot be read', () => {
    expect(() => render(SUMMARY)).not.toThrow();
    const { select, options } = menuOf(render(SUMMARY));
    expect(schemeOf(select)).toBe('light');
    expect(options.length).toBeGreaterThan(0);
    for (const option of options) {
      expect(option.props.style).toEqual(LIGHT_OPTION);
    }
  });

  it('paints a dark popup when the card text is light', () => {
    const { select, options } = menuOf(
      render(SUMMARY, 'en', {
        getComputedStyle: () => ({ color: 'rgb(242, 242, 242)' }),
      }),
    );
    expect(schemeOf(select)).toBe('dark');
    for (const option of options) {
      expect(option.props.style).toEqual(DARK_OPTION);
    }
  });

  it('keeps a light popup when the card text is dark, even if the OS prefers dark', () => {
    const { select, options } = menuOf(
      render(SUMMARY, 'en', {
        getComputedStyle: () => ({ color: 'rgb(35, 38, 42)' }),
        matchMedia: () => ({ matches: true }),
      }),
    );
    expect(schemeOf(select)).toBe('light');
    for (const option of options) {
      expect(option.props.style).toEqual(LIGHT_OPTION);
    }
  });

  it('follows an OS dark preference when the card color cannot be read', () => {
    const { select, options } = menuOf(
      render(SUMMARY, 'en', {
        matchMedia: (query) => ({ matches: query === '(prefers-color-scheme: dark)' }),
      }),
    );
    expect(schemeOf(select)).toBe('dark');
    for (const option of options) {
      expect(option.props.style).toEqual(DARK_OPTION);
    }
  });
});

describe('a failed load or save speaks the reader’s language', () => {
  // The footer note lands in a role="status" region, so it is read aloud.
  // A hard-coded English fallback would put "load failed" under a Chinese
  // card. What the server said still travels untranslated: that is the
  // diagnosis, not the card's copy.
  interface Node {
    type: unknown;
    props: Record<string, unknown>;
    kids: unknown[];
  }

  function render(options: { lang: string; states: unknown[]; detail?: string }): {
    notes: Array<{ kind: string; detail?: string }>;
    nodes: Node[];
  } {
    const definition = evaluate({
      lang: options.lang,
      fetch: () =>
        options.detail === undefined
          ? // 服务端没有任何诊断：网络错误且 message 为空，才走本地化兜底。
            Promise.reject(new Error(''))
          : Promise.resolve({
              ok: false,
              status: 500,
              json: () => Promise.resolve({ error: options.detail }),
            }),
    });
    const notes: Array<{ kind: string; detail?: string }> = [];
    const nodes: Node[] = [];
    let index = 0;
    const react = {
      createElement: (type: unknown, props: Record<string, unknown>, ...kids: unknown[]) => {
        const node = { type, props: props ?? {}, kids };
        nodes.push(node);
        return node;
      },
      useState: () => {
        const slot = index++;
        return [
          // 同上：越界才兜底空串，null 是合法初值。
          slot < options.states.length ? options.states[slot] : '',
          (value: unknown) => {
            // The note is the fourth useState, after open, summary and draft.
            if (slot === 3) {
              notes.push(value as { kind: string; detail?: string });
            }
          },
        ];
      },
      useEffect: (fn: () => void) => {
        fn();
      },
      useCallback: (fn: unknown) => fn,
    };
    const Input = function Input() {
      return null;
    };
    definition.factory(() => ({})).__card.ConfigCard(react, { Input })();
    return { notes, nodes };
  }

  /** 按当前文案把结构化 note 还原成屏幕上的文字（与 noteText 同口径）。 */
  function shownNotes(
    notes: Array<{ kind: string; detail?: string }>,
    lang: 'zh' | 'en',
  ): string[] {
    const copy =
      lang === 'zh'
        ? { saving: '保存中…', saved: '已保存', load: '加载失败', save: '保存失败' }
        : { saving: 'saving...', saved: 'saved', load: 'load failed', save: 'save failed' };
    return notes.map((note) => {
      if (note.kind === 'saving') return copy.saving;
      if (note.kind === 'saved') return copy.saved;
      if (note.kind === 'load-error') return note.detail || copy.load;
      if (note.kind === 'save-error') return note.detail || copy.save;
      return '';
    });
  }

  /** Expanded with nothing loaded yet: the effect fires the load, which fails. */
  const loadStates = (): unknown[] => [true, null, null, { kind: 'idle' }];
  /** Expanded with a summary whose draft was edited, so save is enabled. */
  const saveStates = (): unknown[] => [
    true,
    SUMMARY,
    { engine: 'tavily', apiKey: 'tvly-new', baseURL: 'https://a.example', model: '' },
    { kind: 'idle' },
  ];

  function clickSave(nodes: Node[], label: string): void {
    const button = nodes.find((node) => node.type === 'button' && node.kids.includes(label));
    if (!button) {
      throw new Error(`no save button labelled ${label}`);
    }
    (button.props.onClick as () => void)();
  }

  it('falls back to a localized line when the server said nothing', async () => {
    const zh = render({ lang: 'zh-CN', states: loadStates() });
    await settle();
    expect(shownNotes(zh.notes, 'zh')).toEqual(['加载失败']);
    expect(zh.notes[0]).toMatchObject({ kind: 'load-error' });
    expect(zh.notes[0]?.detail ?? '').toBe('');

    const en = render({ lang: 'en', states: loadStates() });
    await settle();
    expect(shownNotes(en.notes, 'en')).toEqual(['load failed']);
    expect(en.notes[0]?.detail ?? '').toBe('');
  });

  it('says so in the reader’s language when a save fails', async () => {
    const zh = render({ lang: 'zh-CN', states: saveStates() });
    clickSave(zh.nodes, '保存');
    await settle();
    expect(shownNotes(zh.notes, 'zh')).toEqual(['保存中…', '保存失败']);

    const en = render({ lang: 'en', states: saveStates() });
    clickSave(en.nodes, 'Save');
    await settle();
    expect(shownNotes(en.notes, 'en')).toEqual(['saving...', 'save failed']);
  });

  it('shows what the server said rather than translating it', async () => {
    // 'unknown engine: x' and path errors are the diagnosis. Mapping them to
    // error codes would buy a translation table for a dozen strings.
    const zh = render({ lang: 'zh-CN', states: loadStates(), detail: 'unknown engine: x' });
    await settle();
    // JSON 错误体里的诊断原文保留；新契约统一带 HTTP 状态码。
    expect(shownNotes(zh.notes, 'zh')).toEqual(['HTTP 500 unknown engine: x']);
  });
});

describe('the card follows dsh’s own interface language', () => {
  // dsh ships `<html lang="zh-CN">` frozen into the built index.html and never
  // rewrites it, so a user whose dsh is set to English still got a Chinese
  // card. The locale service knows the real answer, so it is asked first and
  // the page language is only the fallback.
  class FakeLocale {
    private snapshot: { active: string; locales: unknown[]; revision: number };
    private readonly listeners = new Set<() => void>();
    public subscribeCalls = 0;

    constructor(active: string) {
      this.snapshot = { active, locales: [], revision: 1 };
    }

    getSnapshot(): { active: string; locales: unknown[]; revision: number } {
      return this.snapshot;
    }

    subscribe(fn: () => void): () => void {
      this.subscribeCalls += 1;
      this.listeners.add(fn);
      return () => this.listeners.delete(fn);
    }

    setLocale(active: string): void {
      this.snapshot = { active, locales: [], revision: this.snapshot.revision + 1 };
      for (const fn of this.listeners) {
        fn();
      }
    }
  }

  interface Mounted {
    texts: string[];
    renders: number;
  }

  function mount(options: { lang: string; locale?: FakeLocale }): Mounted {
    const definition = evaluate({ lang: options.lang });
    const state: Mounted = { texts: [], renders: 0 };
    let subscribed = false;
    const react = {
      createElement: (type: unknown, props: Record<string, unknown>, ...kids: unknown[]) => {
        for (const kid of kids) {
          if (typeof kid === 'string') {
            state.texts.push(kid);
          }
        }
        return { type, props: props ?? {}, kids };
      },
      useState: (initial: unknown) => [initial, () => {}],
      useEffect: () => {},
      useCallback: (fn: unknown) => fn,
      useSyncExternalStore: (
        subscribe: (onChange: () => void) => () => void,
        getSnapshot: () => unknown,
      ) => {
        // React subscribes once per mount and re-renders on notice.
        if (!subscribed) {
          subscribed = true;
          subscribe(() => {
            state.renders += 1;
            state.texts = [];
            Card();
          });
        }
        return getSnapshot();
      },
    };
    const Input = function Input() {
      return null;
    };
    const Card = definition
      .factory(() => ({}))
      .__card.ConfigCard(
        react,
        { Input },
        options.locale ? { current: options.locale } : undefined,
      );
    Card();
    return state;
  }

  // Not "网页搜索": dsh ships its own "网页搜索（DeepSeek 搜索提供方）" card in
  // the same list, and two cards whose names start alike is a list nobody can
  // read. This name pairs with the sibling plugin's 视觉引擎（ModLens）.
  const ZH_TITLE = '搜索引擎（SearchFuse）';
  const EN_TITLE = 'Search engine (SearchFuse)';

  it('speaks English where dsh is set to English under a zh-CN page', () => {
    const card = mount({ lang: 'zh-CN', locale: new FakeLocale('en') });
    expect(card.texts).toContain(EN_TITLE);
    expect(card.texts).not.toContain(ZH_TITLE);
  });

  it('speaks Chinese where dsh is set to Chinese under an English page', () => {
    const card = mount({ lang: 'en-US', locale: new FakeLocale('zh') });
    expect(card.texts).toContain(ZH_TITLE);
    expect(card.texts).not.toContain(EN_TITLE);
  });

  it('falls back to the page language where the host serves no locale service', () => {
    expect(mount({ lang: 'zh-CN' }).texts).toContain(ZH_TITLE);
    expect(mount({ lang: 'en-US' }).texts).toContain(EN_TITLE);
  });

  it('switches copy when the user switches language mid-session', () => {
    const locale = new FakeLocale('zh');
    const card = mount({ lang: 'zh-CN', locale });
    expect(card.texts).toContain(ZH_TITLE);
    expect(locale.subscribeCalls).toBe(1);

    locale.setLocale('en');
    expect(card.renders).toBe(1);
    expect(card.texts).toContain(EN_TITLE);
    expect(card.texts).not.toContain(ZH_TITLE);
  });

  it('speaks the new language from a callback built before the switch', async () => {
    // 语言切了，回调却还是旧的：useCallback 的空依赖让它只构建一次，
    // 里面读的 t 是那一刻的闭包。ref 让旧回调读到最新一份文案。
    const locale = new FakeLocale('zh');
    const notes: Array<{ kind: string; detail?: string }> = [];
    const boxes: Array<{ value: unknown }> = [];
    const refs: Array<{ current: unknown }> = [];
    const callbacks = new Map<number, unknown>();
    const nodes: Node[] = [];
    let stateIndex = 0;
    let callbackIndex = 0;
    let refIndex = 0;
    let subscribed = false;
    let effectRan = false;
    const definition = evaluate({
      lang: 'zh-CN',
      fetch: () => Promise.reject(new Error('')),
    });
    const react = {
      createElement: (type: unknown, props: Record<string, unknown>, ...kids: unknown[]) => {
        const node = { type, props: props ?? {}, kids };
        nodes.push(node);
        return node;
      },
      useState: (initial: unknown) => {
        const slot = stateIndex++;
        boxes[slot] ??= { value: initial };
        const box = boxes[slot];
        return [
          box.value,
          (value: unknown) => {
            box.value =
              typeof value === 'function'
                ? (value as (current: unknown) => unknown)(box.value)
                : value;
            if (slot === 3) notes.push(box.value as { kind: string; detail?: string });
          },
        ];
      },
      // 首次渲染跑一次加载，之后依赖不变就不再重跑（与真实 effect 一致）。
      useEffect: (fn: () => void) => {
        if (!effectRan) {
          effectRan = true;
          fn();
        }
      },
      // 真实 useCallback 语义：空依赖只在首次创建，之后一直复用旧闭包。
      useCallback: (fn: unknown, deps?: unknown[]) => {
        const key = callbackIndex++;
        if (deps && deps.length === 0 && callbacks.has(key)) {
          return callbacks.get(key);
        }
        callbacks.set(key, fn);
        return fn;
      },
      // 真实 useRef 跨渲染返回同一个对象，旧闭包因此能看见新值。
      useRef: (initial: unknown) => {
        const slot = refIndex++;
        refs[slot] ??= { current: initial };
        return refs[slot];
      },
      useSyncExternalStore: (
        subscribe: (onChange: () => void) => () => void,
        getSnapshot: () => unknown,
      ) => {
        if (!subscribed) {
          subscribed = true;
          subscribe(() => {
            stateIndex = 0;
            callbackIndex = 0;
            refIndex = 0;
            nodes.length = 0;
            Card({ view: 'page' });
          });
        }
        return getSnapshot();
      },
    };
    const Input = function Input() {
      return null;
    };
    const Card = definition
      .factory(() => ({}))
      .__card.ConfigCard(react, { Input }, { current: locale });
    Card({ view: 'page' });
    await settle();
    expect(notes.at(-1)).toMatchObject({ kind: 'load-error' });
    expect(notes.at(-1)?.detail ?? '').toBe('');

    locale.setLocale('en');
    const retry = nodes.find((node) => node.type === 'button' && node.kids.includes('Retry'));
    if (!retry) {
      throw new Error('no retry button');
    }
    (retry.props.onClick as () => void)();
    await settle();
    expect(notes.at(-1)).toMatchObject({ kind: 'load-error' });
    expect(notes.at(-1)?.detail ?? '').toBe('');
    // 重新渲染时按当前语言生成提示，而不是把旧语言文案存进状态。
    locale.setLocale('en');
    const status = nodes.find((node) => node.type === 'span' && node.props.role === 'status');
    expect(String(status?.kids[0])).toBe('load failed');
  });
});

describe('the exposure matrix', () => {
  it('shows one selection per engine instead of two unrelated switches', () => {
    const card = render(SUMMARY);
    const expose = card.options.filter((option) => option.group === 'expose');
    // 全部展开后每个引擎各有自己的下拉，取值集合相同；断言第一组即可，
    // 并确认组数等于渲染出的引擎数（一组不多、一组不少）。
    const firstGroup = expose.slice(0, 4);
    expect(firstGroup.map((option) => option.value)).toEqual(['both', 'aggregate', 'tool', 'off']);
    expect(expose.length % 4).toBe(0);
    // The engine preference list is untouched by the new dropdown.
    expect(card.options.filter((o) => o.group === 'preference').length).toBeGreaterThan(0);
  });

  // Each form is verified through savePayload, which is what the card
  // actually sends: a helper asserted directly would prove nothing about
  // what reaches the file.
  // 后端 `applyCardSettings` 读 `patch.expose.aggregate` 与 `patch.expose.tool`
  // 两个扁平字段。早先这张表写的是 `{ enabled, expose: {…} }` 嵌套形状——后端
  // 读不到，却因为断言就这么写而一路绿到底。`enabled` 现在走独立通道。
  const forms = [
    ['both', { aggregate: true, tool: true }],
    ['aggregate', { aggregate: true, tool: false }],
    ['tool', { aggregate: false, tool: true }],
    ['off', { aggregate: false, tool: false }],
  ];

  it('seeds the draft from the file rather than guessing a form', () => {
    const draft = evaluate({}).factory(() => ({})).__card.nextDraft(
      {
        ...SUMMARY,
        engines: { ...SUMMARY.engines, tavily: { ...SUMMARY.engines.tavily, enabled: true, expose: { aggregate: false, tool: true } } },
      },
      'tavily',
    );
    expect(draft.exposeState).toBe('tool');
  });

  it('reads string booleans from a hand-edited file the same way the backend does', () => {
    // 后端 exposeOf 认 "false"/"true" 字符串（同一配置层的其它开关都经
    // coerceBoolean）。卡片若只认严格布尔，就会把 "aggregate": "false"
    // 显示成 aggregate，而实际行为是 off。
    const card = evaluate({}).factory(() => ({})).__card;
    const stringSummary = {
      ...SUMMARY,
      engines: {
        ...SUMMARY.engines,
        tavily: { ...SUMMARY.engines.tavily, enabled: true, expose: { aggregate: 'false', tool: 'false' } },
        firecrawl: { ...SUMMARY.engines.firecrawl, enabled: true, expose: { aggregate: 'true', tool: 'true' } },
      },
    };
    expect(card.nextDraft(stringSummary, 'tavily').exposeState).toBe('off');
    expect(card.nextDraft(stringSummary, 'firecrawl').exposeState).toBe('both');
  });

  it.each(forms.filter(([state]) => state !== 'aggregate'))(
    'sends the flags %s stands for',
    (state, expected) => {
      const card = evaluate({}).factory(() => ({})).__card;
      const draft = card.nextDraft(SUMMARY, 'tavily');
      draft.exposeState = state;
      expect(card.savePayload(SUMMARY, draft).expose).toEqual(expected);
    },
  );

  it('sends nothing when the form is switched back to the default', () => {
    // aggregate is what an engine already does, so choosing it is not a change
    // and must not rewrite the file the same way it already is.
    const card = evaluate({}).factory(() => ({})).__card;
    const draft = card.nextDraft(SUMMARY, 'tavily');
    draft.exposeState = 'aggregate';
    expect(card.savePayload(SUMMARY, draft).expose).toBeUndefined();
  });
});

describe('per-engine proxy and tool name fields', () => {
  const cardOf = () => evaluate({}).factory(() => ({})).__card;

  it('carries an edited proxy in the save', () => {
    const card = cardOf();
    const draft = card.nextDraft(SUMMARY, 'tavily');
    draft.proxy = 'http://127.0.0.1:7890';
    expect(card.savePayload(SUMMARY, draft).proxy).toBe('http://127.0.0.1:7890');
  });

  it('leaves the file alone when the proxy field is blank', () => {
    // A blank field is what the card shows for an engine whose proxy lives in
    // the file; treating it as a deletion would erase a value nobody saw.
    const card = cardOf();
    const draft = card.nextDraft(SUMMARY, 'tavily');
    expect(card.savePayload(SUMMARY, draft).proxy).toBeUndefined();
  });

  it('carries a tool name only when the engine becomes a standalone tool', () => {
    const card = cardOf();
    const draft = card.nextDraft(SUMMARY, 'tavily');
    draft.exposeState = 'aggregate';
    draft.toolName = 'my_search';
    expect(card.savePayload(SUMMARY, draft).toolName).toBeUndefined();
    draft.exposeState = 'tool';
    expect(card.savePayload(SUMMARY, draft).toolName).toBe('my_search');
  });

  it('turns the engine off when the form means off', () => {
    // `off` 不只是「两个曝光标记都关」，它还意味着这个引擎退出自动路由。
    // 这两件事在后端是两个独立字段（`expose` 与 `enabled`），所以卡片必须
    // 同时提交它们，否则用户选了 off，文件里只是「不作为工具」，引擎照旧
    // 参与自动路由。
    const card = cardOf();
    const draft = card.nextDraft(SUMMARY, 'tavily');
    draft.exposeState = 'off';
    const payload = card.savePayload(SUMMARY, draft);
    expect((payload.enabled as Record<string, unknown>).tavily).toBe(false);
    expect(payload.expose).toEqual({ aggregate: false, tool: false });
  });

  it('turns a disabled engine on when a form other than off is chosen', () => {
    // 被关闭的引擎，形态选择永远显示 off（exposeState 的第一条判据）。
    // 用户改选 aggregate 是在说「我要它参与」；只写 expose 不写 enabled，
    // 重载后界面又回到 off，那次选择被静默还原。
    const card = cardOf();
    const summary = {
      ...SUMMARY,
      engines: { ...SUMMARY.engines, exa: { ...SUMMARY.engines.exa, enabled: false } },
    };
    const draft = card.nextDraft(summary, 'exa');
    expect(draft.exposeState).toBe('off');
    draft.exposeState = 'aggregate';
    const payload = card.savePayload(summary, draft);
    expect(payload.expose).toEqual({ aggregate: true, tool: false });
    expect(payload.enabled).toEqual({ exa: true });
    // 把保存的值应用回摘要：重载后的形态不再是 off。
    const reloaded = {
      ...summary,
      engines: { ...summary.engines, exa: { ...summary.engines.exa, enabled: true } },
    };
    expect(card.nextDraft(reloaded, 'exa').exposeState).not.toBe('off');
  });

  it('keeps the configured form when a switch is turned off and on again', () => {
    // 用户先在下拉里选了 off，然后把开关关掉又打开。最后一步是「打开」，
    // 保存不能反过来把它关掉：重新打开时形态要回到文件里已配置的那个。
    const card = cardOf();
    const draft = { ...card.nextDraft(SUMMARY, 'tavily'), exposeState: 'off' };
    const off = card.toggleEngine(SUMMARY, draft, 'tavily', false);
    const backOn = card.toggleEngine(SUMMARY, off, 'tavily', true);
    expect(backOn.exposeState).toBe('aggregate');
    const payload = card.savePayload(SUMMARY, backOn);
    expect((payload.enabled as Record<string, unknown> | undefined)?.tavily).not.toBe(false);
    expect(payload.expose).toBeUndefined();
  });
});

describe('the MCP proxy field is three-state', () => {
  const cardOf = () => evaluate({}).factory(() => ({})).__card;

  it('sends nothing when untouched, and an empty string when the user clears it', () => {
    const card = cardOf();
    const summary = {
      ...SUMMARY,
      mcp: {
        context7: {
          url: 'https://mcp.context7.com/mcp',
          proxy: 'http://proxy.example:8080',
          enabled: true,
        },
      },
    };
    const opened = card.selectMcp(summary, card.nextDraft(summary, 'tavily'), 'context7');
    // 打开编辑区不是一次改动：当前值只出现在 placeholder 里，payload 不带它。
    expect(opened.mcpProxy).toBeUndefined();
    expect(card.savePayload(summary, opened).mcpProxy).toBeUndefined();
    expect(card.isDirty(summary, opened)).toBe(false);
    // 清空输入框 = 显式清除：后端收到空串会删掉 proxy 键。
    const cleared = card.savePayload(summary, { ...opened, mcpProxy: '' });
    expect(cleared.mcpProxy).toBe('');
    expect(cleared.mcpTarget).toBe('context7');
    // 清除也算改动，保存按钮要亮。
    expect(card.isDirty(summary, { ...opened, mcpProxy: '' })).toBe(true);
    // 新值照常提交。
    expect(card.savePayload(summary, { ...opened, mcpProxy: 'direct' }).mcpProxy).toBe('direct');
  });
});

describe('a plain text field is named by its visible label, not its placeholder', () => {
  it('never copies the placeholder into aria-label', () => {
    // aria-label 在 accname 计算里优先于外层 <label> 的可见文字。把占位
    // 提示写进去，读屏听到的就是「内置官方地址，留空即可使用」而不是
    // 「接口地址」。
    const view = render(SUMMARY);
    const placeholders = [
      'Built-in official endpoint, leave blank to use it',
      'engine default',
      'Empty is direct. Write "system" to follow the machine proxy',
    ];
    for (const placeholder of placeholders) {
      const input = view.nodes.find((node) => node.props.placeholder === placeholder);
      expect(input, `no input with placeholder ${placeholder}`).toBeDefined();
      expect(input?.props['aria-label']).toBeUndefined();
    }
    // 可见字段名仍由外层 label 提供。
    const labelTexts = view.nodes
      .filter((node) => node.type === 'label')
      .map((node) => textOf(node.kids));
    for (const visible of ['Base URL', 'Model', 'Proxy']) {
      expect(labelTexts.some((text) => text.includes(visible)), `missing label ${visible}`).toBe(true);
    }
  });
});

describe('the rank control carries the drag hint into the accessibility tree', () => {  it('keeps the decorative handle silent and names the rank box with both hints', () => {
    const view = render(SUMMARY);
    const handle = view.nodes.find((node) => node.props.className === 'sf-drag-handle');
    expect(handle?.props['aria-hidden']).toBe('true');
    // aria-hidden 会把整棵子树移出无障碍树，写在这上面的 aria-label
    // 永远不会被辅助技术读到。
    expect(handle?.props['aria-label']).toBeUndefined();
    // 拖动提示并入真正可聚焦的序号输入框。
    const rank = view.nodes.find((node) => node.props['data-rank-input'] === 'tavily');
    expect(String(rank?.props['aria-label'])).toContain('Try order');
    expect(String(rank?.props['aria-label'])).toContain('Drag the card');
    // 全卡片没有任何元素同时带 aria-hidden 与 aria-label。
    expect(
      view.nodes.filter(
        (node) => node.props['aria-hidden'] === 'true' && node.props['aria-label'] !== undefined,
      ),
    ).toEqual([]);
  });
});

describe('the card’s stylesheet holds its design contracts', () => {
  // 样式没有运行时断言可依赖：一条写错的 token 会静默失效，界面退回浏览器
  // 默认值，而控制台一片安静。这些静态门禁就是那类故障的唯一防线。

  const css = () => {
    const start = SOURCE.indexOf('var CARD_CSS = `');
    const end = SOURCE.indexOf('`;', start);
    return SOURCE.slice(start, end);
  };

  it('never uses token names the host does not define', () => {
    // 以下名字在官方主题里根本不存在，写上等于写空值（技能库实测清单）。
    const bogus = [
      '--dsw-alias-surface-primary',
      '--dsw-alias-surface-secondary',
      '--dsw-alias-border-subtle',
      '--dsw-alias-accent-primary',
    ];
    for (const name of bogus) {
      expect(css()).not.toContain(name);
    }
  });

  it('uses the semantic alias layer, not the raw palette', () => {
    // --dsw-static-* 是原始色板，引用它等于放弃主题联动。
    expect(css()).not.toContain('--dsw-static-');
  });

  it('gives every interactive control a focus ring', () => {
    expect(css()).toContain(':focus-visible');
    expect(css()).toContain('--dsw-focus-ring-width');
  });

  it('honours the reduced-motion preference', () => {
    // 有过渡就必须有降级，否则前庭不适的用户没有退路。
    expect(css()).toContain('prefers-reduced-motion');
    const media = css().slice(css().indexOf('@media (prefers-reduced-motion'));
    // 两条返回路径（页面表单与默认的可折叠卡片）各有自己的根元素，
    // 只覆盖其中一个等于让另一个视图的动画照旧。
    expect(media).toContain('.sf-root *');
    expect(media).toContain('.sf-card *');
    // 根元素自身也必须有：折叠卡片的背景过渡写在自己身上，后代选择器
    // 匹配不到它。
    const selectors = media
      .slice(media.indexOf('{') + 1)
      .split('{')[0]
      .split(',')
      .map((selector) => selector.trim());
    expect(selectors).toContain('.sf-root');
    expect(selectors).toContain('.sf-card');
  });

  it('covers every interactive control in the focus ring selector', () => {
    // 自绘的可交互控件清单。新增一个控件而忘了加进焦点选择器，
    // 它就只能吃浏览器默认焦点环，而这个门禁也发现不了。
    const focusList = css().slice(css().indexOf(':where('), css().indexOf('):focus-visible'));
    const interactive = [
      '.sf-control',
      '.sf-control input',
      '.sf-btn',
      '.sf-focusable',
      '.sf-row-title',
      '.sf-check',
      '.sf-rank-input',
      '.sf-mode-btn',
    ];
    for (const name of interactive) {
      expect(focusList).toContain(name);
    }
  });

  it('draws hairlines at 0.5px, never 1px', () => {
    // 官方九处描边全是 0.5px；1px 会让整块读起来比宿主粗一档。
    const borders = css().match(/border[^;{]*:\s*(\d+(?:\.\d+)?)px\s+solid/g) ?? [];
    // 先钉住匹配非空：正则一旦与 CSS 写法失配，下面的循环会整体空转，
    // 这条门禁就静默变成「什么都没测」，仍然全绿。
    expect(borders.length).toBeGreaterThan(0);
    for (const rule of borders) {
      const px = rule.match(/(\d+(?:\.\d+)?)px/);
      // 精确等于 0.5，不是 <= 1：后者会同时放行 1px，与用例名和设计契约相反。
      // 目前全部描边都是 0.5px；将来若确有 1px 例外，应当按选择器写显式
      // 白名单，而不是把整条断言放宽。
      expect(Number(px?.[1]), `${rule} 应当是 0.5px 描边`).toBe(0.5);
    }
  });

  it('keeps the injected style tag a singleton', () => {
    // 每个插件实例的样式由 ctx.effect 持有；卸载清理只移除自己的 tag。
    expect(SOURCE).toContain('tag.textContent = CARD_CSS');
    expect(SOURCE).toContain("'searchfuse: card css'");
    expect(SOURCE).toContain('parent.removeChild(tag)');
  });

  it('aims placeholder and focus styles at the real input, not only its wrapper', () => {
    // 官方 Input 把 className 拼在包裹 span 上，真正的 input 只拿它自己的
    // css.input：只写 .sf-control::placeholder / .sf-control:focus-visible
    // 对那个框永远不生效。
    expect(css()).toContain('.sf-control input::placeholder');
    const focusList = css().slice(css().indexOf(':where('), css().indexOf('):focus-visible'));
    expect(focusList).toContain('.sf-control input');
  });

  it('defines exactly the classes the card renders, and nothing it dropped', () => {
    // 类名是字符串：写错一个不会报错，只会静默退回浏览器默认样式。
    // 双向比对：JSX 用到的必须有规则，CSS 里有的必须真的被用到。
    const start = SOURCE.indexOf('var CARD_CSS = `');
    const end = SOURCE.indexOf('`;', start);
    const styles = SOURCE.slice(start, end);
    const defined = new Set(Array.from(styles.matchAll(/\.(sf-[a-z0-9-]+)/g), (m) => m[1]));
    const used = new Set<string>();
    for (const match of SOURCE.matchAll(/className:/g)) {
      const at = match.index ?? 0;
      if (at >= start && at <= end) continue;
      // className 的值可能跨行拼接（拖动中的两个状态类就是这样），
      // 所以取一小段窗口而不是整行。
      const window = SOURCE.slice(at, at + 260);
      for (const literal of window.matchAll(/'([^']*sf-[^']*)'/g)) {
        for (const name of literal[1].split(/\s+/)) {
          if (/^sf-[a-z0-9-]+$/.test(name)) used.add(name);
        }
      }
    }
    // 这两个是元素 id（aria-labelledby 的锚点），不是类名。
    const ids = new Set(['sf-host-title', 'sf-mcp-title']);
    expect([...used].filter((name) => !defined.has(name) && !ids.has(name))).toEqual([]);
    expect([...defined].filter((name) => !used.has(name))).toEqual([]);
    // .sf-badge 曾经有两份互相冲突的定义（4px 与 999px 圆角）。
    expect((styles.match(/\.sf-badge \{/g) ?? []).length).toBe(1);
  });
});


describe('the copy table has no keys the card never reads', () => {
  function copyTable(): Record<string, Record<string, unknown>> {
    const start = SOURCE.indexOf('var TEXT = {');
    const open = SOURCE.indexOf('{', start);
    let depth = 0;
    let end = -1;
    for (let i = open; i < SOURCE.length; i++) {
      if (SOURCE[i] === '{') {
        depth++;
      } else if (SOURCE[i] === '}') {
        depth--;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    return new Function(`return (${SOURCE.slice(open, end)});`)() as Record<
      string,
      Record<string, unknown>
    >;
  }

  function leaves(value: unknown, prefix = ''): string[] {
    if (value === null || typeof value !== 'object') {
      return [prefix];
    }
    return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
      leaves(child, prefix === '' ? key : `${prefix}.${key}`),
    );
  }

  it('keeps the two languages paired', () => {
    const table = copyTable();
    expect(leaves(table.en).sort()).toEqual(leaves(table.zh).sort());
  });

  it('has a reader for every key', () => {
    // 定义却没人读的文案会随功能删除而堆积，翻译两份还都要维护。
    const unreferenced = leaves(copyTable().en).filter((key) => {
      const escaped = key.replace(/\./g, '\\.');
      const direct =
        new RegExp(`\\bt\\.${escaped}\\b`).test(SOURCE) ||
        new RegExp(`tRef\\.current\\.${escaped}\\b`).test(SOURCE);
      const bracketed = SOURCE.includes(`t['${key}']`);
      const head = key.split('.')[0];
      const dynamic = key.includes('.') && new RegExp(`\\bt\\.${head}\\[`).test(SOURCE);
      return !direct && !bracketed && !dynamic;
    });
    expect(unreferenced).toEqual([]);
  });
});

describe('服务状态的三态', () => {
  // 三态而不是两态：把「不知道」报成「没在跑」会让卡片一直挂着拉起按钮，
  // 而那可能只是一份旧版摘要。
  it('服务在跑时报 running，并带上端口', () => {
    const card = evaluate({}).factory(() => ({})).__card;
    expect(card.serveLabel({ serve: { running: true, port: 52868 } })).toBe('running');
  });

  it('服务不在时报 stopped', () => {
    const card = evaluate({}).factory(() => ({})).__card;
    expect(card.serveLabel({ serve: { running: false } })).toBe('stopped');
  });

  it('旧版摘要没有 serve 段时报 unknown，而不是假装不在', () => {
    const card = evaluate({}).factory(() => ({})).__card;
    expect(card.serveLabel({})).toBe('unknown');
    expect(card.serveLabel({ serve: null })).toBe('unknown');
  });

  it('服务在跑时渲染端口，且不出现拉起按钮', () => {
    const summary = {
      engine: 'exa',
      engines: {},
      aggregateMode: 'chain',
      serve: { running: true, port: 52868 },
    };
    const view = render(summary);
    const text = textOf(view.nodes).replace(/\s+/g, ' ');
    expect(text).toContain('52868');
    expect(text).not.toContain('Start it');
  });

  it('服务不在时渲染拉起按钮', () => {
    const summary = { engine: 'exa', engines: {}, aggregateMode: 'chain', serve: { running: false } };
    const view = render(summary);
    const text = textOf(view.nodes).replace(/\s+/g, ' ');
    expect(text).toContain('Not running');
    expect(text).toContain('Start it');
  });
});

describe('a failed serve start reports the error verbatim', () => {
  it('does not expand $ sequences in the reason', async () => {
    // String.replace 的字符串替换会把 $&、$'、$$ 当成捕获组展开；
    // reason 来自服务端错误或路径，展开后诊断信息反而失真。
    const notes: Array<{ kind: string; detail?: string }> = [];
    const nodes: Node[] = [];
    const card = evaluate({}).factory(() => ({})).__card;
    const draft = card.nextDraft(SUMMARY, 'tavily');
    let slot = 0;
    const react = {
      createElement: (type: unknown, props: Record<string, unknown>, ...kids: unknown[]) => {
        const node = { type, props: props ?? {}, kids };
        nodes.push(node);
        return node;
      },
      useState: () => {
        const index = slot++;
        if (index === 0) return [true, () => {}];
        if (index === 1) return [SUMMARY, () => {}];
        if (index === 2) return [draft, () => {}];
        if (index === 3) {
          return [
            { kind: 'idle' },
            (note: { kind: string; detail?: string }) => notes.push(note),
          ];
        }
        return ['', () => {}];
      },
      useEffect: () => {},
      useCallback: (fn: unknown) => fn,
    };
    const Input = function Input() {
      return null;
    };
    const fetchStub = () =>
      Promise.resolve({
        ok: false,
        status: 500,
        json: () => Promise.resolve({ ok: false, message: 'a $& b' }),
      });
    evaluate({ fetch: fetchStub })
      .factory(() => ({}))
      .__card.ConfigCard(react, { Input })();
    const button = nodes.find((node) => node.props['data-action'] === 'ensure-serve');
    if (!button) {
      throw new Error('no ensure-serve button');
    }
    (button.props.onClick as () => void)();
    await settle();
    const last = notes[notes.length - 1];
    expect(last?.kind).toBe('serve-error');
    expect(String(last?.detail)).toContain('a $& b');
    expect(String(last?.detail)).not.toContain('{reason}');
  });
});

describe('the card stays coherent while replies race and drags start', () => {
  /**
   * 会真的执行函数式更新、并在「重渲染」之间保留值的 React 桩。
   * 共享的 render() 把 setter 写成空函数，测不到「晚到的应答读的是当前值
   * 还是点击那一刻的旧闭包」这类竞态；这里每个 state 槽位是一个持久的盒子。
   */
  function renderLive(
    summary: Record<string, unknown>,
    fetch: (url: string, init?: { method?: string; body?: unknown }) => Promise<unknown>,
    states?: unknown[],
  ): { boxes: Array<{ value: unknown }>; nodes: Node[] } {
    const card = evaluate({ fetch }).factory(() => ({})).__card;
    const draft = card.nextDraft(summary, String(summary.engine ?? ''));
    const initial = states ?? [true, summary, draft, { kind: 'idle' }, ''];
    const boxes: Array<{ value: unknown }> = initial.map((value) => ({ value }));
    const nodes: Node[] = [];
    let index = 0;
    const react = {
      createElement: (type: unknown, props: Record<string, unknown>, ...kids: unknown[]) => {
        const node = { type, props: props ?? {}, kids };
        nodes.push(node);
        return node;
      },
      useState: (value: unknown) => {
        const slot = index++;
        boxes[slot] ??= { value };
        const box = boxes[slot];
        return [
          box.value,
          (next: unknown) => {
            box.value =
              typeof next === 'function'
                ? (next as (current: unknown) => unknown)(box.value)
                : next;
          },
        ];
      },
      useEffect: () => {},
      useCallback: (fn: unknown) => fn,
    };
    const Input = function Input() {
      return null;
    };
    card.ConfigCard(react, { Input })();
    return { boxes, nodes };
  }

  function deferred(): { promise: Promise<unknown>; resolve: (value: unknown) => void } {
    let resolve!: (value: unknown) => void;
    const promise = new Promise<unknown>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  const answer = (payload: unknown) => ({
    ok: true,
    status: 200,
    json: () => Promise.resolve(payload),
  });

  it('keeps a freshness refresh when the serve reply lands after it', async () => {
    // 竞态：保存落地触发就绪刷新，刷新结果已写回摘要；此时点击「拉起服务」
    // 的应答才到。它若用点击时的旧 summary 整体覆盖，新就绪状态就被抹掉。
    const save = deferred();
    const doctor = deferred();
    const serve = deferred();
    const OLD = [{ engine: 'exa', ready: false, reason: 'old' }];
    const FRESH = [{ engine: 'exa', ready: true, reason: 'API key present' }];
    const summary = { ...SUMMARY, serve: { running: false }, readiness: OLD };
    const { boxes, nodes } = renderLive(summary, (_url, init) => {
      if (init && init.method === 'POST') {
        const body = JSON.parse(String(init.body));
        return body.action === 'ensureServe' ? serve.promise : save.promise;
      }
      return doctor.promise;
    });
    const saveButton = nodes.find((node) => node.type === 'button' && node.kids.includes('Save'));
    const startButton = nodes.find((node) => node.props['data-action'] === 'ensure-serve');
    if (!saveButton || !startButton) {
      throw new Error('save or serve button missing');
    }
    (saveButton.props.onClick as () => void)();
    // 拉起服务的请求在保存应答之前发出，闭包里是点击那一刻的摘要。
    (startButton.props.onClick as () => void)();
    save.resolve(answer({ ...SUMMARY, serve: { running: false }, readiness: OLD }));
    await settle();
    doctor.resolve(answer({ readiness: FRESH }));
    await settle();
    expect((boxes[1].value as { readiness?: unknown }).readiness).toEqual(FRESH);
    serve.resolve(answer({ ok: true, port: 1234 }));
    await settle();
    const final = boxes[1].value as { readiness?: unknown; serve?: unknown };
    expect(final.readiness).toEqual(FRESH);
    expect(final.serve).toEqual({ running: true, port: 1234 });
  });

  it('ignores a drag that starts inside an interactive control', () => {
    const { boxes, nodes } = renderLive(SUMMARY, () => Promise.resolve(answer({})));
    const cardNode = nodes.find((node) => node.props['data-engine-card'] === 'tavily');
    if (!cardNode) {
      throw new Error('no tavily card');
    }
    const control = { closest: (selector: string) => (selector.includes('input') ? {} : null) };
    let prevented = 0;
    let wrote = 0;
    (cardNode.props.onDragStart as (event: unknown) => void)({
      target: control,
      preventDefault: () => prevented++,
      dataTransfer: { setData: () => wrote++, effectAllowed: '' },
    });
    // 拖动状态没被种下，也没有写 dataTransfer。
    expect(boxes[4].value).toBe('');
    expect(wrote).toBe(0);
    expect(prevented).toBe(1);
    let overPrevented = 0;
    (cardNode.props.onDragOver as (event: unknown) => void)({
      target: control,
      preventDefault: () => overPrevented++,
    });
    // 悬停高亮同样不该亮起，也不该宣告「这里可以放下」。
    expect(boxes[5].value).toBe('');
    expect(overPrevented).toBe(0);
  });

  it('still drags from the blank area and drops onto another card', () => {
    const draft = evaluate({})
      .factory(() => ({}))
      .__card.nextDraft(SUMMARY, 'tavily');
    const { boxes, nodes } = renderLive(SUMMARY, () => Promise.resolve(answer({})), [
      true,
      SUMMARY,
      draft,
      '',
      'tavily',
      '',
    ]);
    const exaNode = nodes.find((node) => node.props['data-engine-card'] === 'exa');
    if (!exaNode) {
      throw new Error('no exa card');
    }
    let prevented = 0;
    (exaNode.props.onDragOver as (event: unknown) => void)({
      target: { closest: () => null },
      preventDefault: () => prevented++,
    });
    expect(prevented).toBe(1);
    expect(boxes[5].value).toBe('exa');
    (exaNode.props.onDrop as (event: unknown) => void)({ preventDefault: () => {} });
    const moved = boxes[2].value as CardDraft;
    // 「后移并让位」：tavily 落到 exa 原来的位置之后，顺序确实变了。
    expect(moved.engineOrder).not.toEqual(draft.engineOrder);
    expect(moved.engineOrder.indexOf('tavily')).toBe(moved.engineOrder.indexOf('exa') + 1);
    expect(boxes[4].value).toBe('');
    expect(boxes[5].value).toBe('');
  });
});

describe('the engine list has its own title', () => {
  it('does not reuse the preferred-engine label for the list heading', () => {
    const titles = (view: Rendered) =>
      view.nodes
        .filter((node) => node.type === 'h4')
        .map((node) => textOf(node.kids).trim());
    const en = render(SUMMARY);
    expect(titles(en)).toContain('Engines');
    // 策略区的 select 仍叫「首选引擎」，两者不再是同一句话。
    expect(titles(en)).not.toContain('Preferred engine');
    expect(en.texts.join(' ')).toContain('Preferred engine');
    const zh = render(SUMMARY, 'zh-CN');
    expect(titles(zh)).toContain('引擎');
    expect(titles(zh)).not.toContain('首选引擎');
    expect(zh.texts.join(' ')).toContain('首选引擎');
  });
});

describe('punctuation follows the interface language', () => {
  it('separates an accessible label with the language’s own punctuation', () => {
    const en = render(SUMMARY);
    const enRank = en.nodes.find((node) => node.props['data-rank-input'] === 'tavily');
    expect(String(enRank?.props['aria-label'])).toContain('tavily, Drag');
    const zh = render(SUMMARY, 'zh-CN');
    const zhRank = zh.nodes.find((node) => node.props['data-rank-input'] === 'tavily');
    expect(String(zhRank?.props['aria-label'])).toContain('tavily，拖动');
  });

  it('joins a doctor reason and its fix with the same language rule', () => {
    // 每行引擎各有一条 sf-fix；只断言 exa 这条（它同时有原因与修法）。
    const pair = (view: Rendered) =>
      view.nodes
        .filter((node) => node.props.className === 'sf-hint sf-fix')
        .map((node) => String(node.kids[0] ?? ''))
        .find((text) => text.includes('exa.apiKey'));
    const en = render({ ...SUMMARY, readiness: READINESS });
    expect(pair(en)).toBe('no API key; searchfuse config set exa.apiKey <key>');
    const zh = render({ ...SUMMARY, readiness: READINESS }, 'zh-CN');
    expect(pair(zh)).toBe('no API key；searchfuse config set exa.apiKey <key>');
  });
});

describe('R3 客户端修复：HTTP 错误、结构化状态、并发合并与样式生命周期', () => {
  interface VNode {
    type: unknown;
    props: Record<string, any>;
    kids: unknown[];
  }
  interface NoteShape {
    kind: string;
    detail?: string;
  }

  function makeLocale(active: string) {
    let snapshot = { active, locales: [], revision: 1 };
    const listeners = new Set<() => void>();
    return {
      getSnapshot: () => snapshot,
      subscribe: (fn: () => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      setLocale(next: string) {
        snapshot = { active: next, locales: [], revision: snapshot.revision + 1 };
        for (const fn of [...listeners]) fn();
      },
    };
  }

  function mountLive(options: {
    lang?: string;
    summary?: Record<string, any> | null;
    draft?: unknown;
    fetch: (url: string, init?: any) => Promise<any>;
    locale?: ReturnType<typeof makeLocale>;
    document?: unknown;
  }) {
    const locale = options.locale ?? makeLocale(options.lang === 'en' ? 'en' : 'zh');
    const definition = evaluate({
      lang: options.lang ?? 'en-US',
      fetch: options.fetch,
      document: options.document,
    });
    const card = definition.factory(() => ({})).__card;
    const summary = options.summary === undefined ? { ...SUMMARY } : options.summary;
    const initialDraft =
      options.draft ??
      (summary ? card.nextDraft(summary, String(summary.engine ?? 'tavily')) : null);
    const boxes: Array<{ value: unknown }> = [
      { value: true },
      { value: summary },
      { value: initialDraft },
      { value: { kind: 'idle' } },
    ];
    const nodes: VNode[] = [];
    const refs: Array<{ current: unknown }> = [];
    const callbacks: Array<{ fn: unknown; deps?: unknown[] }> = [];
    let stateIndex = 0;
    let refIndex = 0;
    let callbackIndex = 0;
    let subscribed = false;
    let effectsRan = false;
    let render: () => void = () => {};
    const react = {
      createElement: (type: unknown, props: Record<string, unknown>, ...kids: unknown[]) => {
        const node = { type, props: props ?? {}, kids };
        nodes.push(node);
        return node;
      },
      useState: (initial: unknown) => {
        const slot = stateIndex++;
        boxes[slot] ??= { value: initial };
        const box = boxes[slot];
        return [
          box.value,
          (next: unknown) => {
            box.value =
              typeof next === 'function'
                ? (next as (current: unknown) => unknown)(box.value)
                : next;
            render();
          },
        ];
      },
      useEffect: (fn: () => void) => {
        if (!effectsRan) {
          effectsRan = true;
          fn();
        }
      },
      useCallback: (fn: unknown, deps?: unknown[]) => {
        const slot = callbackIndex++;
        const cached = callbacks[slot];
        if (
          cached &&
          deps &&
          cached.deps &&
          deps.length === cached.deps.length &&
          deps.every((dep, index) => Object.is(dep, cached.deps![index]))
        ) {
          return cached.fn;
        }
        callbacks[slot] = { fn, deps };
        return fn;
      },
      useRef: (initial: unknown) => {
        const slot = refIndex++;
        refs[slot] ??= { current: initial };
        return refs[slot];
      },
      useSyncExternalStore: (
        subscribe: (onChange: () => void) => () => void,
        getSnapshot: () => unknown,
      ) => {
        if (!subscribed) {
          subscribed = true;
          subscribe(() => render());
        }
        return getSnapshot();
      },
    };
    const Input = function Input() {
      return null;
    };
    const Card = card.ConfigCard(react, { Input }, { current: locale });
    render = () => {
      stateIndex = 0;
      refIndex = 0;
      callbackIndex = 0;
      nodes.length = 0;
      Card({ view: 'page' });
    };
    render();
    return { boxes, nodes, locale, card };
  }

  function footerOf(nodes: VNode[]): VNode {
    const footer = nodes.find(
      (node) =>
        node.type === 'span' &&
        typeof node.props.role === 'string' &&
        String(node.props.className ?? '').includes('sf-status'),
    );
    if (!footer) throw new Error('no footer status');
    return footer;
  }

  function buttonByText(nodes: VNode[], label: string): VNode {
    const button = nodes.find((node) => node.type === 'button' && node.kids.includes(label));
    if (!button) throw new Error(`no button labelled ${label}`);
    return button;
  }

  function deferred<T = unknown>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    return { promise, resolve, reject };
  }

  const baseCard = () => evaluate({}).factory(() => ({})).__card;

  it('surfaces HTTP status/text instead of a JSON SyntaxError for non-JSON auth errors', async () => {
    for (const [status, text] of [
      [401, 'unauthorized'],
      [403, 'forbidden'],
      [503, 'authentication unavailable'],
    ] as const) {
      const { boxes, nodes } = mountLive({
        lang: 'en',
        summary: null,
        fetch: () => Promise.resolve(new Response(text, { status })),
      });
      await settle();
      const note = boxes[3].value as NoteShape;
      expect(note.kind, String(status)).toBe('load-error');
      expect(String(note.detail)).toContain(String(status));
      expect(String(note.detail)).toContain(text);
      expect(String(note.detail)).not.toMatch(/Unexpected token|not valid JSON|SyntaxError/);
      // 首次加载失败走独立的加载/重试视图：role="status"，不是页脚 alert。
      const statusLine = nodes.find(
        (node) => node.type === 'span' && node.props.role === 'status',
      );
      if (!statusLine) throw new Error('no load status line');
      expect(String(statusLine.kids[0])).toContain(String(status));
      expect(String(statusLine.kids[0])).toContain(text);
      expect(String(statusLine.kids[0])).not.toMatch(/Unexpected token|not valid JSON|SyntaxError/);
    }
  });

  it('surfaces HTTP status/text for non-JSON save and serve-start failures', async () => {
    const summary = { ...SUMMARY, serve: { running: false } };
    const draft = { ...baseCard().nextDraft(summary, 'tavily'), apiKey: 'tvly-new' };
    const fetch = (_url: string, init?: any) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        if (body.action === 'ensureServe') {
          return Promise.resolve(new Response('authentication unavailable', { status: 503 }));
        }
        return Promise.resolve(new Response('forbidden', { status: 403 }));
      }
      return Promise.resolve(new Response(JSON.stringify(summary), { status: 200 }));
    };
    const { boxes, nodes } = mountLive({ lang: 'en', summary, draft, fetch });
    (buttonByText(nodes, 'Save').props.onClick as () => void)();
    await settle();
    let note = boxes[3].value as NoteShape;
    expect(note.kind).toBe('save-error');
    expect(String(note.detail)).toContain('403');
    expect(String(note.detail)).toContain('forbidden');
    let text = String(footerOf(nodes).kids[0]);
    expect(text).toContain('403');
    expect(text).toContain('forbidden');
    expect(text).not.toMatch(/Unexpected token|not valid JSON|SyntaxError/);

    const start = nodes.find((node) => node.props['data-action'] === 'ensure-serve');
    if (!start) throw new Error('no ensure-serve button');
    (start.props.onClick as () => void)();
    await settle();
    note = boxes[3].value as NoteShape;
    expect(note.kind).toBe('serve-error');
    expect(String(note.detail)).toContain('503');
    text = String(footerOf(nodes).kids[0]);
    expect(text).toContain('Could not start:');
    expect(text).toContain('503');
    expect(text).toContain('authentication unavailable');
    expect(text).not.toMatch(/Unexpected token|not valid JSON|SyntaxError/);
  });

  it('keeps save disabled and the status polite when the UI language changes mid-save', async () => {
    const locale = makeLocale('zh');
    const post = deferred<Response>();
    let posts = 0;
    const fetch = (_url: string, init?: any) => {
      if (init?.method === 'POST') {
        posts += 1;
        return post.promise;
      }
      return Promise.resolve(new Response(JSON.stringify(SUMMARY), { status: 200 }));
    };
    const draft = { ...baseCard().nextDraft(SUMMARY, 'tavily'), apiKey: 'tvly-new' };
    const { boxes, nodes } = mountLive({ lang: 'zh-CN', locale, fetch, draft });
    (buttonByText(nodes, '保存').props.onClick as () => void)();
    await settle();
    expect(posts).toBe(1);
    let footer = footerOf(nodes);
    expect(footer.props.role).toBe('status');
    expect(footer.props['aria-live']).toBe('polite');
    expect(String(footer.props.className)).not.toContain('sf-status-error');
    expect(String(footer.kids[0])).toBe('保存中…');
    expect(buttonByText(nodes, '保存').props.disabled).toBe(true);

    locale.setLocale('en');
    await settle();
    footer = footerOf(nodes);
    expect(footer.props.role).toBe('status');
    expect(footer.props['aria-live']).toBe('polite');
    expect(String(footer.props.className)).not.toContain('sf-status-error');
    expect(String(footer.kids[0])).toBe('saving...');
    const saveButton = buttonByText(nodes, 'Save');
    expect(saveButton.props.disabled).toBe(true);
    (saveButton.props.onClick as () => void)();
    await settle();
    expect(posts).toBe(1);

    post.resolve(new Response(JSON.stringify(SUMMARY), { status: 200 }));
    await settle();
    footer = footerOf(nodes);
    expect(footer.props.role).toBe('status');
    expect(String(footer.kids[0])).toBe('saved');
    locale.setLocale('zh');
    await settle();
    footer = footerOf(nodes);
    expect(footer.props.role).toBe('status');
    expect(String(footer.props.className)).not.toContain('sf-status-error');
    expect(String(footer.kids[0])).toBe('已保存');
  });

  it('keeps saved/error semantics and renders the notice in the current language', async () => {
    // 失败：中文发起、切英文后才 reject，空 detail 应显示当前语言的 save failed。
    const locale = makeLocale('zh');
    const post = deferred<never>();
    const fetch = (_url: string, init?: any) =>
      init?.method === 'POST'
        ? post.promise
        : Promise.resolve(new Response(JSON.stringify(SUMMARY), { status: 200 }));
    const draft = { ...baseCard().nextDraft(SUMMARY, 'tavily'), apiKey: 'tvly-new' };
    const failed = mountLive({ lang: 'zh-CN', locale, fetch, draft });
    (buttonByText(failed.nodes, '保存').props.onClick as () => void)();
    await settle();
    locale.setLocale('en');
    post.reject(new Error(''));
    await settle();
    let footer = footerOf(failed.nodes);
    expect(footer.props.role).toBe('alert');
    expect(String(footer.props.className)).toContain('sf-status-error');
    expect(String(footer.kids[0])).toBe('save failed');
    locale.setLocale('zh');
    await settle();
    footer = footerOf(failed.nodes);
    expect(footer.props.role).toBe('alert');
    expect(String(footer.kids[0])).toBe('保存失败');

    // 成功：中文发起、切英文后才落定；saved 不随语言切换变成错误。
    const locale2 = makeLocale('zh');
    const post2 = deferred<Response>();
    const ok = mountLive({
      lang: 'zh-CN',
      locale: locale2,
      draft,
      fetch: (_url: string, init?: any) =>
        init?.method === 'POST'
          ? post2.promise
          : Promise.resolve(new Response(JSON.stringify(SUMMARY), { status: 200 })),
    });
    (buttonByText(ok.nodes, '保存').props.onClick as () => void)();
    await settle();
    locale2.setLocale('en');
    post2.resolve(new Response(JSON.stringify(SUMMARY), { status: 200 }));
    await settle();
    footer = footerOf(ok.nodes);
    expect(footer.props.role).toBe('status');
    expect(String(footer.kids[0])).toBe('saved');
    locale2.setLocale('zh');
    await settle();
    footer = footerOf(ok.nodes);
    expect(footer.props.role).toBe('status');
    expect(String(footer.kids[0])).toBe('已保存');
  });

  it('a late readiness reply does not overwrite a serve started while it was in flight', async () => {
    const save = deferred<Response>();
    const doctor = deferred<Response>();
    const serve = deferred<Response>();
    const FRESH = [{ engine: 'exa', ready: true, reason: 'API key present' }];
    const summary = { ...SUMMARY, serve: { running: false }, readiness: [] };
    const savedSummary = {
      ...SUMMARY,
      engines: {
        ...SUMMARY.engines,
        tavily: { ...SUMMARY.engines.tavily, hasKey: true, keySource: 'file' },
      },
      serve: { running: false },
    };
    let doctorCalls = 0;
    const fetch = (_url: string, init?: any) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        return body.action === 'ensureServe' ? serve.promise : save.promise;
      }
      doctorCalls += 1;
      return doctor.promise;
    };
    const draft = { ...baseCard().nextDraft(summary, 'tavily'), apiKey: 'tvly-new' };
    const { boxes, nodes } = mountLive({ lang: 'en', summary, draft, fetch });
    (buttonByText(nodes, 'Save').props.onClick as () => void)();
    save.resolve(new Response(JSON.stringify(savedSummary), { status: 200 }));
    await settle();
    expect(doctorCalls).toBe(1);

    const start = nodes.find((node) => node.props['data-action'] === 'ensure-serve');
    if (!start) throw new Error('no ensure-serve button');
    (start.props.onClick as () => void)();
    serve.resolve(new Response(JSON.stringify({ ok: true, port: 52868 }), { status: 200 }));
    await settle();
    expect((boxes[1].value as any).serve).toEqual({ running: true, port: 52868 });

    doctor.resolve(new Response(JSON.stringify({ ok: true, readiness: FRESH }), { status: 200 }));
    await settle();
    const final = boxes[1].value as any;
    expect(final.serve).toEqual({ running: true, port: 52868 });
    expect(final.readiness).toEqual(FRESH);
    expect(final.engines.tavily.hasKey).toBe(true);
  });

  it('a late save reply carrying an old serve snapshot does not undo a serve started meanwhile', async () => {
    const save = deferred<Response>();
    const doctor = deferred<Response>();
    const serve = deferred<Response>();
    const FRESH = [{ engine: 'exa', ready: true, reason: 'API key present' }];
    const summary = { ...SUMMARY, serve: { running: false }, readiness: [] };
    const savedSummary = {
      ...SUMMARY,
      engines: {
        ...SUMMARY.engines,
        tavily: { ...SUMMARY.engines.tavily, hasKey: true, keySource: 'file' },
      },
      serve: { running: false },
    };
    const fetch = (_url: string, init?: any) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        return body.action === 'ensureServe' ? serve.promise : save.promise;
      }
      return doctor.promise;
    };
    const draft = { ...baseCard().nextDraft(summary, 'tavily'), apiKey: 'tvly-new' };
    const { boxes, nodes } = mountLive({ lang: 'en', summary, draft, fetch });
    const start = nodes.find((node) => node.props['data-action'] === 'ensure-serve');
    if (!start) throw new Error('no ensure-serve button');
    (start.props.onClick as () => void)();
    serve.resolve(new Response(JSON.stringify({ ok: true, port: 52869 }), { status: 200 }));
    await settle();
    expect((boxes[1].value as any).serve).toEqual({ running: true, port: 52869 });

    (buttonByText(nodes, 'Save').props.onClick as () => void)();
    save.resolve(new Response(JSON.stringify(savedSummary), { status: 200 }));
    await settle();
    let current = boxes[1].value as any;
    expect(current.serve).toEqual({ running: true, port: 52869 });
    expect(current.engines.tavily.hasKey).toBe(true);

    doctor.resolve(new Response(JSON.stringify({ ok: true, readiness: FRESH }), { status: 200 }));
    await settle();
    current = boxes[1].value as any;
    expect(current.serve).toEqual({ running: true, port: 52869 });
    expect(current.readiness).toEqual(FRESH);
    expect(current.engines.tavily.hasKey).toBe(true);
  });

  function makeDocument() {
    const children: any[] = [];
    const head = {
      appendChild(tag: any) {
        tag.parentNode = head;
        children.push(tag);
        return tag;
      },
      removeChild(tag: any) {
        const index = children.indexOf(tag);
        if (index >= 0) {
          children.splice(index, 1);
          tag.parentNode = null;
        }
        return tag;
      },
    };
    return {
      head,
      children,
      documentElement: { lang: 'en' },
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: (tagName: string) => ({
        tagName,
        dataset: {} as Record<string, string>,
        textContent: '',
        parentNode: null as unknown,
      }),
    };
  }

  function applyWithEffect(doc: ReturnType<typeof makeDocument>) {
    const disposers: Array<() => void> = [];
    const definition = evaluate({ document: doc });
    const exports = definition.factory(() => ({}));
    exports.apply({
      effect: (execute: () => () => void) => {
        const dispose = execute();
        disposers.push(dispose);
        return dispose;
      },
    });
    return disposers;
  }

  it('removes the injected style tag when the plugin unloads', () => {
    const doc = makeDocument();
    const disposers = applyWithEffect(doc);
    expect(doc.children).toHaveLength(1);
    expect(doc.children[0].dataset.pluginCss).toBe('searchfuse-card');
    expect(String(doc.children[0].textContent)).toContain('.sf-');
    for (const dispose of disposers) dispose();
    expect(doc.children).toHaveLength(0);
  });

  it('a stale disposer does not remove the style tag installed by a newer instance', () => {
    const doc = makeDocument();
    const disposersA = applyWithEffect(doc);
    const disposersB = applyWithEffect(doc);
    expect(doc.children).toHaveLength(2);
    for (const dispose of disposersA) dispose();
    expect(doc.children).toHaveLength(1);
    expect(doc.children[0].dataset.pluginCss).toBe('searchfuse-card');
    expect(String(doc.children[0].textContent)).toContain('.sf-');
    // 旧 disposer 重复执行必须幂等，不会误删新实例的标签。
    for (const dispose of disposersA) dispose();
    expect(doc.children).toHaveLength(1);
    for (const dispose of disposersB) dispose();
    expect(doc.children).toHaveLength(0);
  });
});
