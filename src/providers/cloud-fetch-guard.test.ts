// 云端抓页门禁薄壳的行为测试。这里只测门禁本身：真实请求的语义由
// firecrawl.test.ts 与 keenable.test.ts 覆盖，不在这里重复。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLOUD_TARGET_POLICY,
  assertCloudFetchTarget,
  assertCloudResolvedTarget,
  assertCloudTarget,
  isPrivateAddress,
} from './cloud-fetch-guard.ts';

// 域名预检要查 DNS：打桩让「解析到私有段」「解析到公网」「解析失败」三种情形
// 都能离线复现。字面 IP 的用例不会走到这个桩。
const { lookupMock } = vi.hoisted(() => ({ lookupMock: vi.fn() }));
vi.mock('dns/promises', () => ({ lookup: lookupMock }));

beforeEach(() => {
  lookupMock.mockReset();
});

describe('云端抓页门禁', () => {
  // 凭据检查必须下沉到 assertCloudFetchTarget 自己，不能靠调用方先走
  // normalizeFetchUrl。这里刻意把 allowPrivateNetwork 打开：私有网段分支被
  // 短路后，若凭据仍被拒，拒绝理由只能来自这道凭据门。
  it('URL 内嵌凭据即使放行私有网段也被拒', () => {
    const url = new URL('https://u:p@example.com/');
    expect(() => assertCloudFetchTarget(url, true)).toThrow(/credentials|凭据/i);
  });

  it('私有目标恒被拒：兼容入口的 allowPrivateNetwork 入参被忽略', () => {
    expect(() => assertCloudFetchTarget(new URL('http://127.0.0.1:8080/'), false)).toThrow(
      /private|私有|reserved/i,
    );
    // 云端永远够不到内网：调用方传 true 也不该把开关透传给共享判据。
    expect(() => assertCloudFetchTarget(new URL('http://127.0.0.1:8080/'), true)).toThrow(
      /private|私有|reserved/i,
    );
  });

  it('公网目标无论是否放行都通过', () => {
    expect(() => assertCloudFetchTarget(new URL('https://example.com/'), false)).not.toThrow();
  });

  it('云端同步门拒绝受限主机名尾点变体', () => {
    for (const url of [
      'http://foo.internal./',
      'http://metadata.google.internal./',
      'http://localhost./',
      'http://foo.local./',
      'http://foo.localhost./',
    ]) {
      expect(() => assertCloudTarget(url, CLOUD_TARGET_POLICY), url).toThrow(
        /受限|元数据|metadata|私有|凭据|blocked|拒绝/i,
      );
      expect(
        () => assertCloudTarget(url.replace('./', '/'), CLOUD_TARGET_POLICY),
        url,
      ).toThrow(/受限|元数据|metadata|私有|凭据|blocked|拒绝/i);
    }
    const normalized = assertCloudTarget('http://example.com./', CLOUD_TARGET_POLICY);
    expect(normalized.href).toBe('http://example.com/');
  });

  it('拒绝内嵌凭据并返回解析后的 URL', () => {
    expect(() => assertCloudTarget('https://u:p@example.com/', { allowPrivateNetwork: true })).toThrow(
      /credentials|凭据/i,
    );
    expect(assertCloudTarget('https://example.com/', { allowPrivateNetwork: true }).hostname).toBe(
      'example.com',
    );
  });
});

// assertCloudTarget 是云端目标的唯一入口：一次调用要同时做完协议、凭据、
// 私有网段三判。下面这几条都在「只调一次」的前提下断言，任何一条绿不了，
// 就说明还留着必须配合两步舞才能拦住目标的 fail-open 路径。
describe('assertCloudTarget 单次调用即三判齐备', () => {
  it('私有目标在未放行时单次调用即被拒', () => {
    expect(() => assertCloudTarget('http://192.168.1.1/', { allowPrivateNetwork: false })).toThrow(
      /private|私有|reserved|保留/i,
    );
  });

  it('URL 内嵌凭据单次调用即被拒', () => {
    expect(() =>
      assertCloudTarget('https://u:p@example.com/', { allowPrivateNetwork: false }),
    ).toThrow(/credentials|凭据/i);
  });

  it('放行私有网段时私有目标不抛', () => {
    expect(() =>
      assertCloudTarget('http://192.168.1.1/', { allowPrivateNetwork: true }),
    ).not.toThrow();
  });

  it('协议白名单单次调用即生效（用 hostname 非空的非 http 协议）', () => {
    expect(() =>
      assertCloudTarget('ftp://example.com/', { allowPrivateNetwork: true }),
    ).toThrow(/http|protocol|协议/i);
  });

  it('公网目标单次调用即通过并返回解析后的 URL', () => {
    expect(assertCloudTarget('https://example.com/', { allowPrivateNetwork: false }).hostname).toBe(
      'example.com',
    );
  });
});

describe('assertCloudResolvedTarget：主机名先本地解析再交给云端', () => {
  it('解析到私有段的主机名被拒，公网地址放行', async () => {
    lookupMock.mockResolvedValueOnce([{ address: '10.0.0.5', family: 4 }]);
    await expect(assertCloudResolvedTarget(new URL('http://wiki.corp.example/'))).rejects.toThrow(
      /私有|private|reserved/i,
    );

    lookupMock.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);
    await expect(
      assertCloudResolvedTarget(new URL('https://example.com/')),
    ).resolves.toBeUndefined();
  });

  it('解析失败或空记录时 fail-closed', async () => {
    lookupMock.mockRejectedValueOnce(new Error('getaddrinfo ENOTFOUND'));
    await expect(assertCloudResolvedTarget(new URL('http://nope.example/'))).rejects.toThrow(
      /无法解析|nope\.example/,
    );

    lookupMock.mockResolvedValueOnce([]);
    await expect(assertCloudResolvedTarget(new URL('http://empty.example/'))).rejects.toThrow(
      /无法解析/,
    );
  });

  it('字面 IP 不查 DNS，私有字面量仍被同步判据拦住', async () => {
    // 单独调用这个函数也必须是一道完整的门：它内部先跑同步判据，
    // 而不是要求调用方记得先调 assertCloudTarget。
    await expect(assertCloudResolvedTarget(new URL('http://10.0.0.5/'))).rejects.toThrow(
      /私有|private|reserved/i,
    );
    expect(lookupMock).not.toHaveBeenCalled();
  });

  it('fake-IP 占位段不算私有：代理部署下主机名照常放行', async () => {
    lookupMock.mockResolvedValueOnce([{ address: '198.18.0.7', family: 4 }]);
    await expect(
      assertCloudResolvedTarget(new URL('https://example.com/')),
    ).resolves.toBeUndefined();
  });
});

describe('isPrivateAddress 保持 fail-closed 语义', () => {
  // 认不出的输入一律视为不可信：这是 deny 名单的保守方向。若误改成
  // isPrivateHostname 的别名，'example.com' 会变成 false，方向就反了。
  it('认不出的输入按不可信处理', () => {
    for (const input of ['example.com', 'not-an-ip', '', '   ']) {
      expect(isPrivateAddress(input), input).toBe(true);
    }
  });

  it('公网 IP 放行，私有与保留网段拦截', () => {
    expect(isPrivateAddress('8.8.8.8')).toBe(false);
    expect(isPrivateAddress('127.0.0.1')).toBe(true);
    expect(isPrivateAddress('10.0.0.1')).toBe(true);
    expect(isPrivateAddress('240.1.2.3')).toBe(true);
    expect(isPrivateAddress('::1')).toBe(true);
  });
});
