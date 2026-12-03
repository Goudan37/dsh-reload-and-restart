/**
 * dsh-reload-and-restart — 部署重启脚本。
 *
 * 插件本身管界面和路由，真正干活的是 external 的 PowerShell worker。市场用户
 * 装了插件之后没有那个脚本，所以这里负责把它从包内 `runtime/` 铺到用户目录，
 * 并建好快捷方式。
 *
 * 放在用户目录而不是插件目录的原因：插件装在 node_modules 里，升级时整个目录
 * 会被替换，放在那里等于每次升级都丢配置和图片。
 *
 * @module dsh-reload-and-restart/lib/deploy
 */

import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 包内脚本目录。 */
function runtimeDir() {
  // lib/deploy.js -> ../runtime
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'runtime')
}

/** 默认部署目录。 */
export function defaultDataDir() {
  const home = process.env.USERPROFILE || homedir()
  return join(home, '.dsh', 'reload-restart')
}

/** 部署完成后的快捷方式路径，也就是 restartCommand 的默认值。 */
export function defaultLauncher(dataDir) {
  return join(dataDir, 'restart.lnk')
}

/**
 * Windows 快捷方式：目标 wscript.exe，参数是 vbs 路径。
 *
 * 用 PowerShell 的 WScript.Shell COM 对象创建 —— Node 没有原生 API，而这一句
 * 比引入一个依赖划算。失败不抛错，交给上层决定是否降级。
 */
function createShortcut(lnkPath, vbsPath, logger) {
  const script = [
    '$ws = New-Object -ComObject WScript.Shell;',
    `$s = $ws.CreateShortcut('${lnkPath.replace(/'/g, "''")}');`,
    `$s.TargetPath = '${join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe')}';`,
    `$s.Arguments = '"${vbsPath.replace(/"/g, '""')}"';`,
    `$s.WorkingDirectory = '${dirname(vbsPath).replace(/'/g, "''")}';`,
    '$s.WindowStyle = 7;',
    '$s.Save()',
  ].join(' ')

  try {
    const ps = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const result = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      encoding: 'utf8',
      windowsHide: true,
    })
    if (result.status !== 0) {
      logger(`[dsh-reload-and-restart] 创建快捷方式失败：${(result.stderr || '').trim()}`)
      return false
    }
    return existsSync(lnkPath)
  } catch (error) {
    logger(`[dsh-reload-and-restart] 创建快捷方式异常：${error?.message ?? String(error)}`)
    return false
  }
}

/**
 * 把脚本铺到用户目录并建好快捷方式。
 *
 * 每次都覆盖脚本文件（升级后需要新版本），但**绝不覆盖** config.json、logs
 * 和 images —— 那些是用户的东西。
 *
 * @returns {{ ok: boolean, dataDir: string, launcher: string, error?: string }}
 */
export function deploy({ dataDir = defaultDataDir(), exePath = '', logger = () => {} } = {}) {
  const source = runtimeDir()
  const result = { ok: false, dataDir, launcher: defaultLauncher(dataDir), error: '' }

  if (!existsSync(source)) {
    result.error = `插件包缺少 runtime 目录：${source}`
    return result
  }

  try {
    mkdirSync(dataDir, { recursive: true })
    mkdirSync(join(dataDir, 'images'), { recursive: true })
    mkdirSync(join(dataDir, 'logs'), { recursive: true })

    // 脚本每次覆盖：升级后要跑新版。用户数据（config.json / images / logs）不动。
    for (const name of readdirSync(source)) {
      if (!/\.(ps1|vbs)$/i.test(name)) continue
      copyFileSync(join(source, name), join(dataDir, name))
    }

    // 告诉 worker 该重启哪个程序。插件自己就是 DSH 进程，execPath 就是它。
    if (exePath !== '') {
      writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ exe: exePath }, null, 2), 'utf8')
    }

    const vbs = join(dataDir, 'restart-launch.vbs')
    if (!existsSync(vbs)) {
      result.error = 'runtime 里没有 restart-launch.vbs'
      return result
    }

    if (!createShortcut(result.launcher, vbs, logger)) {
      result.error = '没能创建快捷方式 restart.lnk'
      return result
    }

    result.ok = true
    return result
  } catch (error) {
    result.error = error?.message ?? String(error)
    return result
  }
}
