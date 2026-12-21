// serve-token 的并发独占创建与权限收敛回归。
// 两个独立 Node 进程在同一绝对时刻调用真实 ensureServeToken：每个返回值都必须
// 等于最终落盘内容，且都是 64 位 hex。临时 HOME 每轮独立，不触碰真实 ~/.searchfuse。
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';
import { describe, expect, it } from 'vitest';
import { ensureServeToken } from './serve.ts';
import { IS_WINDOWS, expectPosixMode, withTempHome } from './testing/helpers.ts';

const workerCode = [
  "const mod = await import(process.env.WORKER_SERVE_URL);",
  'const wait = Number(process.env.WORKER_AT) - Date.now();',
  'if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));',
  'const token = mod.ensureServeToken();',
  'process.stdout.write(JSON.stringify({ token }));',
].join('\n');

function runWorker(env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '--eval', workerCode], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => {
      out += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      err += String(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`token worker exited ${code}: ${err.slice(0, 500)}`));
        return;
      }
      try {
        resolve((JSON.parse(out) as { token: string }).token);
      } catch {
        reject(new Error(`token worker output unreadable: ${out} / ${err.slice(0, 300)}`));
      }
    });
  });
}

describe('ensureServeToken 原子签发', () => {
  it('两个进程同刻签发缺失或空文件的 token，返回值全等且等于落盘真值', async () => {
    // Node 原生类型剥离不支持 serve.ts 传递依赖里的参数属性；用仓库已装的
    // Vite 把真实 src/serve.ts 临时打包成独立 ESM 供子进程加载，产物放仓库内
    // 临时目录（便于解析 undici 等依赖）并在结束后清理。
    const bundleDir = fs.mkdtempSync(path.join(process.cwd(), '.sf-token-worker-'));
    try {
      await build({
        configFile: false,
        logLevel: 'silent',
        build: {
          ssr: fileURLToPath(new URL('./serve.ts', import.meta.url)),
          outDir: bundleDir,
          emptyOutDir: false,
          minify: false,
          rollupOptions: { output: { entryFileNames: 'serve-worker.mjs', format: 'es' } },
        },
      });
      const serveUrl = pathToFileURL(path.join(bundleDir, 'serve-worker.mjs')).href;
      for (const preseed of [false, true]) {
        for (let round = 0; round < 10; round += 1) {
          const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-token-race-'));
          try {
            const file = path.join(home, '.searchfuse', 'serve-token');
            if (preseed) {
              fs.mkdirSync(path.dirname(file), { recursive: true });
              fs.writeFileSync(file, '');
            }
            const env = {
              HOME: home,
              USERPROFILE: home,
              WORKER_SERVE_URL: serveUrl,
              WORKER_AT: String(Date.now() + 500),
            };
            const [a, b] = await Promise.all([runWorker(env), runWorker(env)]);
            expect(a, `round=${round} preseed=${preseed}`).toMatch(/^[0-9a-f]{64}$/);
            expect(a, `round=${round} preseed=${preseed}`).toBe(b);
            const onDisk = fs.readFileSync(file, 'utf-8').trim();
            expect(onDisk, `round=${round} preseed=${preseed}`).toMatch(/^[0-9a-f]{64}$/);
            expect(a, `round=${round} preseed=${preseed}`).toBe(onDisk);
          } finally {
            fs.rmSync(home, { recursive: true, force: true });
          }
        }
      }
    } finally {
      fs.rmSync(bundleDir, { recursive: true, force: true });
    }
  }, 90_000);

  it.skipIf(IS_WINDOWS)('replaces a wide-permission empty token file with a fresh 0600 file', () => {
    const { restore } = withTempHome();
    try {
      const file = path.join(process.env.HOME!, '.searchfuse', 'serve-token');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '');
      fs.chmodSync(file, 0o666);
      const token = ensureServeToken();
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      expect(fs.readFileSync(file, 'utf-8').trim()).toBe(token);
      expectPosixMode(file, 0o600);
    } finally {
      restore();
    }
  });

  it('keeps an existing non-empty token unchanged and returns it', () => {
    const { restore } = withTempHome();
    try {
      const file = path.join(process.env.HOME!, '.searchfuse', 'serve-token');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'existing-token-value\n');
      expect(ensureServeToken()).toBe('existing-token-value');
      expect(fs.readFileSync(file, 'utf-8')).toBe('existing-token-value\n');
    } finally {
      restore();
    }
  });
});
