/** Parse the API-key setting shared by file and environment configuration. */
export function splitApiKeys(value: string | undefined | null): string[] {
  if (typeof value !== 'string') {
    return [];
  }
  return value
    .split(',')
    .map((key) => key.trim())
    .filter((key) => key.length > 0);
}

/** An authentication, rate-limit, or quota failure tied to the selected key. */
export class ApiKeyFailureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApiKeyFailureError';
  }
}

export function isApiKeyFailure(error: unknown): error is ApiKeyFailureError {
  return error instanceof ApiKeyFailureError;
}

const QUOTA_FAILURE_PATTERNS = [
  /\bquota\b/i,
  /\bpayment required\b/i,
  // 裸 402 也算：`HTTP 402 Payment Required` 是最常见的额度耗尽表达，
  // 而早先只认 "payment required" 全称，带状态码前缀的形态照样命中——
  // 这里显式列出来，让阅读者一眼看到它被覆盖。
  /\b402\b/,
  /\b(?:out of|insufficient|not enough)\s+(?:account\s+)?(?:balance|credits?)\b/i,
  /\b(?:balance|credits?)\s+(?:is\s+)?(?:insufficient|exhausted|depleted|empty|too low|used up)\b/i,
  /\b(?:credit|usage)\s+(?:limit|cap)\s+(?:reached|exceeded)\b/i,
  // 额度码的**复合形态**。与 cooldown.ts 的 creditReason 同源：`credits?\\b`
  // 在 JS 正则里收不下 `credits_exhausted`（`_` 属于 \\w，与字母之间不构成
  // 词边界），连字符形态 `daily-limit` 也会漏。漏判的后果是 provider 不把
  // 它包成 ApiKeyFailureError，多密钥轮换直接 break，后面那把健康 key
  // 白放着。
  /\b(?:credits?|credit)\s*[_-](?:exhausted|depleted|used|limit|quota)\b/i,
  /\b(?:usage|daily|monthly|plan|billing)[_-]?limit(?:[_-](?:reached|exceeded))?\b/i,
];

/** Whether foreign response text specifically describes an exhausted quota. */
export function isQuotaFailureMessage(message: string): boolean {
  return QUOTA_FAILURE_PATTERNS.some((pattern) => pattern.test(message));
}
