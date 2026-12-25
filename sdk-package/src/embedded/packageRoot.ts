/**
 * 解析 agent-engine-sdk 包根目录。
 *
 * - CommonJS 产物（dist/embedded/packageRoot.js）使用 __dirname 向上两级定位。
 * - ESM 产物（dist/esm/embedded/packageRoot.js）由 scripts/build-dual.mjs 覆写为 import.meta.url 版本。
 */
import * as path from 'path'

export function getSdkPackageRoot(): string {
  return path.resolve(__dirname, '..', '..')
}
