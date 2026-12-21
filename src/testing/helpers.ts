// Shared test scaffolding. Every suite needs the same three things: a throwaway
// HOME, a PATH holding fake engine binaries, and a temp config path. These were
// copied into each test file, so a fix to one copy left the others behind.
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { expect } from 'vitest';

export const IS_WINDOWS = process.platform === 'win32';

/**
 * Whether this platform can run the suites that spawn a fake engine CLI.
 *
 * modsearch runs engine binaries with `spawn(bin, args)` and no shell, a
 * deliberate security choice. On Windows only a real `.exe` is a runnable image
 * by path: Node refuses to spawn a `.cmd`/`.bat` without `shell: true`
 * (CVE-2024-27980), and a POSIX shell script is not executable there. `fakeEngine`
 * therefore emits a shell script that runs only on Unix, so the suites that spawn
 * it are gated on this flag and skipped on Windows. The in-process HTTP engines
 * (local, tavily, exa, firecrawl) and every pure-logic test still run on all
 * platforms.
 */
export const SPAWNS_FAKE_CLI = !IS_WINDOWS;

/**
 * Assert a file's POSIX permission bits. A no-op on Windows, which controls file
 * access through ACLs rather than rwx bits, so `stat.mode` never reflects a
 * chmod there and `fs.chmod` only toggles the read-only flag.
 */
export function expectPosixMode(filePath: string, mode: number): void {
  if (IS_WINDOWS) {
    return;
  }
  expect(fs.statSync(filePath).mode & 0o777).toBe(mode);
}

const created: string[] = [];

export function tempDir(prefix = 'modsearch-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  created.push(dir);
  return dir;
}

export function cleanupTempDirs(): void {
  while (created.length > 0) {
    fs.rmSync(created.pop() as string, { recursive: true, force: true });
  }
}

export function tempConfigPath(): string {
  return path.join(tempDir('modsearch-config-'), 'config.json');
}

