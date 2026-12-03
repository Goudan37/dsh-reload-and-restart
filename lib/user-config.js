/**
 * dsh-reload-and-restart — 配置的读写。
 *
 * 用户的调整走两条路：
 *
 *   · 界面上的表单（插件详情页）→ 走 DSH 的 configEditor，写进 profile 的
 *     cordis.patch.yml。这是官方做法：编辑器会保留文件里其它插件的内容、
 *     校验候选值、并和其它 profile 变更串行化，不会把用户手写的注释冲掉。
 *
 *   · 手改 restart-config.json → 每次重启时现读，改完下一次点重启就生效。
 *
 * 两者同时存在时，界面写进去的值优先（它在 patch 层，是配置的正常来源），
 * 文件层只用来覆盖少数几个「不想为改个数字重启宿主」的字段。
 *
 * @module dsh-reload-and-restart/lib/user-config
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 配置文件名，放在重启脚本旁边。 */
export const USER_CONFIG_NAME = 'restart-config.json'

/** 用户配置的默认位置。 */
export function userConfigPath(restartCommand) {
  const dir = restartCommand === '' ? process.cwd() : dirname(restartCommand)
  return join(dir, USER_CONFIG_NAME)
}

/**
 * 读用户配置。永远不抛错：读不到就用空对象，让上层退回插件配置。
 */
export function readUserConfig(restartCommand) {
  const path = userConfigPath(restartCommand)
  if (!existsSync(path)) {
    return { exists: false, data: {}, path, error: '' }
  }
  try {
    // 去掉 BOM：用户很可能用记事本保存，而 JSON.parse 不接受 BOM。
    const text = readFileSync(path, 'utf8').replace(/^\uFEFF/, '')
    const data = JSON.parse(text)
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      return { exists: true, data: {}, path, error: '顶层必须是一个对象' }
    }
    return { exists: true, data, path, error: '' }
  } catch (error) {
    return { exists: true, data: {}, path, error: error?.message ?? String(error) }
  }
}

/**
 * 把用户配置合并到已归一化的设置上。
 *
 * 只认白名单里的键，类型不对就忽略该键 —— 手写文件写错一个字段，不该让整个
 * 重启按钮失效。
 */
export function applyUserConfig(settings, data) {
  if (data === null || typeof data !== 'object') return settings
  const merged = { ...settings, messages: { ...settings.messages } }

  if (data.waitSeconds !== undefined) {
    const n = Number(data.waitSeconds)
    if (Number.isFinite(n)) {
      merged.waitSeconds = Math.min(300, Math.max(3, Math.round(n)))
    }
  }

  if (data.messages !== null && typeof data.messages === 'object') {
    for (const [key, value] of Object.entries(data.messages)) {
      if (!(key in merged.messages)) continue
      if (typeof value !== 'string') continue
      // 空串表示「用默认文案」，与插件配置的语义保持一致。
      merged.messages[key] = value.trim()
    }
  }

  return merged
}

/**
 * 首次运行时写一份示例文件。
 *
 * 只有文件不存在才写：绝不覆盖用户已经改过的内容。
 */
export function ensureUserConfigExample(restartCommand, logger) {
  const path = userConfigPath(restartCommand)
  if (existsSync(path)) return path
  try {
    mkdirSync(dirname(path), { recursive: true })
    const sample = {
      _说明: '这个文件是备用入口：在「设置 → 插件 → dsh-reload-and-restart」里改更方便，改完点保存即可。',
      waitSeconds: 15,
      messages: { bubble: '又要起床加班了' },
    }
    writeFileSync(path, JSON.stringify(sample, null, 2), 'utf8')
    logger(`[dsh-reload-and-restart] 已生成示例配置：${path}`)
  } catch (error) {
    logger(`[dsh-reload-and-restart] 生成示例配置失败：${error?.message ?? String(error)}`)
  }
  return path
}

/**
 * 把界面提交的值写进插件配置（cordis.patch.yml）。
 *
 * 用 configEditor 而不是自己改文件：它会保留其它插件的行与注释、校验候选值、
 * 和其它 profile 变更串行化。写失败必须如实报给界面，不能假装保存成功。
 *
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
export async function savePluginConfig(ctx, patch) {
  const entry = ctx?.fiber?.entry
  const editor = typeof ctx?.get === 'function' ? ctx.get('configEditor') : undefined

  if (entry === undefined || entry === null) {
    return { ok: false, error: '拿不到插件在配置里的条目，无法保存' }
  }
  if (editor === undefined || typeof editor.edit !== 'function') {
    return { ok: false, error: '当前 profile 不支持保存插件配置' }
  }

  try {
    await editor.edit(entry, (current) => {
      const base = current !== null && typeof current === 'object' ? current : {}
      const messages = { ...(base.messages ?? {}), ...(patch.messages ?? {}) }
      return { ...base, ...patch, messages }
    })
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) }
  }
}
