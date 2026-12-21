// Drift guard: the example envelopes in the output-schema reference must have
// the exact structure a real RunSearchResult produces. When the shape changes,
// this fails until the doc is updated to match, so the reference cannot rot.
import * as fs from 'fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runSearch } from './search.ts';
import { cleanupTempDirs, fakeEngine, SPAWNS_FAKE_CLI } from './testing/helpers.ts';

// The two envelope tests spawn a fake agy CLI, which does not run on Windows;
// see SPAWNS_FAKE_CLI. The doc-shape test below reads only the reference file
// and runs everywhere.
const itSpawn = it.runIf(SPAWNS_FAKE_CLI);

const DOC_URL = new URL('../skills/searchfuse/references/output-schema.md', import.meta.url);

/** Every ```json fenced block in the document, parsed. */
function jsonBlocks(markdown: string): unknown[] {
  const blocks: unknown[] = [];
  const fence = /```json\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = fence.exec(markdown)) !== null) {
    blocks.push(JSON.parse(match[1]));
  }
  return blocks;
}

/** The full-envelope examples, keyed by chain 或 fused（两者 mode 都是 search）。 */
function envelopes(markdown: string): Record<string, unknown> {
  const byKind: Record<string, unknown> = {};
  for (const block of jsonBlocks(markdown)) {
    if (block && typeof block === 'object' && 'mode' in block) {
      const first = (block as { results?: Array<{ items?: unknown[] }> }).results?.[0];
      const isFused =
        Array.isArray(first?.items) &&
        first.items.some(
          (item) => item !== null && typeof item === 'object' && 'foundIn' in item,
        );
      byKind[isFused ? 'fused' : 'chain'] = block;
    }
  }
  return byKind;
}

/**
 * Structural fingerprint: an object becomes its sorted [key, shape] pairs, an
 * array the shape of its first element, everything else its type. Two values
 * with the same fingerprint have the same shape regardless of their contents.
 */
function shapeOf(value: unknown): unknown {
  if (Array.isArray(value)) {
    return ['[]', value.length > 0 ? shapeOf(value[0]) : 'empty'];
  }
  if (value !== null && typeof value === 'object') {
    return Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => [key, shapeOf((value as Record<string, unknown>)[key])]);
  }
  return value === null ? 'null' : typeof value;
}

describe('output-schema reference stays in step with RunSearchResult', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    cleanupTempDirs();
  });

  const doc = envelopes(fs.readFileSync(DOC_URL, 'utf-8'));
  const BARE: NodeJS.ProcessEnv = { PATH: '/nonexistent' };

  it('documents both chain and fused search envelopes', () => {
    expect(Object.keys(doc).sort()).toEqual(['chain', 'fused']);
  });

  itSpawn('search envelope matches a real run', async () => {
    const bin = fakeEngine({
      name: 'agy',
      stdout: JSON.stringify({
        status: 'SUCCESS',
        structured_output: {
          summary: 's',
          items: [
            { title: 't', url: 'https://e/x', snippet: 'sn', source: 'e', published_at: '2026' },
          ],
          uncertainty: [],
        },
      }),
    });
    const real = await runSearch({
      query: 'anything',
      // 这条钉住链式示例：单个 engine、attempts 有一条记录、条目不带 foundIn。
      // 融合示例由下面的跨平台用例与真实 rrf 运行单独比对。
      config: {
        engine: 'antigravity-cli',
        aggregate: { mode: 'chain' },
        engines: { 'antigravity-cli': { bin } },
      },
      env: BARE,
      timeoutMs: 20_000,
    });
    expect(shapeOf(real)).toEqual(shapeOf(doc.chain));
  }, 30_000);

  it('documents a fused search envelope that matches a real rrf run', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown) => {
        if (String(url).includes('firecrawl')) {
          return new Response(JSON.stringify({ error: 'out of credits', reason: 'credits' }), {
            status: 402,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            results: [{ title: 'A', url: 'https://a.example.com/p', highlights: ['h'] }],
            costDollars: { total: 0.007 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );
    const real = await runSearch({
      query: 'anything',
      config: {
        aggregate: { mode: 'rrf' },
        engines: {
          exa: { apiKey: 'exa-key' },
          firecrawl: {},
          keenable: { enabled: false },
          anysearch: { enabled: false },
          youcom: { enabled: false },
          'antigravity-cli': { enabled: false },
          tavily: { enabled: false },
        },
      },
      env: BARE,
      timeoutMs: 20_000,
    });
    expect(shapeOf(real)).toEqual(shapeOf(doc.fused));
  }, 30_000);
});
