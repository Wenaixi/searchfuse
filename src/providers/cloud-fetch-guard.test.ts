// 云端抓页门禁薄壳的行为测试。这里只测门禁本身：真实请求的语义由
// firecrawl.test.ts 与 keenable.test.ts 覆盖，不在这里重复。
import { describe, expect, it } from 'vitest';
import { assertCloudFetchTarget, isPrivateAddress, normalizeFetchUrl } from './cloud-fetch-guard.ts';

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

  it('normalizeFetchUrl 拒绝内嵌凭据并返回解析后的 URL', () => {
    expect(() => normalizeFetchUrl('https://u:p@example.com/')).toThrow(/credentials|凭据/i);
    expect(normalizeFetchUrl('https://example.com/').hostname).toBe('example.com');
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
