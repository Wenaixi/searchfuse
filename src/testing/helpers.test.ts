// listenOnSafePort 的契约：给测试桩服务的临时端口绝不能落在 undici 的
// forbidden port 上。最后一条用假 server 逼出「第一次分配到黑名单端口」的
// 分支，它是这个封装唯一可失败的可失败检验。
import { EventEmitter } from 'node:events';
import * as http from 'node:http';
import { describe, expect, it } from 'vitest';
import { listenOnSafePort, UNDICI_BAD_PORTS } from './helpers.ts';

describe('listenOnSafePort', () => {
  it('端口表覆盖 undici 规范里最容易撞上的几个值', () => {
    // 本机动态端口范围是 1024-59999，这个取值只抽规范里的代表项。
    for (const port of [2049, 3659, 4045, 4190, 5060, 5061, 6000, 6667, 10080]) {
      expect(UNDICI_BAD_PORTS.has(port), `missing forbidden port ${port}`).toBe(true);
    }
    expect(UNDICI_BAD_PORTS.has(54321)).toBe(false);
  });

  it('真实服务拿到安全端口，fetch 能打通', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    const port = await listenOnSafePort(server);
    try {
      expect(UNDICI_BAD_PORTS.has(port)).toBe(false);
      const response = await fetch(`http://127.0.0.1:${port}/`);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('ok');
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
    }
  });

  it('第一次分配到 forbidden port 时关闭并重试', async () => {
    // 假 server 忠实复刻 http.Server 被用到的三件事：listen 触发回调、
    // address 返回当前端口、close 触发回调。端口序列模拟系统第一次恰好
    // 分配 5060（SIP，在 undici 黑名单里）、第二次分配安全端口。
    // 删掉重试逻辑后这条会以 5060 解析并变红。
    const ports = [5060, 54321];
    const events = new EventEmitter();
    let current = 0;
    const fake = {
      listen: (_port: number, _host: string, callback: () => void) => {
        current = ports.shift() as number;
        queueMicrotask(callback);
        return fake;
      },
      address: () => ({ address: '127.0.0.1', family: 'IPv4', port: current }),
      close: (callback?: () => void) => {
        callback?.();
        return fake;
      },
      once: events.once.bind(events),
      off: events.off.bind(events),
    } as unknown as http.Server;

    await expect(listenOnSafePort(fake)).resolves.toBe(54321);
    expect(current).toBe(54321);
  });
});
