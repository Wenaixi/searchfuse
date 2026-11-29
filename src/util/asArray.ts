/**
 * 把一个「应该是数组」的上游字段收成数组。
 *
 * 各 provider 都写 `(data.results ?? []).map(...)`，那只挡住 null/undefined。
 * 上游把 `results` 写成对象或字符串（网关改写、错误页伪装 200）时 `.map`
 * 立即抛 TypeError，整次搜索在解析阶段失败——而不是「这个引擎没结果，
 * 换下一个」。这条守卫让后者成为默认行为。
 */
export function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}
