// 配置的顶层键清单：供 migrateLegacyConfig 补搬已知键与 isKnownTopLevelKey 使用。
//
// 未知顶层键由 src/config.ts 的 migrateLegacyConfig 内联遍历保留（排除已消费的
// 旧段 provider/providers/search/fetch）；setConfigValue 保存时不会丢弃它们。
// 这份清单只被 src/config.ts 引用，不需要 dsh 侧直接 import。

/**
 * 配置里所有合法的顶层键。
 *
 * 加新顶层段时同步这里的清单，migrateLegacyConfig 才会在迁移旧形状时补搬它。
 */
export const KNOWN_TOP_LEVEL_KEYS = [
  'engine',
  'engines',
  'aggregate',
  'mcp',
  'cooldown',
  'allowPrivateNetwork',
  'hosts',
  'serve',
  // 抓页链的引擎顺序；迁移旧形状时也要跟着搬进新对象。
  'fetchEngines',
] as const;

export type KnownTopLevelKey = (typeof KNOWN_TOP_LEVEL_KEYS)[number];

/** 这个键是不是已知的顶层键。用于迁移与读取时的判定。 */
export function isKnownTopLevelKey(key: string): key is KnownTopLevelKey {
  return (KNOWN_TOP_LEVEL_KEYS as readonly string[]).includes(key);
}
