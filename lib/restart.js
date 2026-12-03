/**
 * dsh-reload-and-restart — 宿主侧实现。
 *
 * 两个动作走完全不同的路径：
 *
 *   · 重载（reload）—— 在宿主内做热重载：重新拉起本 profile 的插件树、
 *     刷新前端资源清单。进程不变，后台生成任务不中断。等价于开发时的 HMR。
 *
 *   · 重启（restart）—— 交给外部脚本。桌面版 DSH 的进程树活在 Chromium 的
 *     job object 里（kill-on-close），树内派生的进程会被一起回收，所以插件
 *     自己关掉应用后就没机会再拉起来。外部脚本由 shell 启动，在 job 之外，
 *     才能「先关、等一会儿、再开」。
 *
 * 所有 POST 路由都要求 loopback 来源 + 一次性 token。
 */

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { applyUserConfig, ensureUserConfigExample, readUserConfig, savePluginConfig } from './user-config.js'

/** 路由前缀。客户端按这个前缀拼接各端点。 */
export const ROUTE_PREFIX = '/plugins/dsh-reload-and-restart'

/** 默认设置。 */
/**
 * 出厂默认值。
 *
 * messages 里的空串表示「用 worker 内置的那句话」—— 用户没填时空着，界面也据此
 * 把默认文案当作占位提示显示。
 */
export const DEFAULTS = Object.freeze({
  restartCommand: '',
  restartWaitMs: 0,
  reloadDebounceMs: 800,
  waitSeconds: 15,
  messages: Object.freeze({
    bubble: '',
    stopping: '',
    stoppingDetail: '',
    waiting: '',
    waitingDetail: '',
    launching: '',
    launchingDetail: '',
    ready: '',
    readyDetail: '',
    failed: '',
    failedDetail: '',
  }),
})

/**
 * 归一化配置：每个键都兜默认值并做类型校验，坏值回退而不是抛错 —— 配置写错
 * 不该让整个插件加载失败。
 */
export function normalizeConfig(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const number = (value, fallback, min, max) => {
    const parsed = typeof value === 'number' ? value : Number(value)
    if (!Number.isFinite(parsed)) return fallback
    return Math.min(max, Math.max(min, Math.round(parsed)))
  }
  const text = (value, fallback) => (typeof value === 'string' ? value.trim() : fallback)
  const rawMessages = source.messages !== null && typeof source.messages === 'object' ? source.messages : {}
  return {
    restartCommand: typeof source.restartCommand === 'string' ? source.restartCommand.trim() : DEFAULTS.restartCommand,
    restartWaitMs: number(source.restartWaitMs, DEFAULTS.restartWaitMs, 0, 10000),
    reloadDebounceMs: number(source.reloadDebounceMs, DEFAULTS.reloadDebounceMs, 0, 10000),
    // 关闭到重开之间的等待秒数。太短端口没释放，太长用户干等。
    waitSeconds: number(source.waitSeconds, DEFAULTS.waitSeconds, 3, 300),
    // 悬浮窗上的每一句话都可以由用户改写；留空则用脚本里的默认值。
    messages: {
      bubble: text(rawMessages.bubble, ''),
      stopping: text(rawMessages.stopping, ''),
      stoppingDetail: text(rawMessages.stoppingDetail, ''),
      waiting: text(rawMessages.waiting, ''),
      waitingDetail: text(rawMessages.waitingDetail, ''),
      launching: text(rawMessages.launching, ''),
      launchingDetail: text(rawMessages.launchingDetail, ''),
      ready: text(rawMessages.ready, ''),
      readyDetail: text(rawMessages.readyDetail, ''),
      failed: text(rawMessages.failed, ''),
      failedDetail: text(rawMessages.failedDetail, ''),
    },
  }
}

/**
 * 判断一个命令用哪种方式启动。
 *
 * `.lnk` 最优先：交给 explorer 打开快捷方式，全程不经过 cmd.exe。这一点很关键 ——
 * `.bat` 必须用 `cmd.exe /c` 跑，而 cmd 是控制台程序，即使 spawn 时给了
 * windowsHide，conhost 仍会短暂创建，用户会看到一个黑框一闪。
 *
 * `.ps1` 走 PowerShell 且要带 Bypass；其余直接当可执行文件。
 */
