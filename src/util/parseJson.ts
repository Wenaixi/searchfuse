import { redactSecrets } from './redact.ts';

/**
 * 解析上游返回的 JSON；解析失败时先脱敏再抛。
 *
 * 为什么不能裸 `JSON.parse`：Node 的解析错误消息会引用正文片段
 * （`Unexpected token '<', "<html>...sk-..." is not valid JSON`），而上游
 * 在 200 的非 JSON 正文里回显 `x-api-key` / `Authorization` 是常事。裸解析
 * 会让那段正文随错误进入 attempts、冷却记录与模型上下文。
 *
 * `secrets` 是该引擎已知的密钥（以及可能出现在正文里的端点），
 * 形状规则由 redactSecrets 自己再兜一层。
 */
export function parseJsonOrThrow<T>(
  label: string,
  text: string,
  secrets: ReadonlyArray<string | undefined | null> = [],
): T {
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `${label} returned a response that is not valid JSON: ${redactSecrets(message, secrets)}`,
    );
  }
}
