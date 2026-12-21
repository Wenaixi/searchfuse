import * as fs from 'fs';
import * as path from 'path';

/** Is this binary runnable from here? Accepts a bare name or a full path. */
export function commandOnPath(
  bin: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  // Windows 同时接受反斜杠与正斜杠：JSON 配置里写 C:/tools/agy.exe 是最自然
  // 的写法，而只认 path.sep（win32 上是反斜杠）会把它当成裸命令名去 PATH 里
  // 找，必然找不到，引擎被静默排除。子进程本身完全能启动这种路径。
  const looksLikePath = platform === 'win32' ? /[\\/]/.test(bin) : bin.includes('/');
  if (looksLikePath) {
    // existsSync 就够了：Windows 自己接受正斜杠。
    return fs.existsSync(bin);
  }
  // Windows command lookup resolves a bare `agy` to the native `agy.exe`.
  // Check only the executable format our shell-free spawn boundary can run:
  // accepting PATHEXT's .cmd or .bat entries here would advertise a command
  // that the spawn wrapper intentionally refuses without a shell.
  const candidates =
    platform === 'win32' && path.extname(bin) === '' ? [`${bin}.exe`] : [bin];
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir) {
      continue;
    }
    for (const candidate of candidates) {
      try {
        fs.accessSync(path.join(dir, candidate), fs.constants.X_OK);
        return true;
      } catch {
        // keep looking
      }
    }
  }
  return false;
}
