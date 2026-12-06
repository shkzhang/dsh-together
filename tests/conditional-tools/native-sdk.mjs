/** Native integration can use an isolated, unmodified published SDK tree. */
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const sdkRequire = createRequire(process.env.TOGETHER_NATIVE_SDK_ROOT
  ? resolve(process.env.TOGETHER_NATIVE_SDK_ROOT, 'package.json') : import.meta.url)
export async function nativeModule(name) {
  return import(/* @vite-ignore */ pathToFileURL(sdkRequire.resolve(name)).href)
}
export const { Context } = await nativeModule('@deepseek-ai/cordis')
export const { ToolsService } = await nativeModule('@deepseek-ai/dsh-tools')
export const { NativeToolExecutor } = await nativeModule('@deepseek-ai/dsh-tool-executor-native')
