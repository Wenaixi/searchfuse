// assertLocalResolvedTarget 的 DNS 分支：allowPrivateNetwork 打开后，私有段
// 不再判，但云元数据地址必须继续拒绝。单独成文件是为了给 dns/promises 打桩
// 而不影响 fetchTarget.test.ts 的纯函数用例。
import * as dns from 'dns/promises';
import { describe, expect, it, vi } from 'vitest';
import { assertLocalResolvedTarget, resolveLocalTarget } from './fetchTarget.ts';

vi.mock('dns/promises', () => ({ lookup: vi.fn() }));

const lookup = vi.mocked(dns.lookup) as unknown as {
  mockResolvedValue(value: Array<{ address: string; family: number }>): void;
  mockRejectedValueOnce(error: Error): void;
};

describe('assertLocalResolvedTarget 的元数据防线', () => {
  it('开关打开时仍拒绝 DNS 解析出的元数据地址，普通内网地址放行', async () => {
    lookup.mockResolvedValue([{ address: '169.254.169.254', family: 4 }]);
    await expect(
      assertLocalResolvedTarget(new URL('http://meta.example/'), { allowPrivateNetwork: true }),
    ).rejects.toThrow(/元数据|metadata/i);

    // 开关的语义没有变窄：普通私有地址在打开时仍然放行。
    lookup.mockResolvedValue([{ address: '192.168.1.10', family: 4 }]);
    await expect(
      assertLocalResolvedTarget(new URL('http://intranet.example/'), { allowPrivateNetwork: true }),
    ).resolves.toBeUndefined();
  });

  it('DNS 预检失败时拒绝，不再放行连接', async () => {
    lookup.mockRejectedValueOnce(new Error('getaddrinfo ENOTFOUND'));
    await expect(
      assertLocalResolvedTarget(new URL('http://rebind.example/'), { allowPrivateNetwork: false }),
    ).rejects.toThrow(/无法解析|rebind\.example/);

    // 开关打开时普通私网地址仍返回已校验记录，供连接层钉定。
    lookup.mockResolvedValue([{ address: '192.168.1.10', family: 4 }]);
    await expect(
      resolveLocalTarget(new URL('http://intranet.example/'), { allowPrivateNetwork: true }),
    ).resolves.toEqual([{ address: '192.168.1.10', family: 4 }]);
    lookup.mockResolvedValue([{ address: '169.254.169.254', family: 4 }]);
    await expect(
      resolveLocalTarget(new URL('http://meta.example/'), { allowPrivateNetwork: true }),
    ).rejects.toThrow(/元数据|metadata/i);
  });

  it('DNS 返回空记录时同样拒绝', async () => {
    lookup.mockResolvedValue([]);
    await expect(
      resolveLocalTarget(new URL('http://empty.example/'), { allowPrivateNetwork: false }),
    ).rejects.toThrow(/无法解析|empty\.example/);
  });
});
