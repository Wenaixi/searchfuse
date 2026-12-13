// 抓取目标判据的唯一模块测试。这里只测判据本身；真正发请求的行为由
// native-fetch.test.ts 与两个云端 provider 测试覆盖，避免重复测试网络层。
import { describe, expect, it } from 'vitest';
import { assertFetchTarget, isPrivateHostname } from './fetchTarget.ts';

describe('fetchTarget 判据', () => {
  // 凭据拒绝：云端与本地都必须拒——这条原先是 native 缺的。
  it('拒绝 URL 内嵌凭据', () => {
    expect(() =>
      assertFetchTarget('https://u:p@example.com/', { allowPrivateNetwork: false }),
    ).toThrow(/credentials|凭据/i);
  });

  // 240.0.0.0/4 原本只在云端表里有，合并后本地也必须认它。
  it('240/4 保留段判为私有', () => {
    expect(isPrivateHostname('240.1.2.3')).toBe(true);
  });

  // 协议白名单。这里刻意用 hostname 非空的非 http 协议：`file:///etc/passwd`
  // 的 hostname 是空串，会被「受限主机名」那条先拦住，协议门即使删掉测试也
  // 照样绿，属假绿。ftp 的 hostname 是 example.com，拒绝理由只可能来自协议。
  it('拒绝非 http/https', () => {
    expect(() =>
      assertFetchTarget('ftp://example.com/', { allowPrivateNetwork: true }),
    ).toThrow(/http|protocol|协议/i);
  });

  // allowPrivateNetwork 放行
  it('放行开关打开时私有地址不抛', () => {
    expect(() =>
      assertFetchTarget('http://192.168.1.1/', { allowPrivateNetwork: true }),
    ).not.toThrow();
  });

  // 两份表的并集：云端独有的 240/4、198.18/15 与 native 独有的
  // 192.0.0.0/24、224.0.0.0/3、2001:db8::/32 必须同时生效，
  // 否则合并时丢掉任何一边都不会被发现。
  it('两份网段表合并后各自独有的段都被覆盖', () => {
    for (const address of [
      '240.1.2.3', // 仅云端表
      '198.18.0.1', // 云端与 native 都有
      '192.0.0.1', // 仅 native 表（192.0.0.0/24）
      '224.0.0.1', // 仅 native 表（224.0.0.0/3）
      '10.0.0.1', // 两表共有
      '127.0.0.1', // 两表共有
      '0.1.2.3', // 两表共有（0.0.0.0/8）
      '100.64.0.1', // 两表共有（CGNAT）
      '169.254.0.1', // 两表共有（链路本地）
      '172.16.0.1', // 两表共有
      '192.168.1.1', // 两表共有
    ]) {
      expect(isPrivateHostname(address), address).toBe(true);
    }
    for (const address of [
      '::1', // 两表共有
      '2001:db8::1', // 仅 native 表
      'fc00::1', // 两表共有
      'fe80::1', // 两表共有
      'ff00::1', // 仅 native 表
    ]) {
      expect(isPrivateHostname(address), address).toBe(true);
    }
    // 公网地址必须放行，否则判据会退化成「一律拦」。
    expect(isPrivateHostname('example.com')).toBe(false);
    expect(isPrivateHostname('8.8.8.8')).toBe(false);
  });
});
