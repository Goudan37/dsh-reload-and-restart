# dsh-reload-and-restart

给 DeepSeek Harness 桌面界面左上角加两个按钮：**重载**、**重启**。重载走宿主内的热重载，重启交给外部脚本把进程整棵换掉。两个按钮解决的是两类不同的问题。

## 装

```
dsh plugin --profile desktop add dsh-reload-and-restart
```

装完重启 DSH，左上角就多两个按钮。插件市场里搜 `dsh-reload-and-restart` 也能装。

**装完即用**：重启需要的外部脚本由插件自动部署到 `~/.dsh/reload-restart/`（Windows 上是 `%USERPROFILE%\.dsh\reload-restart\`），并建好快捷方式，不需要你手动准备任何文件。

自己 clone 下来装的话按 profile 那套走：链到 `node_modules`，`dependencies` 里写 `link:`，`dsh.profile.bundles` 里加上名字，然后重启。别在仓库目录里跑 `pnpm install`，它会重解整棵依赖树，把你别的插件也装一遍。

## 两个按钮

**重载**只重载插件那一层，宿主进程不变，正在生成的回答不会中断。会丢的是输入框里还没发的草稿和滚动位置。

**重启**会结束所有正在生成的任务，关掉应用，等一会儿再重新打开。会话、工作区都在。

| 操作 | 后台生成 | 进程 | 耗时 |
| --- | --- | --- | --- |
| 重载 | 不受影响 | 不变 | 通常 1 秒内 |
| 重启 | 结束并重新启动 | 全部换掉 | 约 20 秒（可配） |

真正会打断回答的只有重启、点停止、宿主崩溃。重载不会。

## 重启窗口

点重启会弹一个小窗口：左边是倒计时，右边是图片，图片旁边的气泡里写一句话。

**点下去就开始关闭，没有等待，也没有「取消」这一步。** 早先版本在这里放过三秒缓冲和「关闭可取消」的提示，但那时杀进程已经排进队列，提示是假的，所以去掉了。

关窗、改窗口大小都不影响重启流程，窗口只负责显示进度。

## 换形象图片

插件**不打包任何美术素材**，形象由你自己放。默认位置是插件自动部署的那个目录：

```
%USERPROFILE%\.dsh\reload-restart\images\
  mascot.png
```

- 文件名用 `mascot.png`，也认 `mascot.jpg` / `.jpeg` / `.webp`
- 建议正方形，512×512 或 1024×1024，透明背景效果最好
- 换图就是覆盖这个文件，**下一次点重启立刻生效**，不用重启宿主
- 没有放图时，窗口显示一张白色占位图，不会报错也不会显示半截窗口

设置面板顶部会直接显示当前使用的是哪个文件、或者图片该放到哪个文件夹，复制路径就能去放。

如果你在配置里自定义了 `restartCommand`，`images` 目录就跟着那个脚本走（同一目录下）。

## 和 dsh-refresh-restart 的区别

这个插件是从 [dsh-refresh-restart](https://github.com/hulibuld/dsh-refresh-restart) 出发做的，但那边的两个动作是「刷新界面 / 重启」，这边换成了「重载 / 重启」，重启的实现路径也不同。

| | dsh-refresh-restart | dsh-reload-and-restart |
| --- | --- | --- |
| 第一个按钮 | 刷新界面（`location.reload`） | **重载**：调宿主 `hmr.reconcileProfile()`，真正重载插件树 |
| 重启怎么关应用 | 插件内派助手，等 20 秒优雅退出 | **外部脚本**直接结束进程树，不等待 |
| 关不掉时 | 默认不强杀，本次重启作废（`forceKill` 打开才杀） | 直接结束，没有「作废」分支 |
| 点重启 | 先弹确认框 | **不弹确认框，点一下就重启** |
| 重启期间的窗口 | 无 | 有倒计时窗口，显示进度 |
| 等待时长 | 固定等应用自己退出，超时 20 秒 | **可配置 3–300 秒** |
| 文案 | 固定 | **每一行都能改** |
| 改配置的方式 | 改 `cordis.patch.yml`，重启宿主生效 | **详情页面板里改，点保存立即生效** |

为什么重启不自己在插件里做：桌面版 DSH 的整棵进程树活在 Chromium 的 job object 里，带 kill-on-close。从树里派生的进程会跟着应用一起被回收，所以它只能把应用关掉，永远没机会再拉回来 —— 这是 Windows 上「点重启，窗口关了再也不开」的根因。本插件因此把重启交给外部脚本：脚本由 shell 启动，在 job object 之外。

## 配置

打开 **设置 → 插件 → dsh-reload-and-restart**，详情页的设置面板里可以直接改：

| 项 | 说明 |
| --- | --- |
| 倒数时长 | 关掉应用后等多久再打开，3–300 秒。太短端口可能还没释放 |
| 气泡里的话 | 重启窗口里气泡显示的文字 |
| 正在关闭 / 等待中 / 正在启动 / 已完成 / 出错了 | 左边那行标题 |

改完点 **保存**，下一次点重启立刻生效，**不需要重启宿主**。输入框留空表示使用内置文案，占位提示里会显示当前默认值。

也可以用 `cordis.patch.yml` 配，适合批量部署：

```yaml
- id: reload-restart
  name: dsh-reload-and-restart
  config:
    restartCommand: 'D:\path\to\restart-dsh.lnk'
    waitSeconds: 15
    messages:
      bubble: '又要起床加班了'
