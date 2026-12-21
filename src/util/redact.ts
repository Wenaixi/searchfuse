// Errors are the one place credentials love to travel: subprocess stderr,
// gateway error bodies, and probe failures all get quoted into messages that
// end up in terminals, meta.attempts, model contexts, and the discovery
// cache. Everything quoted into an error goes through here first.

/**
 * Token shapes worth catching even when the concrete secret is unknown.
 * Erring toward redacting too much: an over-redacted error stays actionable,
 * a leaked key does not.
 */
const TOKEN_SHAPES: RegExp[] = [
  // Vendor-prefixed keys (OpenAI/Anthropic sk-, Stripe rk/pk, Slack xox*,
  // Tavily tvly-, Firecrawl fc-).
  //
  // 后缀门槛 8 而不是 12：`sk-live-XYZ123` 这种只有 11 字符的形态早先漏过。
  // 8 是「真实 key 的最短常见长度」与「不误伤正文」之间的折中——`sk-learn`
  // 这种短词仍不会被抹。
  /\b(?:sk|rk|pk|xox[a-z]|tvly|fc)-[A-Za-z0-9_-]{8,}\b/g,
  // Google API keys.
  /\bAIza[A-Za-z0-9_-]{20,}\b/g,
  // GitHub tokens.
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  // JWTs (three base64url segments, the first spelling {"alg" or {"typ").
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g,
  // Auth headers: "Bearer xyz" / "Authorization: xyz" (space form is real).
  /\b(?:bearer|authorization)\b[=:\s]+"?[A-Za-z0-9._~+/-]{12,}"?/gi,
  // Labeled keys need an explicit = or : separator. Prose like
  // "token limit_exceeded" is diagnostics, not a credential.
  /\b(?:token|api[-_]?key)\b\s*[=:]\s*"?[A-Za-z0-9._~+/-]{12,}"?/gi,
];

/**
 * A substring that might be a URL carrying userinfo: a scheme, then anything
 * up to a space that contains an `@`. Deliberately loose about what sits
 * between the colon and the `@`, because the WHATWG parser is too: special
 * schemes take an authority with zero, one, or many slashes or backslashes
 * (`http:u:p@h`, `http:/u:p@h`, `http:\\u:p@h` all connect), and the parser
 * strips raw tabs and line breaks from its input, so the token runs to a
 * SPACE only and may span lines. Loose extraction is safe because a token is
 * only ever rewritten when the parser confirms real credentials inside it.
 */
const URL_CANDIDATE = /\b[a-z][a-z0-9+.-]*:[^ ]*@[^ ]*/gi;

/**
 * The last-resort regex mask for a candidate the URL parser refuses. Two
 * separators minimum on purpose: the slash-less special-scheme forms all
 * parse fine and never reach this fallback, while `word:text@thing` prose
 * must not be torn when its parse (with no credentials) declines to rewrite.
 */
