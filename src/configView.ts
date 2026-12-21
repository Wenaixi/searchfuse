// 旧配置迁移的只读视图入口。
//
// 为什么需要这个入口：dsh/index.ts 由 tsc 编译，不能 import src/ 的 TS 源码
// （见仓库 CLAUDE.md 的说明）。它又必须与运行时 loadConfigFile 用完全相同的
// 迁移判定，否则设置卡片会把一份旧形状配置显示成「自动、无密钥」，而真正的
// 搜索却钉住旧引擎并带着旧密钥。
//
// 于是把同一个函数重新导出一份独立构建产物（dist/config-view.js），dsh 侧在
// 运行期动态 import 它。语义只有一份，不会因为两边各写一份而漂移。
export { migrateLegacyConfig } from './config.ts';
