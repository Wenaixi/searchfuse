// 默认 MCP 集合与合并规则有两份实现：
// - `src/config.ts` 的 `effectiveMcp`：CLI 的 mcp 命令与 doctor 用；
// - `dsh/index.ts` 的 `mergeMcpServers`：插件的注册与设置卡片用。
//
// dsh 侧受 tsconfig.dsh.json 管辖，不能 import src/，所以只能各存一份。这份
// parity 测试对同一组 fixture 断言两边输出相等，任何一边改规则都会在这里红。
//
// 导入的是 tsc 产物 `dsh/index.js`（`pnpm build` 会生成它，与 dshPlugin.test.ts
// 同一取法）。用 URL 变量而不是字面量，是为了不让主 tsconfig 顺着依赖把
// dsh/index.ts 拉进这次类型检查。
import { describe, expect, it } from 'vitest';
import { effectiveMcp, type ModsearchConfig } from './config.ts';

const dshEntry = new URL('../dsh/index.js', import.meta.url).href;
const plugin = (await import(dshEntry)) as {
  __config: {
    mergeMcpServers: (config: Record<string, unknown>) => Record<string, unknown>;
  };
};

const fixtures: Array<[string, Record<string, unknown>]> = [
  ['空配置：只有默认集合', {}],
  ['默认 server 被显式打开', { mcp: { context7: { enabled: true } } }],
  ['用户端点整体替换默认 url', { mcp: { context7: { url: 'https://own.example/mcp' } } }],
  ['只写一部分字段时其余字段仍取默认', { mcp: { grep: { proxy: 'http://127.0.0.1:7890' } } }],
  ['默认 server 被关闭后从结果里消失', { mcp: { grep: { enabled: false } } }],
  ['用户自加的 server 被保留', { mcp: { myServer: { transport: 'stdio', command: 'my-mcp' } } }],
  ['用户自加但关闭的 server 被剔除', { mcp: { myServer: { enabled: false, url: 'https://x' } } }],
  ['非对象的 mcp 段被忽略', { mcp: 'nope' }],
  ['非对象的 server 条目被忽略', { mcp: { broken: 42 } }],
  ['一个默认关闭、另一个被覆盖', { mcp: { context7: { enabled: false }, grep: { url: 'https://g.example' } } }],
];

describe('MCP 默认集合的 parity', () => {
  it.each(fixtures)('%s', (_name, fixture) => {
    expect(plugin.__config.mergeMcpServers(fixture)).toEqual(
      effectiveMcp(fixture as ModsearchConfig),
    );
  });
});