const RAW_USERINFO = /^([a-z][a-z0-9+.-]*:[\\/]{2,4})[^\s/?#]*@/i;

/**
 * Rebuild a URL with its userinfo replaced, through the SAME parser the
 * runtime connects with (WHATWG). A regex kept losing to shapes the parser
 * accepts: backslash authorities (`http:\\u:p@h`), slash runs
 * (`http:////u:p@h`), tabs and newlines stripped inside the authority, and
 * backslash paths that relocate the visible host. Parsing first means
 * whatever undici's ProxyAgent would read as credentials is exactly what
 * gets masked, in normalized form. Returns null when the candidate is not a
 * parseable URL or carries no credentials.
 */
function parseUrl(candidate: string): URL | null {
  try {
    return new URL(candidate);
  } catch {
    return null;
  }
}

/**
 * Rebuild a parsed URL with its userinfo replaced. Rebuilt by hand: the URL
 * serializer percent-encodes characters like brackets in the username, which
 * would garble "[redacted]".
 */
function rebuildMasked(url: URL, replacement: string): string {
  return `${url.protocol}//${replacement}@${url.host}${url.pathname}${url.search}${url.hash}`;
}

/**
 * 查询串的值一律换成 `[redacted]`，键名、顺序、空值与 `&` 保留；没有等号的
 * 裸参数本来就没有值，原样保留。手工拼接避免 URL 序列化把 `[redacted]` 的
 * 方括号百分号转义。
 */
function maskedSearch(search: string): string {
  if (search === '') return '';
  return (
    '?' +
    search
      .slice(1)
      .split('&')
      .map((part) => {
        const eq = part.indexOf('=');
        return eq === -1 ? part : `${part.slice(0, eq)}=[redacted]`;
      })
      .join('&')
  );
}

/**
 * Mask userinfo and every query value in a URL while keeping it recognizable:
 * http://alice:s3cr3t@proxy:8080/?api_key=hunter2 -> http://***@proxy:8080/?api_key=[redacted]
 * (re-serialized in normalized form). For display surfaces (config show) whose
 * whole point is being safe to paste into an issue. redactSecrets is the
 * blunter net for error text. A URL with neither userinfo nor query passes
 * through untouched.
 */
export function maskUrlCredentials(url: string): string {
  const parsed = parseUrl(url);
  if (parsed) {
    const hasCreds = parsed.username !== '' || parsed.password !== '';
    if (!hasCreds && parsed.search === '') return url;
    const auth = hasCreds ? '***@' : '';
    return `${parsed.protocol}//${auth}${parsed.host}${parsed.pathname}${maskedSearch(parsed.search)}${parsed.hash}`;
  }
  return url.replace(RAW_USERINFO, '$1***@');
}

/**
 * 引擎名在错误文本里的展示形态：走一遍与其它错误文本相同的脱敏。
 *
 * 引擎名是用户输入，两种事故都真实发生过：普通的拼写错误（应当原样保留，
 * 用户才知道自己写错了什么），以及把密钥误粘进引擎名（绝不能回显）。
 * 默认的空秘密表下 TOKEN_SHAPES 仍能认出 sk- 这类密钥形状，而普通单词
 * 不像凭据，会原样通过。
 */
export function shownEngineName(name: string): string {
  return redactSecrets(name);
}

/**
 * Strip likely credentials from text about to travel into an error message,
 * a cache file, or a model context. Known secrets are replaced exactly first,
 * then the shape patterns run as the second net, then every URL-shaped token
 * is checked for userinfo through the real parser.
 */
export function redactSecrets(
  text: string,
  knownSecrets: ReadonlyArray<string | undefined | null> = [],
): string {
  let out = text;
  for (const secret of knownSecrets) {
    // 4 而不是 6：配置层对 apiKey 不设下限（网关发多短的 key 就是多短），
    // 而 6 会让 `ab12` 这种被上游原样回显时漏过。4 以下仍跳过，否则
    // 太短的串会把无关正文拆碎。
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[redacted]');
    }
  }
  for (const shape of TOKEN_SHAPES) {
    out = out.replace(shape, '[redacted]');
  }
  // Each URL-shaped token is masked only when the parser confirms it
  // carries credentials, so scheme-less `//text@` prose and ordinary URLs
  // (query @s included) stay verbatim, while every shape the runtime would
  // read credentials out of gets them removed. A control character or a
  // comma can separate two URLs just as legally as it can be swallowed by
  // one, and a merged candidate would let the parser see only the first
  // authority; so a token with interior scheme starts (any separator count
  // the parser accepts, one slash included) is split and each piece judged
  // alone. Pieces mask only on a full user:password pair, an unsplit token
  // on any userinfo, so `note:http://user@host` prose survives while every
  // credentialed neighbor is caught. A boundary that is itself a legal
  // scheme and host character (dot, hyphen, plus) is genuinely ambiguous
  // and stays with the parser's own one-URL reading.
  out = out.replace(URL_CANDIDATE, (token) => {
    const pieces = token.split(/(?<=[^a-z0-9+.-])(?=[a-z][a-z0-9+.-]*:[\\/]{1,4})/i);
    if (pieces.length === 1) {
      const parsed = parseUrl(token);
      if (parsed) {
        return parsed.username !== '' || parsed.password !== ''
          ? rebuildMasked(parsed, '[redacted]')
          : token;
      }
      return token.replace(RAW_USERINFO, '$1[redacted]@');
    }
    return pieces
      .map((piece) => {
        const parsed = parseUrl(piece);
        // A parsed piece is judged by its parse alone: mask on a full
        // user:password pair, keep prose addresses. The regex
        // fallback serves only pieces the parser refuses.
        if (parsed) {
          return parsed.password !== '' ? rebuildMasked(parsed, '[redacted]') : piece;
        }
        return piece.replace(RAW_USERINFO, '$1[redacted]@');
      })
      .join('');
  });
  return out;
}
