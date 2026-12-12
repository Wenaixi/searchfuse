export interface KeyRun {
  apiKey: string | undefined;
  keyIndex: number | undefined;
}

/** 构造本次运行的 key 轮询顺序：未冷却的在前，已冷却的在后。 */
export function keyRunsFor(apiKeys: string[], isCooling: (keyIndex: number) => boolean): KeyRun[] {
  // 没有配置任何 key 时仍要有一条运行，且它不参与冷却判定。
  if (apiKeys.length === 0) {
    return [{ apiKey: undefined, keyIndex: undefined }];
  }
  // 两组各自保留原始 keyIndex 顺序，只把冷却的那组整体挪到后面。
  const open: KeyRun[] = [];
  const cooling: KeyRun[] = [];
  apiKeys.forEach((apiKey, keyIndex) => {
    (isCooling(keyIndex) ? cooling : open).push({ apiKey, keyIndex });
  });
  return [...open, ...cooling];
}