/** A PATH holding the named fake binaries, so tests never see the real ones. */
export function envWithBinaries(...binaries: string[]): NodeJS.ProcessEnv {
  const dir = tempDir('modsearch-bin-');
  for (const name of binaries) {
    const file = IS_WINDOWS && path.extname(name) === '' ? `${name}.exe` : name;
    fs.writeFileSync(path.join(dir, file), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  return { PATH: dir };
}

/** Nothing installed, no keys: the machine a new user starts on. */
export const BARE_ENV: NodeJS.ProcessEnv = { PATH: '/nonexistent' };

/**
 * A fake engine binary that prints `stdout` and exits with `code`. It is a POSIX
 * shell script, so it only runs on Unix. Suites that spawn it must be gated on
 * SPAWNS_FAKE_CLI, which explains why a cross-platform fake is not possible under
 * modsearch's no-shell spawn.
 */
export function fakeEngine(options: {
  name?: string;
  stdout?: string;
  stderr?: string;
  code?: number;
  lingerSeconds?: number;
  /** Sleep this long before printing, to model a slow engine (timing tests). */
  delaySeconds?: number;
}): string {
  const dir = tempDir('modsearch-engine-');
  const bin = path.join(dir, options.name ?? 'fake-engine');
  const lines = ['#!/bin/sh'];
  if (options.delaySeconds) {
    lines.push(`sleep ${options.delaySeconds}`);
  }
  if (options.stdout !== undefined) {
    lines.push(`cat <<'ENGINE_EOF'\n${options.stdout}\nENGINE_EOF`);
  }
  if (options.stderr !== undefined) {
    lines.push(`cat >&2 <<'ENGINE_ERR_EOF'\n${options.stderr}\nENGINE_ERR_EOF`);
  }
  if (options.lingerSeconds) {
    // Inherits stdout, which is how agy's language server keeps the pipe open.
    lines.push(`sleep ${options.lingerSeconds} &`);
  }
  lines.push(`exit ${options.code ?? 0}`);
  fs.writeFileSync(bin, `${lines.join('\n')}\n`, { mode: 0o755 });
  return bin;
}

/** Restore an env var to its prior value, deleting it when it was unset. */
function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

/**
 * Point the home directory at a throwaway dir for the duration of a test.
 * `os.homedir()` reads HOME on POSIX and USERPROFILE on Windows, so redirect
 * both for a test home that holds on every platform.
 */
export function withTempHome(): { home: string; restore: () => void } {
  const home = tempDir('modsearch-home-');
  const realHome = process.env.HOME;
  const realUserProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  return {
    home,
    restore: () => {
      restoreEnv('HOME', realHome);
      restoreEnv('USERPROFILE', realUserProfile);
    },
  };
}

/**
 * Ports undici's fetch refuses to connect to, copied verbatim from
 * node_modules/undici/lib/web/fetch/constants.js (undici 8.13.1, `badPorts`).
 * The spec behind it: https://fetch.spec.whatwg.org/#block-bad-port
 *
 * It is a copy rather than an import on purpose: constants.js is an internal
 * file with no export entry, so importing it would tie the test scaffolding to
 * undici's private layout and break silently on upgrade. Keep it in sync by
 * hand when bumping undici.
 */
export const UNDICI_BAD_PORTS: ReadonlySet<number> = new Set(
  [
    '1', '7', '9', '11', '13', '15', '17', '19', '20', '21', '22', '23', '25', '37', '42', '43', '53',
    '69', '77', '79', '87', '95', '101', '102', '103', '104', '109', '110', '111', '113', '115',
    '117', '119', '123', '135', '137', '139', '143', '161', '179', '389', '427', '465', '512', '513',
    '514', '515', '526', '530', '531', '532', '540', '548', '554', '556', '563', '587', '601', '636',
    '989', '990', '993', '995', '1719', '1720', '1723', '2049', '3659', '4045', '4190', '5060',
    '5061', '6000', '6566', '6665', '6666', '6667', '6668', '6669', '6679', '6697', '10080',
  ].map(Number),
);

/**
 * Listen on 127.0.0.1 with an OS-assigned ephemeral port, retrying until the
 * port is not one undici's fetch refuses.
 *
 * `listen(0)` picks from the OS ephemeral range. On Windows that range is
 * 1024-59999 (netsh int ipv4 show dynamicport tcp), which intersects the
 * undici list above (2049, 3659, 4045, 4190, 5060, 5061, 6000). A stub server
 * landing on one of those makes every fetch against it fail with
 * `fetch failed; cause: bad port` -- randomly, roughly once per tens of
 * thousands of listeners, and with no hint that the port is the culprit.
 * Closing and re-listening is cheap and makes the stub deterministic.
 *
 * Resolves with the bound port; rejects if listening itself fails.
 */
export function listenOnSafePort(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once('error', onError);
    const attempt = (): void => {
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        const port = address && typeof address === 'object' ? address.port : 0;
        if (UNDICI_BAD_PORTS.has(port)) {
          // 关掉再重试：同一个 server 对象可以重新 listen，端口会重新分配。
          server.close(() => attempt());
          return;
        }
        server.off('error', onError);
        resolve(port);
      });
    };
    attempt();
  });
}

/**
 * A throwaway HTTP server on loopback that serves one page, so a fetch test can
 * exercise the real local engine without going online. Bind is 127.0.0.1, so the
 * caller must allow the private network on the fetch (allowPrivateNetwork).
 */
export async function startLocalPage(
  html: string,
  contentType = 'text/html; charset=utf-8',
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': contentType });
    res.end(html);
  });
  const port = await listenOnSafePort(server);
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

/** A signed-in Grok Build: the binary on PATH plus its auth file under HOME. */
export function withSignedInGrok(): { env: NodeJS.ProcessEnv; restore: () => void } {
  const { home, restore } = withTempHome();
  fs.mkdirSync(path.join(home, '.grok'), { recursive: true });
  fs.writeFileSync(path.join(home, '.grok', 'auth.json'), '{}');
  return { env: envWithBinaries('agy', 'grok'), restore };
}