export function commandPlan(command) {
  const ext = extname(command).toLowerCase()
  if (ext === '.lnk') {
    // explorer.exe 打开 .lnk 时不会创建控制台；它创建的进程也不在 DSH 的
    // job object 里，所以能活过即将发生的那次关停。
    return { file: 'explorer.exe', args: [command] }
  }
  if (ext === '.bat' || ext === '.cmd') {
    return { file: process.env.ComSpec || 'cmd.exe', args: ['/c', command] }
  }
  if (ext === '.ps1') {
    const ps = `${process.env.SystemRoot || 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
    return {
      file: existsSync(ps) ? ps : 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', command],
    }
  }
  return { file: command, args: [] }
}

/**
 * 探测宿主的热重载能力。
 *
 * 不同版本的 DSH 暴露的服务名不完全一样，这里按优先级逐个试，拿到第一个能用
 * 的就返回一个统一的 { reload(), describe() }。全都没有时返回 null，客户端
 * 会据此提示「宿主未提供热重载」而不是假装成功。
 */
export function createReloader(ctx, logger) {
  // 宿主从 0.2.1 起由 @deepseek-ai/dsh-hmr 发布 `ctx.hmr`，它把「磁盘上的文件变了，
  // 把相关模块连同引用者一起逐出、停掉对应 loader 条目、再用新文件重新启动」这套
  // 逻辑收成了一个方法：reconcileProfile()。这是官方给插件换代码用的正道，
  // 比自己重新 import 可靠 —— Node 永远不会重新求值一个已加载过的 URL。
  //
  // cordis 的约束：不能直接读 ctx.hmr，必须先 inject 声明依赖，否则抛
  // "cannot get property hmr without inject" 并让整个插件进入 failed 状态。
  // 所以这里只拿「声明过的」引用，拿不到就返回 null（插件照常加载，只是没有重载能力）。
  //
  // 0.2.0 及更早的 hmr 服务没有 reconcileProfile，所以按形状检查而不是按存在性检查；
  // 否则会出现「先决定要做，调用时才炸」。
  const asHmr = (value) => {
    if (value === null || typeof value !== 'object') return undefined
    return typeof value.reconcileProfile === 'function' ? value : undefined
  }

  let hmr
  try {
    // 传进来的 ctx 必须已经 inject 过 'hmr'（见 lib/index.js）。未声明时这里会抛
    // "cannot get property hmr without inject"，那是调用方的问题，不是本函数的。
    hmr = asHmr(ctx.hmr)
    if (hmr === undefined) hmr = asHmr(typeof ctx.get === 'function' ? ctx.get('hmr') : undefined)
  } catch (error) {
    logger(`[dsh-reload-and-restart] hmr 不可用：${error instanceof Error ? error.message : String(error)}`)
    hmr = undefined
  }

  if (hmr === undefined) {
    logger('[dsh-reload-and-restart] 宿主没有提供 hmr.reconcileProfile，热重载不可用')
    return null
  }

  logger('[dsh-reload-and-restart] 使用 hmr.reconcileProfile 做热重载')
  return {
    describe: () => 'hmr.reconcileProfile',
    async reload() {
      // runExclusive 会让这次重建排队等待正在进行的其它变更，避免交叉。
      const run =
        typeof hmr.runExclusive === 'function'
          ? () => hmr.runExclusive(() => hmr.reconcileProfile())
          : () => hmr.reconcileProfile()
      const report = await run()
      // report 里如果有 pending，说明宿主有些模块没法原地替换，需要重启。
      const pending = report && Array.isArray(report.pending) ? report.pending : []
      if (pending.length > 0) {
        const reason = pending[0] && pending[0].reason ? String(pending[0].reason) : 'unknown'
        logger(`[dsh-reload-and-restart] ${pending.length} 个模块需重启才能替换（${reason}）`)
        return { partial: true, pending: pending.length, reason }
      }
      return { partial: false }
    },
  }
}

/** 用户放图的目录：与重启脚本同级。 */
export function imageDir(restartCommand) {
  if (restartCommand === '') return ''
  return join(dirname(restartCommand), 'images')
}

/** 认的图片文件名，按顺序取第一个存在的。 */
export const IMAGE_NAMES = Object.freeze(['mascot.png', 'mascot.jpg', 'mascot.jpeg', 'mascot.webp'])

/**
 * 找 dsh-whale-widget 的鲸鱼图。
 *
 * 用户装了那个挂件就直接用它的形象 —— 装了就该用上。这里只读路径，不复制、
 * 不打包，因此不涉及素材的再分发。
 */
export function findWhaleWidget(dshHome) {
  const home = dshHome || process.env.DSH_HOME || ''
  const bases = []
  if (home !== '') bases.push(join(home, 'profiles', 'desktop', 'node_modules', 'dsh-whale-widget', 'assets'))
  const profileHome = process.env.USERPROFILE || homedir()
  if (profileHome) bases.push(join(profileHome, '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-whale-widget', 'assets'))

  for (const base of bases) {
    for (const name of ['DSniang02.png', 'DSniang1.png']) {
      const full = join(base, name)
      if (existsSync(full)) return { present: true, file: full }
    }
  }
  return { present: false, file: '' }
}

/**
 * 形象图片按优先级找：
 *
 *   1) 用户自己放的 images/mascot.*  —— 最高优先级，明确表达了偏好
 *   2) 用户装了 dsh-whale-widget     —— 用它的鲸鱼图
 *   3) 都没有                        —— 重启窗口画白色占位图
 *
 * @returns {{ present: boolean, source: 'custom'|'widget'|'none', dir: string, file: string, names: readonly string[], widget: boolean }}
 */
export function detectMascot(restartCommand) {
  const dir = imageDir(restartCommand)
  const widget = findWhaleWidget()

  if (dir !== '') {
    for (const name of IMAGE_NAMES) {
      const full = join(dir, name)
      if (existsSync(full)) {
        return { present: true, source: 'custom', dir, file: full, names: IMAGE_NAMES, widget: widget.present }
      }
    }
  }

  if (widget.present) {
    return { present: true, source: 'widget', dir, file: widget.file, names: IMAGE_NAMES, widget: true }
  }

  return { present: false, source: 'none', dir, file: '', names: IMAGE_NAMES, widget: false }
}

/**
 * 读请求体并返回文本。
 *
 * 上限 1 MiB：这里只收一个很小的 JSON（倒计时秒数 + 几行文案），超出说明
 * 不是正常请求，直接断开。读失败返回空串，交给调用方按「没有内容」处理。
 */
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    let done = false
    const finish = (value) => {
      if (!done) {
        done = true
        resolve(value)
      }
    }
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 1 << 20) {
        req.destroy()
        finish('')
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => finish(Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => finish(''))
  })
}

/** 只接受环回地址发起的请求。 */
function loopbackHost(host) {
  if (typeof host !== 'string' || host === '') return false
  const name = host.split(':')[0].toLowerCase()
  return name === '127.0.0.1' || name === 'localhost' || name === '[::1]' || name === '::1'
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  })
  res.end(text)
}

/**
 * 创建服务对象。它持有 token 与运行状态，路由和客户端都通过它读快照。
 */
export function createService({ config, logger }) {
  const settings = normalizeConfig(config)
  const token = randomBytes(16).toString('hex')
  let busy = ''
  let last = null

  const service = {
    token,
    settings,
    /** 换一份设置（保存配置后调用，让下一次重启立刻用新值）。 */
    applySettings(next) {
      service.settings = normalizeConfig(next)
    },
    /**
     * 给配置界面用的快照：当前生效值 + 出厂默认值。
     * 界面拿 defaults 做占位提示，用户清空某一项就知道会回退成什么。
     */
    configSnapshot() {
      return {
        ok: true,
        values: {
          waitSeconds: service.settings.waitSeconds,
          messages: { ...service.settings.messages },
        },
        defaults: {
          waitSeconds: DEFAULTS.waitSeconds,
          messages: { ...DEFAULTS.messages },
        },
        limits: { waitSeconds: { min: 3, max: 300 } },
        restartCommand: service.settings.restartCommand,
        // 本插件不打包任何美术素材：形象由用户放进 images 目录，这里把目录和
        // 当前状态一起给界面，界面据此显示「把图放到这里」或「正在使用 xxx」。
        mascot: detectMascot(service.settings.restartCommand),
      }
    },
    get busy() {
      return busy
    },
    snapshot(reloader) {
      return {
        ok: true,
        platform: process.platform,
        pid: process.pid,
        token,
        // 读 service.settings 而不是闭包里的 settings：保存配置和自动部署都会
        // 替换这份设置，状态接口必须反映最新的那份，否则界面会拿着旧值判断
        // 「重启不支持」。
        settings: service.settings,
        busy,
        last,
        reload: {
          supported: reloader !== null,
          via: reloader ? reloader.describe() : '',
        },
        restart: {
          // 同样读 service.settings：自动部署会在 apply 里把 restartCommand 换成
          // 部署好的快捷方式，这里如果读闭包变量，界面就会一直显示「未配置」。
          supported: service.settings.restartCommand !== '',
          command: service.settings.restartCommand,
          exists: service.settings.restartCommand === '' ? false : existsSync(service.settings.restartCommand),
        },
      }
    },
    record(entry) {
      last = { ...entry, at: Date.now() }
    },
    lock(name) {
      if (busy !== '') {
        const error = new Error(`正在${busy}中，请稍候`)
        error.code = 'busy'
        throw error
      }
      busy = name
    },
    unlock() {
      busy = ''
    },
  }

  return service
}

/**
 * 等待时长的落地位置。
 *
 * 约定：脚本所在目录下的 logs 目录，与 restart-worker.ps1 里读的路径保持一致。
 * 主脚本文件名可能被改，所以从脚本路径推目录，而不是写死。
 */
export function settingsFilePath(restartCommand) {
  return join(dirname(restartCommand), 'logs', 'restart-settings.json')
}

/**
 * 把等待时长写到 worker 会读的位置。
 *
 * worker 是一个独立的 PowerShell 进程，拿不到宿主里的插件配置，所以两侧必须靠
 * 一个文件对齐。写失败不影响重启本身（worker 里还有 15 秒默认值）。
 */
export function writeRestartSettings(settings, settingsFile, logger) {
  try {
    mkdirSync(dirname(settingsFile), { recursive: true })
    // Empty message fields are dropped so the worker keeps its own defaults
    // instead of being told to render an empty string.
    const messages = {}
    for (const [key, value] of Object.entries(settings.messages ?? {})) {
      if (typeof value === 'string' && value !== '') messages[key] = value
    }
    const payload = { waitSeconds: settings.waitSeconds }
    if (Object.keys(messages).length > 0) payload.messages = messages
    writeFileSync(settingsFile, JSON.stringify(payload, null, 2), 'utf8')
    logger(`[dsh-reload-and-restart] 等待时长 ${settings.waitSeconds}s 已写入 ${settingsFile}`)
  } catch (error) {
    logger(`[dsh-reload-and-restart] 写等待时长失败：${error?.message ?? String(error)}`)
  }
}

/**
 * 启动外部重启脚本。
 *
 * 用 detached + unref，让它脱离本进程；脚本自己负责「杀进程 → 等待 → 重启」。
 * 绝不会在进程内调用 process.exit —— 那样脚本还没起来就被一起带走了。
 */
export function launchRestart(service, logger) {
  const { restartCommand, restartWaitMs } = service.settings
  if (restartCommand === '') {
    const error = new Error('没有配置 restartCommand，无法重启')
    error.code = 'not-configured'
    throw error
  }
  if (!existsSync(restartCommand)) {
    const error = new Error(`重启脚本不存在：${restartCommand}`)
    error.code = 'not-found'
    throw error
  }

  // 用户配置现读现用：改完文件，下一次点重启就生效，不必重启宿主。
  const user = readUserConfig(restartCommand)
  if (user.error !== '') {
    logger(`[dsh-reload-and-restart] 用户配置有误，已忽略：${user.error}（${user.path}）`)
  }
  const effective = applyUserConfig(service.settings, user.data)
  if (user.exists && user.error === '') {
    logger(`[dsh-reload-and-restart] 已应用用户配置：${user.path}`)
  } else if (!user.exists) {
    ensureUserConfigExample(restartCommand, logger)
  }

  // 先把等待时长交给 worker，再拉起脚本；顺序反了会读到上一次的值。
  writeRestartSettings(effective, settingsFilePath(restartCommand), logger)
  const plan = commandPlan(restartCommand)
  logger(`[dsh-reload-and-restart] 拉起重启脚本：${plan.file} ${plan.args.join(' ')}`)

  const fire = () => {
    try {
      const child = spawn(plan.file, plan.args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      })
      child.on('error', (error) => {
        logger(`[dsh-reload-and-restart] 重启脚本启动失败：${error.message}`)
      })
      child.unref()
      logger(`[dsh-reload-and-restart] 重启脚本 pid=${child.pid}`)
    } catch (error) {
      logger(`[dsh-reload-and-restart] 重启脚本拉起异常：${error.message}`)
    }
  }

  if (restartWaitMs > 0) {
    setTimeout(fire, restartWaitMs)
  } else {
    fire()
  }
}

/**
 * 注册宿主侧路由。
 *
 * GET  /status   —— 状态快照（含一次性 token）
 * POST /reload   —— 宿主内热重载
 * POST /restart  —— 拉起外部重启脚本
 */
export function registerRoutes(ctx, service, { reloader, logger }) {
  const webServer = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined
  if (!webServer || typeof webServer.register !== 'function') {
    logger('[dsh-reload-and-restart] 宿主没有 webServer 服务，按钮将无法工作')
    return () => {}
  }

  const disposers = []


  /**
   * 注册一个路径，允许一组 HTTP 方法。
   *
   * 同一路径只注册一次：kind:'exact' 是按路径匹配的，注册两次会互相覆盖。
   * 方法不符时才回 405。
   */
  const routeAny = (methods, name, handler) => {
    const path = `${ROUTE_PREFIX}/${name}`
    const allowed = Array.isArray(methods) ? methods : [methods]
    const listener = async (req, res) => {
      try {
        if (!allowed.includes(req.method)) {
          sendJson(res, 405, {
            ok: false,
            error: { code: 'method-not-allowed', message: `${allowed.join(' / ')} only` },
          })
          return
        }
        const host = req.headers.host
        if (!loopbackHost(host)) {
          sendJson(res, 403, { ok: false, error: { code: 'not-loopback', message: 'loopback only' } })
          return
        }
        if (req.method === 'POST') {
          const origin = req.headers.origin
          if (origin !== undefined && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(String(origin))) {
            sendJson(res, 403, { ok: false, error: { code: 'bad-origin', message: 'loopback origin only' } })
            return
          }
          const provided = req.headers['x-dsh-reload-and-restart-key']
          if ((Array.isArray(provided) ? provided[0] : provided) !== service.token) {
            sendJson(res, 403, { ok: false, error: { code: 'bad-token', message: 'stale action token' } })
            return
          }
        }
        // 请求体只在 POST 时读，并且交给 handler：配置保存需要它。
        const raw = req.method === 'POST' ? await readBody(req) : ''
        const result = await handler(req, raw)
        sendJson(res, result.status ?? 200, result.body ?? { ok: true })
      } catch (error) {
        const code = typeof error?.code === 'string' ? error.code : 'internal-error'
        sendJson(res, 500, { ok: false, error: { code, message: error?.message ?? String(error) } })
      }
    }
    const dispose = webServer.register({ kind: 'exact', path, handler: listener })
    disposers.push(typeof dispose === 'function' ? dispose : () => {})
    logger(`[dsh-reload-and-restart] route ${allowed.join('/')} ${path}`)
  }

  /** 单一方法的简写。 */
  const route = (method, name, handler) => routeAny([method], name, handler)

  route('GET', 'status', () => ({ body: service.snapshot(reloader) }))

  // 配置读写：给插件详情页里的表单用。
  //
  // GET 返回「生效值 + 出厂默认值」，界面据此填表单、并把默认值当作占位提示；
  // POST 走 configEditor 写进 profile，成功后新的设置立刻对下一次重启生效。
  // 配置读写：给插件详情页里的表单用。
  //
  // GET 返回「生效值 + 出厂默认值」，界面据此填表单、并把默认值当作占位提示；
  // POST 走 configEditor 写进 profile，成功后新的设置立刻对下一次重启生效。
  //
  // 注意：一个路径只能注册一次。webServer.register 用 kind:'exact' 时按路径匹配，
  // 同一路径注册两个 handler 会让后一个覆盖前一个 —— 之前把 GET 和 POST 分别
  // 注册，结果 GET 被 POST 顶掉，读配置就返回 405。所以方法分发放在 handler 里。
  routeAny(['GET', 'POST'], 'config', async (req, raw) => {
    if (req.method === 'GET') {
      return { body: service.configSnapshot() }
    }

    let body
    try {
      body = raw === '' ? {} : JSON.parse(raw)
    } catch {
      return { status: 400, body: { ok: false, error: { code: 'bad-json', message: '请求内容不是合法 JSON' } } }
    }

    // 只接受白名单字段，多余的一律丢掉，避免界面误把别的插件配置写进来。
    const patch = {}
    if (body.waitSeconds !== undefined) {
      const n = Number(body.waitSeconds)
      if (!Number.isFinite(n)) {
        return { status: 400, body: { ok: false, error: { code: 'bad-value', message: '等待秒数必须是数字' } } }
      }
      if (n < 3 || n > 300) {
        return { status: 400, body: { ok: false, error: { code: 'out-of-range', message: '等待秒数需要在 3 到 300 之间' } } }
      }
      patch.waitSeconds = Math.round(n)
    }

    if (body.messages !== undefined) {
      if (body.messages === null || typeof body.messages !== 'object' || Array.isArray(body.messages)) {
        return { status: 400, body: { ok: false, error: { code: 'bad-value', message: '文案必须是一个对象' } } }
      }
      const allowed = Object.keys(DEFAULTS.messages)
      const messages = {}
      for (const key of allowed) {
        const value = body.messages[key]
        if (value === undefined) continue
        if (typeof value !== 'string') {
          return {
            status: 400,
            body: { ok: false, error: { code: 'bad-value', message: `文案 ${key} 必须是文本` } },
          }
        }
        messages[key] = value.trim().slice(0, 200)
      }
      patch.messages = messages
    }

    const saved = await savePluginConfig(ctx, patch)
    if (!saved.ok) {
      return { status: 500, body: { ok: false, error: { code: 'save-failed', message: saved.error } } }
    }

    // 同步刷新内存里的设置，下一次点重启立刻用新值，不需要重启宿主。
    service.applySettings({ ...service.settings, ...patch, messages: { ...service.settings.messages, ...(patch.messages ?? {}) } })
    logger('[dsh-reload-and-restart] 配置已保存')
    return { body: { ok: true, config: service.configSnapshot() } }
  })

  route('POST', 'reload', async () => {
    if (reloader === null) {
      return {
        status: 501,
        body: { ok: false, error: { code: 'unsupported', message: '宿主没有提供热重载接口' } },
      }
    }
    service.lock('重载')
    try {
      const result = await reloader.reload()
      const partial = !!(result && result.partial)
      service.record({ action: 'reload', ok: true, via: reloader.describe(), partial })
      return {
        body: {
          ok: true,
          action: 'reload',
          via: reloader.describe(),
          partial,
          pending: partial ? result.pending : 0,
          reason: partial ? result.reason : '',
        },
      }
    } catch (error) {
      service.record({ action: 'reload', ok: false, message: error?.message ?? String(error) })
      return {
        status: 500,
        body: { ok: false, error: { code: 'reload-failed', message: error?.message ?? String(error) } },
      }
    } finally {
      service.unlock()
    }
  })

  route('POST', 'restart', () => {
    service.lock('重启')
    try {
      launchRestart(service, logger)
      service.record({ action: 'restart', ok: true, command: service.settings.restartCommand })
      // 脚本会在几十毫秒内杀掉本进程，这个响应只是让界面知道「已接受」。
      return {
        status: 202,
        body: { ok: true, accepted: true, command: service.settings.restartCommand },
      }
    } catch (error) {
      service.unlock()
      return {
        status: 500,
        body: { ok: false, error: { code: error?.code ?? 'restart-failed', message: error?.message ?? String(error) } },
      }
    }
  })

  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // 卸载阶段忽略
      }
    }
  }
}
