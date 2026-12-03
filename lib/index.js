/**
 * dsh-reload-and-restart — 插件入口。
 *
 * @module dsh-reload-and-restart
 */

import { deploy } from './deploy.js'
import { createReloader, createService, normalizeConfig, registerRoutes } from './restart.js'

/** Schemastery 配置定义；宿主没带 schemastery 时为 undefined。 */
let Schema = null
try {
  Schema = (await import('@deepseek-ai/schemastery')).default ?? null
} catch {
  Schema = null
}

export const name = 'dsh-reload-and-restart'

export const Config = Schema === null
  ? undefined
  : Schema.object({
      restartCommand: Schema.string()
        .default('')
        .description('外部重启脚本的绝对路径（.bat / .cmd / .ps1 / 可执行文件）。留空则「重启」按钮直接报错。'),
      restartWaitMs: Schema.number()
        .default(0)
        .description('HTTP 响应写出后隔多久再拉起脚本（毫秒），给浏览器留出收到「已接受」的时间。'),
      reloadDebounceMs: Schema.number()
        .default(800)
        .description('「重载」的防抖窗口（毫秒），避免连点。'),
      waitSeconds: Schema.number()
        .default(15)
        .description('重启时关闭到重开之间的等待秒数（3–300）。太短端口没释放，太长用户干等。'),
      messages: Schema.object({
        bubble: Schema.string().default('').description('悬浮窗气泡里显示的那句话；留空用内置文案'),
        stopping: Schema.string().default('').description('正在关闭应用时的标题，留空用内置文案'),
        stoppingDetail: Schema.string().default('').description('正在关闭应用时的副标题'),
        waiting: Schema.string().default('').description('等待期间的标题'),
        waitingDetail: Schema.string().default('').description('等待期间的副标题'),
        launching: Schema.string().default('').description('正在启动时的标题'),
        launchingDetail: Schema.string().default('').description('正在启动时的副标题'),
        ready: Schema.string().default('').description('启动完成时的标题'),
        readyDetail: Schema.string().default('').description('启动完成时的副标题'),
        failed: Schema.string().default('').description('失败时的标题'),
        failedDetail: Schema.string().default('').description('失败时的副标题'),
      }).description('重启悬浮窗上的全部文案，任意一项留空则使用内置默认值'),
    })

/** 兼容各种形状的 logger。 */
function makeLogger(ctx) {
  const sink = (level) => (message) => {
    try {
      const logger = ctx.logger ?? ctx.get?.('logger')
      if (logger && typeof logger[level] === 'function') {
        logger[level](message)
        return
      }
      if (logger && typeof logger === 'function') {
        logger(message)
        return
      }
    } catch {
      // 退到 console
    }
    console[level === 'error' ? 'error' : 'log'](message)
  }
  return Object.assign(sink('log'), {
    warn: sink('warn'),
    error: sink('error'),
  })
}

/**
 * 插件入口。
 *
 * @param {import('cordis').Context} ctx
 * @param {object} config bundle patch 里给的设置。
 */
export function apply(ctx, config) {
  const logger = makeLogger(ctx)
  const service = createService({ config, logger })

  // ---- 部署重启脚本 ----
  //
  // 插件管界面和路由，真正的重启动作由外部 PowerShell worker 完成。市场用户
  // 装了插件之后本机并没有那个脚本，所以这里把它铺到用户目录并建好快捷方式。
  //
  // 只有用户没自己配 restartCommand 时才部署并接管 —— 已经配了路径的人（比如
  // 从旧版本升上来的）保持原样，不去改他的设置。
  if (service.settings.restartCommand === '') {
    const deployed = deploy({ exePath: process.execPath, logger })
    if (deployed.ok) {
      service.settings = normalizeConfig({ ...service.settings, restartCommand: deployed.launcher })
      logger(`[dsh-reload-and-restart] 重启脚本已就绪：${deployed.launcher}`)
    } else {
      logger(`[dsh-reload-and-restart] 重启脚本部署失败，重启按钮将不可用：${deployed.error}`)
    }
  }

  // 别的插件 / 检查器可以复用同一份状态。
  try {
    if (typeof ctx.set === 'function') ctx.set('reloadRestart', service)
  } catch (error) {
    logger(`[dsh-reload-and-restart] 注册服务失败：${error instanceof Error ? error.message : String(error)}`)
  }

  // cordis 的硬约束：没 inject 过的服务一律不可读，直接碰 ctx.hmr 会抛
  // "cannot get property hmr without inject" 并把整个插件打成 failed。
  // 所以重载器必须在 inject 回调里创建 —— 那里的 ctx 才带着 hmr。
  if (typeof ctx.inject !== 'function') {
    logger('[dsh-reload-and-restart] 宿主不支持 inject，功能不可用')
    return
  }

  // webServer / hmr / configEditor 一起声明。
  //
  // configEditor 必须在这里声明：cordis 不允许读没 inject 过的服务，
  // `ctx.get('configEditor')` 在未声明时会抛错，保存配置就一直失败。
  // 表现就是「点保存没反应 / 配置不变」。
  try {
    ctx.inject(['webServer', 'hmr', 'configEditor'], (scoped) => {
      const reloader = createReloader(scoped, logger)
      registerRoutes(scoped, service, { reloader, logger })
    })
  } catch (error) {
    logger(`[dsh-reload-and-restart] 注册路由失败：${error instanceof Error ? error.message : String(error)}`)
  }
}
