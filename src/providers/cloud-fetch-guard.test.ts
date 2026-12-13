// 云端抓页门禁薄壳的行为测试。这里只测门禁本身：真实请求的语义由
// firecrawl.test.ts 与 keenable.test.ts 覆盖，不在这里重复。
import { describe, expect, it } from 'vitest';
import { assertCloudFetchTarget, assertCloudTarget, isPrivateAddress } from './cloud-fetch-guard.ts';

describe('云端抓页门禁', () => {
  // 凭据检查必须下沉到 assertCloudFetchTarget 自己，不能靠调用方先走
  // normalizeFetchUrl。这里刻意把 allowPrivateNetwork 打开：私有网段分支被
  // 短路后，若凭据仍被拒，拒绝理由只能来自这道凭据门。
  it('URL 内嵌凭据即使放行私有网段也被拒', () => {
    const url = new URL('https://u:p@example.com/');
    expect(() => assertCloudFetchTarget(url, true)).toThrow(/credentials|凭据/i);
  });

  it('私有目标未放行时被拒，放行后通过', () => {
    expect(() => assertCloudFetchTarget(new URL('http://127.0.0.1:8080/'), false)).toThrow(
      /private|私有|reserved/i,
    );
    expect(() => assertCloudFetchTarget(new URL('http://127.0.0.1:8080/'), true)).not.toThrow();
  });

  it('公网目标无论是否放行都通过', () => {
    expect(() => assertCloudFetchTarget(new URL('https://example.com/'), false)).not.toThrow();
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
