import { describe, expect, it } from 'vitest';
import { parseJsonOrThrow } from './parseJson.ts';

describe('parseJsonOrThrow', () => {
  it('redacts known secrets quoted by the parser error', () => {
    const secret = 'abcd1234';
    // V8 的解析错误只引用正文前 10 个字符，所以密钥必须落在那里才可观测。
    let error: Error | undefined;
    try {
      parseJsonOrThrow('fake', `${secret} is not json`, [secret]);
    } catch (caught) {
      error = caught as Error;
    }
    expect(error?.message).toMatch(/not valid JSON/);
    expect(error?.message).not.toContain(secret);
  });

  it('keeps the label so the failing upstream is named', () => {
    expect(() => parseJsonOrThrow('keenable', '<html>', [])).toThrow(/^keenable returned/);
  });
});