```

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `restartCommand` | 空 | 重启脚本路径。**留空 = 插件自动部署并接管**，装机即用；只有想用自己已有脚本时才填绝对路径 |
| `waitSeconds` | `15` | 关闭到重开之间等多久，3–300 秒 |
| `messages.*` | 空 | 各处文案，留空用内置的那句 |
| `restartWaitMs` | `0` | HTTP 响应写出后隔多久再拉起脚本 |
| `reloadDebounceMs` | `800` | 重载的防抖窗口 |

## 兼容性

macOS、Linux 的桌面版能重载；重启目前只在 Windows 上验证过，因为它依赖「外部脚本脱离 job object」这条路。浏览器里跑 `dsh web` 只能重载，重启得自己手动来。

重载依赖宿主的 `hmr.reconcileProfile()`（DSH 0.2.1 起提供）。没有这个接口的版本，重载按钮会直接说「不支持」，不会静默失败。

## 排障

**按钮没出现**：确认 profile 的 `dsh.profile.bundles` 里有插件名，然后重启。插件清单只在启动时读一次。

**按钮在但点了没反应**：打开浏览器控制台看有没有报错。多半是 client bundle 还是旧的 —— 改完插件代码要重启宿主，热更新不会重载 client。

**设置面板显示「读取配置失败」**：同上，宿主没加载新的 `lib`。

**重启后应用没回来**：看重启脚本同级的 `logs/restart.log`，里面按顺序记了结束进程、等待、重开每一步。日志停在某一步就说明卡在那儿。

**图片不显示**：确认文件在 `images` 目录下、名字是 `mascot.png`。日志里会写实际尝试过哪个路径。

## 安全

只注册 `127.0.0.1` 上的路由，校验 `Host` 头，挡 DNS rebinding。所有写操作是 POST，要带 `status` 响应里的随机 token，跨站 `Origin` 一律拒绝。不联网，不收集数据，不读会话内容。

## 致谢

这个插件站在两个项目肩上：

- **[dsh-refresh-restart](https://github.com/hulibuld/dsh-refresh-restart)**（作者 **Yuzhou**，MIT）—— 左上角两个按钮的槽位、避让系统菜单的定位逻辑、以及「重启必须在 job object 之外完成」这个关键判断，都来自这个插件。重载按钮的图标与交互也沿用了它的样式。
- **[DeepSeek-Balance-Whale-Widget](https://github.com/MeteorNOX/DeepSeek-Balance-Whale-Widget)**（作者 **MeteorNOX**）—— 重启窗口里那只鲸鱼形象出自这里。注意：本插件**不打包**该项目的任何美术素材，形象由用户自行放入 `images` 目录，因此不涉及素材的再分发。

## 许可

MIT。第三方素材不在本插件内，各自的许可见上方致谢。
