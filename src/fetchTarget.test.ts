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

  // 元数据端点不是普通内网：它给出的是云账号凭据。只靠私有段表判的话，
  // allowPrivateNetwork 一开它就跟着被放行，所以必须无条件拒绝。
  it('allowPrivateNetwork 打开时云元数据地址仍被拒绝', () => {
    for (const url of ['http://169.254.169.254/latest/meta-data/', 'http://[fd00:ec2::254]/']) {
      expect(() => assertFetchTarget(url, { allowPrivateNetwork: true }), url).toThrow(
        /元数据|metadata/i,
      );
    }
  });

  // 两份表的并集：云端独有的 240/4、198.18/15 与 native 独有的
  // 192.0.0.0/24、224.0.0.0/3、2001:db8::/32 必须同时生效，
  // 否则合并时丢掉任何一边都不会被发现。
  it('两份网段表合并后各自独有的段都被覆盖', () => {
    for (const address of [
      '240.1.2.3', // 仅云端表
      '198.18.0.1', // 两表都有
      '192.0.0.1', // 两表都有（云端整数区间 + native 前缀表）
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

  // NAT64 / 6to4 / 站点本地 / IPv4 兼容段都是「换个写法的 IPv4 或内网」，
  // 认不出来就放行等于给 SSRF 留后门。整段拦 NAT64 是保守选择：纯 IPv6
  // 网络要访问公网 IPv4 时用 allowPrivateNetwork 显式放行。
  it('NAT64、6to4、站点本地与 IPv4 兼容段一律判为私有', () => {
    for (const address of [
      '64:ff9b::7f00:1', // NAT64，内嵌 127.0.0.1
      '2002:7f00:1::', // 6to4，内嵌 127.0.0.1
      'fec0::1', // 已弃用的站点本地
      '::127.0.0.1', // IPv4 兼容段（::/96）
      '::ffff:127.0.0.1', // IPv4 映射，经 IPv4 表判定
    ]) {
      expect(isPrivateHostname(address), address).toBe(true);
    }
    // 公网 IPv6 不能被误伤。
    expect(isPrivateHostname('2606:4700::1111')).toBe(false);
  });

  it('去尾点后受限主机名一律拒绝，公网 FQDN 尾点规范化放行', () => {
    for (const url of [
      'http://localhost./',
      'http://LOCALHOST./',
      'http://metadata.google.internal./',
      'http://foo.local./',
      'http://x.internal./',
      'http://foo.localhost./',
      'http://localhost.localdomain./',
    ]) {
      for (const allowPrivateNetwork of [false, true]) {
        expect(
          () => assertFetchTarget(url, { allowPrivateNetwork }),
          `${url} allow=${allowPrivateNetwork}`,
        ).toThrow(/受限|元数据|metadata|私有|凭据|blocked|拒绝/i);
      }
      expect(isPrivateHostname(new URL(url).hostname), url).toBe(true);
    }
    expect(() =>
      assertFetchTarget('http://169.254.169.254./', { allowPrivateNetwork: false }),
    ).toThrow();
    const normalized = assertFetchTarget('http://example.com./', { allowPrivateNetwork: false });
    expect(normalized.href).toBe('http://example.com/');
    expect(normalized.hostname).toBe('example.com');
    expect(isPrivateHostname('example.com.')).toBe(false);
  });
});
