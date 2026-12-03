/**
 * dsh-reload-and-restart — 客户端部分。
 *
 * 两件事：
 *
 *   1) 左上角两个按钮（`shell.overlay` 槽）：重载 / 重启。
 *      重载走宿主 hmr.reconcileProfile()，进程不变、后台生成不中断；
 *      重启交给外部脚本，由脚本「杀进程 → 等待 → 重开」。
 *
 *   2) 插件详情页里的设置面板（`plugins.detail.section` 槽）：
 *      倒计时秒数和各处文案都能直接改，点保存即生效。
 *
 * 手写浏览器模块，没有构建步骤。React 来自页面自己的模块表。
 */

window.__ModuleLoader__.load({
  id: 'dsh-reload-and-restart',
  factory(require) {
    var module = { exports: {} }
    var exports = module.exports

    var React = require('react')
    var h = React.createElement
    var useState = React.useState
    var useEffect = React.useEffect
    var useRef = React.useRef

    var ROUTE = '/plugins/dsh-reload-and-restart'
    var SLOT = 'shell.overlay'
    var ID = 'dsh-reload-and-restart'
    var DETAIL_SLOT = 'plugins.detail.section'
    var DETAIL_ID = 'dsh-reload-and-restart-config'
    var SIZE = 28
    var GAP = 4
    var ROW = SIZE * 2 + GAP

    /* ------------------------------------------------------------------ *
     * 文案
     * ------------------------------------------------------------------ */

    var TEXT = {
      reloadTip: '重载（宿主内热重载插件树，正在生成的回答不会中断）',
      restartTip: '重启 DeepSeek Harness（结束后自动重新打开）',
      reloadDone: '已重载',
      restarting: '正在重启…窗口马上会关闭，稍后自动打开。',
    }

    /** 宿主返回的错误码 → 人话；认不出的码退回服务端原文。 */
    var ERROR_TEXT = {
      'bad-token': '授权已过期，刷新页面后再试一次',
      busy: '正在处理上一个操作，请稍等',
      'not-configured': '没有配置 restartCommand',
      'not-found': '重启脚本不存在，检查插件设置里的路径',
      unsupported: '当前 DSH 版本不支持热重载，请用「重启」',
      'reload-failed': '热重载失败',
      'bad-json': '提交的内容格式不对',
      'bad-value': '填写的值不合法',
      'out-of-range': '等待秒数超出允许范围',
      'save-failed': '保存失败',
    }

    function humanError(error) {
      if (!error) return '未知错误'
      var code = (error && error.code) || ''
      var mapped = ERROR_TEXT[code]
      var message = (error && error.message) || ''
      return mapped ? mapped + (message && message !== mapped ? '：' + message : '') : message || code || '未知错误'
    }

    /* ------------------------------------------------------------------ *
     * 请求
     * ------------------------------------------------------------------ */

    function fetchStatus() {
      return fetch(ROUTE + '/status', { credentials: 'same-origin' }).then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status)
        return res.json()
      })
    }

    function post(name, token, payload) {
      return fetch(ROUTE + '/' + name, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-dsh-reload-and-restart-key': token,
        },
        body: JSON.stringify(payload === undefined ? {} : payload),
      }).then(function (res) {
        return res.text().then(function (text) {
          var body = null
          try {
            body = text ? JSON.parse(text) : null
          } catch (ignored) {
            body = null
          }
          if (!res.ok || (body && body.ok === false)) {
            throw (body && body.error) || { code: '', message: 'HTTP ' + res.status }
          }
          return body || {}
        })
      })
    }

    function fetchConfig() {
      return fetch(ROUTE + '/config', { credentials: 'same-origin' }).then(function (res) {
        if (!res.ok) throw new Error('读取配置失败（HTTP ' + res.status + '）')
        return res.json()
      })
    }

    /* ------------------------------------------------------------------ *
     * 图标（16px，颜色跟随 currentColor）
     * ------------------------------------------------------------------ */

    function icon(children) {
      return h(
        'svg',
        {
          width: 16,
          height: 16,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
          style: { display: 'block' },
        },
        children,
      )
    }

    var RELOAD_ICON = icon([
      h('path', { key: 'arc', d: 'M21 12a9 9 0 1 1-2.64-6.36' }),
      h('path', { key: 'head', d: 'M21 3v5h-5' }),
    ])

    var RESTART_ICON = icon([
      h('path', { key: 'stem', d: 'M12 3v9' }),
      h('path', { key: 'arc', d: 'M6.6 6.6a9 9 0 1 0 12.8 0' }),
    ])

    /* ------------------------------------------------------------------ *
     * 样式（沿用宿主的别名变量，跟随主题）
     * ------------------------------------------------------------------ */

    function iconButtonStyle(hover, disabled) {
      return {
        width: SIZE,
        height: SIZE,
        flex: 'none',
        padding: 0,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        border: 'none',
        borderRadius: '6px',
        background: hover && !disabled ? 'var(--dsw-alias-interactive-bg-hover)' : 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        cursor: disabled ? 'default' : 'pointer',
        opacity: disabled ? 0.5 : 1,
        WebkitAppRegion: 'no-drag',
      }
    }

    function tipStyle(visible) {
      return {
        position: 'absolute',
        top: 'calc(100% + 6px)',
        left: '50%',
        transform: 'translateX(-50%)',
        whiteSpace: 'nowrap',
        padding: '2px 7px',
        borderRadius: 4,
        background: 'rgba(20,20,22,.88)',
        color: '#fff',
        fontSize: 11,
        lineHeight: '16px',
        opacity: visible ? 1 : 0,
        transition: 'opacity 120ms ease',
        pointerEvents: 'none',
        zIndex: 140,
        WebkitAppRegion: 'no-drag',
      }
    }

    function IconButton(props) {
      var hoverPair = useState(false)
      var hover = hoverPair[0]
      var setHover = hoverPair[1]
      var disabled = props.disabled === true
      var tip = typeof props.tip === 'string' ? props.tip : ''
      return h(
        'div',
        { style: { position: 'relative', display: 'inline-flex', flex: 'none' } },
        h(
          'button',
          {
            type: 'button',
            'aria-label': props.label,
            disabled: disabled,
            onClick: props.onClick,
            onMouseEnter: function () {
              setHover(true)
            },
            onMouseLeave: function () {
              setHover(false)
            },
            style: iconButtonStyle(hover, disabled),
          },
          props.children,
        ),
        tip === '' ? null : h('span', { 'aria-hidden': true, style: tipStyle(!disabled && hover) }, tip),
      )
    }

    /* ------------------------------------------------------------------ *
     * 左上角按钮
     * ------------------------------------------------------------------ */

    function Controls() {
      var posPair = useState(null)
      var pos = posPair[0]
      var setPos = posPair[1]
      var busyPair = useState('')
      var busy = busyPair[0]
      var setBusy = busyPair[1]
      var notePair = useState('')
      var note = notePair[0]
      var setNote = notePair[1]
      var statusPair = useState(null)
      var status = statusPair[0]
      var setStatus = statusPair[1]

      var ownRef = useRef(null)
      var timerRef = useRef(0)

      function flash(message, ms) {
        setNote(message)
        if (timerRef.current) clearTimeout(timerRef.current)
        timerRef.current = setTimeout(function () {
          setNote('')
        }, ms || 2800)
      }

      useEffect(function () {
        var alive = true
        fetchStatus()
          .then(function (s) {
            if (alive) setStatus(s)
          })
          .catch(function () {
            if (alive) setStatus(null)
          })
        return function () {
          alive = false
          if (timerRef.current) clearTimeout(timerRef.current)
        }
      }, [])

      // 固定定位：躲开左上角的两块「别人」。
      //
      // Windows 桌面端标题栏左侧有 preload 塞进来的「应用 / 编辑」菜单
      // （div[data-windows-menu]，内部是 shadow DOM），位置写死、插件拿不到坐标，
      // 只能反过来量它的盒子，把按钮排到右边去。
      useEffect(function () {
        var alive = true
        var frame = 0

        function isOurs(node) {
          for (var n = node; n && n !== document.documentElement; n = n.parentNode) {
            if (n.nodeType !== 1) break
            if (n.getAttribute && n.getAttribute('data-dsh-reload-and-restart') !== null) return true
          }
          return false
        }

        function freeAt(x, y) {
          try {
            var node = document.elementFromPoint(x, y)
            if (!node) return true
            if (isOurs(node)) return true
            if (node === document.body || node === document.documentElement) return true
            var cls = node.getAttribute && node.getAttribute('class')
            if (cls && (cls.indexOf('topStrip') >= 0 || cls.indexOf('drag') >= 0)) return true
            return false
          } catch (ignored) {
            return true
          }
        }

        function spotFree(left, top) {
          var mid = top + SIZE / 2
          return (
            freeAt(left + 5, mid) &&
            freeAt(left + SIZE - 5, mid) &&
            freeAt(left + SIZE + GAP + 5, mid) &&
            freeAt(left + ROW - 5, mid)
          )
        }

        function menuRight() {
          try {
            var menu = document.querySelector('[data-windows-menu]')
            if (menu === null) return 0
            var rect = menu.getBoundingClientRect()
            if (!rect || rect.width === 0) return 0
            return Math.round(rect.right)
          } catch (ignored) {
            return 0
          }
        }

        function measure() {
          if (!alive) return
          var top = 8
          var start = Math.max(8, menuRight() + 6)

          var own = ownRef.current
          var prev = own ? own.style.pointerEvents : ''
          if (own) own.style.pointerEvents = 'none'
          var left = start
          try {
            if (!spotFree(left, top)) {
              var limit = start + 400
              var shifted = start + 8
              while (shifted <= limit && !spotFree(shifted, top)) shifted += 8
              if (shifted <= limit) left = shifted
            }
          } finally {
            if (own) own.style.pointerEvents = prev
          }
          if (!alive) return
          setPos(function (previous) {
            if (previous !== null && previous.left === left && previous.top === top) return previous
            return { left: left, top: top }
          })
        }

        function schedule() {
          if (frame) cancelAnimationFrame(frame)
          frame = requestAnimationFrame(measure)
        }

        schedule()
        window.addEventListener('resize', schedule)
        var observer = null
        try {
          observer = new MutationObserver(schedule)
          observer.observe(document.body, { childList: true, subtree: true })
        } catch (ignored) {
          observer = null
        }
        return function () {
          alive = false
          if (frame) cancelAnimationFrame(frame)
          window.removeEventListener('resize', schedule)
          if (observer) observer.disconnect()
        }
      }, [])

      function doReload() {
        if (busy) return
        setBusy('reload')
        fetchStatus()
          .then(function (s) {
            setStatus(s)
            if (!s.reload || !s.reload.supported) {
              throw { code: 'unsupported', message: '' }
            }
            return post('reload', s.token)
          })
          .then(function (body) {
            flash(TEXT.reloadDone + (body && body.via ? '（' + body.via + '）' : ''))
            setTimeout(function () {
              try {
                window.location.reload()
              } catch (ignored) {
                // 忽略
              }
            }, 400)
          })
          .catch(function (error) {
            flash(humanError(error), 5000)
          })
          .then(function () {
            setBusy('')
          })
      }

      function doRestart() {
        if (busy) return
        // 不再弹确认框：点一下就直接重启。误触的代价很小（DSH 自己会重新打开），
        // 每次都要多点一次反而更烦。
        setBusy('restart')
        fetchStatus()
          .then(function (s) {
            setStatus(s)
            if (!s.restart || !s.restart.supported) {
              throw { code: 'not-configured', message: '' }
            }
            if (!s.restart.exists) {
              throw { code: 'not-found', message: s.restart.command }
            }
            return post('restart', s.token)
          })
          .then(function () {
            flash(TEXT.restarting, 15000)
          })
          .catch(function (error) {
            flash(humanError(error), 5000)
            setBusy('')
          })
      }

      var reloadDisabled = busy === 'restart'
      var restartDisabled = busy === 'restart' || busy === 'reload'
      var style = {
        position: 'fixed',
        left: (pos ? pos.left : 8) + 'px',
        top: (pos ? pos.top : 8) + 'px',
        display: 'flex',
        gap: GAP + 'px',
        alignItems: 'center',
        zIndex: 20,
        visibility: pos === null ? 'hidden' : 'visible',
        WebkitAppRegion: 'no-drag',
      }

      return h(
        'div',
        { ref: ownRef, style: style, 'data-dsh-reload-and-restart': '' },
        h(IconButton, { label: '重载', tip: TEXT.reloadTip, disabled: reloadDisabled, onClick: doReload }, RELOAD_ICON),
        h(IconButton, { label: '重启', tip: TEXT.restartTip, disabled: restartDisabled, onClick: doRestart }, RESTART_ICON),
        note === ''
          ? null
          : h(
              'div',
              {
                style: {
                  position: 'absolute',
                  top: 'calc(100% + 6px)',
                  left: 0,
                  whiteSpace: 'nowrap',
                  padding: '3px 8px',
                  borderRadius: 4,
                  background: 'rgba(20,20,22,.88)',
                  color: '#fff',
                  fontSize: 11,
                  lineHeight: '16px',
                },
              },
              note,
            ),
      )
    }

    /* ------------------------------------------------------------------ *
     * 详情页设置面板
     * ------------------------------------------------------------------ */

    var FIELDS = [
      { key: 'bubble', label: '气泡里的话', hint: '重启窗口里，图片旁边气泡显示的文字' },
      { key: 'stopping', label: '正在关闭', hint: '开始结束应用时左边的标题' },
      { key: 'waiting', label: '等待中', hint: '关闭后等待重新打开时的标题' },
      { key: 'launching', label: '正在启动', hint: '重新打开应用时的标题' },
      { key: 'ready', label: '已完成', hint: '应用起来之后的标题' },
      { key: 'failed', label: '出错了', hint: '重启失败时显示的标题' },
    ]

    var s = {
      wrap: { display: 'flex', flexDirection: 'column', gap: '14px', padding: '16px 0 8px' },
      title: { fontSize: 14, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      desc: {
        fontSize: 12,
        lineHeight: '18px',
        color: 'var(--dsw-alias-label-secondary)',
      },
      row: { display: 'flex', flexDirection: 'column', gap: '6px' },
      label: { fontSize: 13, color: 'var(--dsw-alias-label-primary)' },
      hint: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' },
      input: {
        width: '100%',
        boxSizing: 'border-box',
        height: 32,
        padding: '0 10px',
        fontSize: 13,
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        outline: 'none',
      },
      numberRow: { display: 'flex', alignItems: 'center', gap: '8px' },
      number: {
        width: 88,
        boxSizing: 'border-box',
        height: 32,
        padding: '0 10px',
        fontSize: 13,
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        outline: 'none',
      },
      actions: { display: 'flex', alignItems: 'center', gap: '10px', paddingTop: '4px' },
      save: {
        height: 32,
        padding: '0 16px',
        fontSize: 13,
        borderRadius: 6,
        border: 'none',
        background: 'var(--dsw-alias-label-primary)',
        color: 'var(--dsw-alias-bg-base)',
        cursor: 'pointer',
        font: 'inherit',
      },
      saveDisabled: { opacity: 0.5, cursor: 'default' },
      notice: {
        fontSize: 12,
        lineHeight: '18px',
        padding: '10px 12px',
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-secondary)',
        display: 'flex',
        flexDirection: 'column',
        gap: '4px',
      },
      noticeTitle: { fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      noticeBody: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' },
      noticePath: {
        fontFamily: 'ui-monospace, Consolas, monospace',
        fontSize: 11,
        wordBreak: 'break-all',
        padding: '3px 6px',
        borderRadius: 4,
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        userSelect: 'all',
      },
      status: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      statusError: { fontSize: 12, color: 'var(--dsw-alias-label-error, #d94a4a)' },
    }

    function SettingsPanel() {
      var configPair = useState(null)
      var config = configPair[0]
      var setConfig = configPair[1]

      var formPair = useState({ waitSeconds: '', messages: {} })
      var form = formPair[0]
      var setForm = formPair[1]

      var msgPair = useState('')
      var message = msgPair[0]
      var setMessage = msgPair[1]

      var errPair = useState('')
      var error = errPair[0]
      var setError = errPair[1]

      var savingPair = useState(false)
      var saving = savingPair[0]
      var setSaving = savingPair[1]

      function hydrate(next) {
        var values = (next && next.values) || {}
        var messages = values.messages || {}
        var filled = {}
        for (var i = 0; i < FIELDS.length; i++) {
          filled[FIELDS[i].key] = messages[FIELDS[i].key] || ''
        }
        setConfig(next)
        setForm({
          waitSeconds: String(values.waitSeconds == null ? '' : values.waitSeconds),
          messages: filled,
        })
      }

      useEffect(function () {
        var alive = true
        fetchConfig()
          .then(function (next) {
            if (alive) hydrate(next)
          })
          .catch(function (e) {
            if (alive) setError(e.message)
          })
        return function () {
          alive = false
        }
      }, [])

      function onSave() {
        if (saving || config === null) return
        var seconds = Number(form.waitSeconds)
        if (!Number.isFinite(seconds)) {
          setError('倒数时长需要填一个数字')
          setMessage('')
          return
        }
        setSaving(true)
        setError('')
        setMessage('')
        fetchStatus()
          .then(function (status) {
            return post('config', status.token, {
              waitSeconds: Math.round(seconds),
              messages: form.messages,
            })
          })
          .then(function (body) {
            if (body && body.config) hydrate(body.config)
            setMessage('已保存，下次点「重启」就生效')
          })
          .catch(function (e) {
            setError(humanError(e))
          })
          .then(function () {
            setSaving(false)
          })
      }

      if (config === null) {
        return h(
          'div',
          { style: s.wrap },
          h('div', { style: error === '' ? s.status : s.statusError }, error === '' ? '正在读取设置…' : error),
        )
      }

      var limits = (config.limits && config.limits.waitSeconds) || { min: 3, max: 300 }

      return h(
        'div',
        { style: s.wrap },
        h('div', { style: s.title }, '重启外观'),

        // 形象图片由用户自己放：本插件不打包任何美术素材。这里把目录路径直接
        // 摊在界面上，用户复制就能找到地方，不用翻文档。
        // 三种来源分别说清楚：自己的图 / 小鲸鱼挂件 / 都没有。
        (function () {
          var m = config.mascot || {}
          var title
          var body
          if (m.source === 'custom') {
            title = '正在使用你自己的图片'
            body = m.file
          } else if (m.source === 'widget') {
            title = '正在使用小鲸鱼挂件的形象'
            body = '你装了 dsh-whale-widget，就直接用它的图。想换成自己的就把图片放进下面这个文件夹：'
          } else {
            title = '还没有图片'
            body = '把图片放进下面这个文件夹，命名为 mascot.png，下次重启就生效：'
          }
          return h(
            'div',
            { style: s.notice },
            h('div', { style: s.noticeTitle }, title),
            h('div', { style: s.noticeBody }, body),
            h('div', { style: s.noticePath }, m.dir || '（重启脚本路径未配置）'),
            m.source === 'none'
              ? h('div', { style: s.noticeBody }, '也支持 mascot.jpg / .jpeg / .webp，建议正方形、透明背景。没有图片时显示白色占位图。')
              : null,
            m.source === 'widget'
              ? h('div', { style: s.noticeBody }, '放了自己的图之后，自己的图优先。')
              : null,
          )
        })(),
        h(
          'div',
          { style: s.desc },
          '点「重启」时会弹出一个窗口：左边是倒计时，右边是你放的图片，图片气泡里写着下面这句话。改完点保存，下次重启就生效。',
        ),

        h(
          'div',
          { style: s.row },
          h('label', { style: s.label }, '倒数时长'),
          h(
            'div',
            { style: s.numberRow },
            h('input', {
              type: 'number',
              min: limits.min,
              max: limits.max,
              style: s.number,
              value: form.waitSeconds,
              onChange: function (e) {
                setForm(Object.assign({}, form, { waitSeconds: e.target.value }))
              },
            }),
            h('span', { style: s.hint }, '秒（' + limits.min + '–' + limits.max + '，太快端口可能还没释放）'),
          ),
        ),

        FIELDS.map(function (field) {
          var fallback = (config.defaults && config.defaults.messages && config.defaults.messages[field.key]) || ''
          return h(
            'div',
            { key: field.key, style: s.row },
            h('label', { style: s.label }, field.label),
            h('input', {
              type: 'text',
              style: s.input,
              value: form.messages[field.key] || '',
              placeholder: fallback === '' ? '留空则用内置文案' : '留空则用：' + fallback,
              onChange: function (e) {
                var next = Object.assign({}, form.messages)
                next[field.key] = e.target.value
                setForm(Object.assign({}, form, { messages: next }))
              },
            }),
            h('span', { style: s.hint }, field.hint),
          )
        }),

        h(
          'div',
          { style: s.actions },
          h(
            'button',
            {
              type: 'button',
              style: Object.assign({}, s.save, saving ? s.saveDisabled : null),
              disabled: saving,
              onClick: onSave,
            },
            saving ? '保存中…' : '保存',
          ),
          message !== '' ? h('span', { style: s.status }, message) : null,
          error !== '' ? h('span', { style: s.statusError }, error) : null,
        ),
      )
    }

    /* ------------------------------------------------------------------ *
     * 注册
     * ------------------------------------------------------------------ */

    function resolveSlots(ctx) {
      try {
        if (ctx && ctx.slots && typeof ctx.slots.register === 'function') return ctx.slots
      } catch (ignored) {
        // 属性访问抛错就往下试
      }
      try {
        if (ctx && typeof ctx.get === 'function') {
          var viaGet = ctx.get('slots')
          if (viaGet && typeof viaGet.register === 'function') return viaGet
        }
      } catch (ignored) {
        // 两种都拿不到就放弃
      }
      return null
    }

    function apply(ctx) {
      var slots = resolveSlots(ctx)
      if (slots === null) {
        console.warn('[dsh-reload-and-restart] the client has no slots service; nothing to render')
        return
      }

      function mountOverlay() {
        try {
          var reg = function () {
            return slots.register({ name: SLOT, id: ID, order: 15, registrant: ID }, Controls)
          }
          if (typeof slots.inject === 'function') slots.inject(ID + ':overlay', reg)
          else reg()
        } catch (error) {
          console.warn('[dsh-reload-and-restart] failed to register the overlay', error)
        }
      }

      function mountDetail() {
        try {
          var reg = function () {
            return slots.register(
              { name: DETAIL_SLOT, id: DETAIL_ID, order: 80, registrant: ID },
              function (ownerProps) {
                // 只在「本插件自己的详情页」里出现。
                //
                // 不要求 name 与包名逐字相等：DSH 在 github: 安装、link 安装、
                // 市场安装下给出的 subject.pkg.name 不完全一致（有时是包名，
                // 有时带来源前缀）。只认精确相等会让面板在换了安装方式后整个
                // 消失。这里放宽成「等于包名 或 名字里含 reload…restart」，
                // 既能命中自己，也不会跑到别的插件详情页上去。
                var pkg = ownerProps && ownerProps.subject && ownerProps.subject.pkg
                var name = pkg && pkg.name ? String(pkg.name) : ''
                var mine =
                  name === ID ||
                  name.indexOf('reload-and-restart') >= 0 ||
                  name.indexOf('reload-restart') >= 0
                if (!mine) return null
                return h(SettingsPanel)
              },
            )
          }
          if (typeof slots.inject === 'function') slots.inject(ID + ':detail', reg)
          else reg()
        } catch (error) {
          console.warn('[dsh-reload-and-restart] failed to register the settings panel', error)
        }
      }

      try {
        if (typeof ctx.effect === 'function') {
          // 每个 effect 只登记一次挂载、只返回自己的清理函数。
          //
          // 早先把「移除两个 slot」放在一个独立的 effect 里，它注册完就立刻
          // 执行了清理，把刚挂上去的按钮一起撤掉 —— 设置面板还在（它挂得晚），
          // 左上角按钮却没了。
          ctx.effect(function () {
            mountOverlay()
            return function () {
              try {
                if (typeof slots.remove === 'function') slots.remove(SLOT, ID)
              } catch (ignored) {
                // 宿主不允许移除时忽略
              }
            }
          }, 'dsh-reload-and-restart: overlay')

          ctx.effect(function () {
            mountDetail()
            return function () {
              try {
                if (typeof slots.remove === 'function') slots.remove(DETAIL_SLOT, DETAIL_ID)
              } catch (ignored) {
                // 宿主不允许移除时忽略
              }
            }
          }, 'dsh-reload-and-restart: detail')
          return
        }
      } catch (error) {
        console.warn('[dsh-reload-and-restart] ctx.effect unavailable, mounting directly', error)
      }
      mountOverlay()
      mountDetail()
    }

    exports.apply = apply
    exports.inject = ['slots']
    return module.exports
  },
})
