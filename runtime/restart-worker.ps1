# DSH restart worker: mascot HUD with a live countdown.
#
# Started through a .lnk by restart-dsh.bat (see that file for why a shortcut is
# required: the worker must not be a child of the process tree it will kill).
#
# Rendering - two layered windows stacked on each other:
#
#   1) mascot window  ARGB bitmap holding only the artwork, pushed through
#                     UpdateLayeredWindow so untouched pixels are truly see-through.
#   2) text window    same technique, drawing the countdown and the bubble lines
#                     into its own bitmap.
#
# Why two windows and not child Labels: a layered window's content is the pushed
# bitmap and nothing else - child controls are never drawn, which is what made an
# earlier attempt show the mascot with no text at all. Why not TransparencyKey on
# one window: keying punches out every pixel near that colour, so the anti-aliased
# edges of the PNG AND of the glyphs turn into coloured fringes.
#
# The countdown runs on a WinForms Timer on the UI thread, so the window keeps
# repainting and the number ticks down instead of freezing.
#
# Closing the window before the kill phase ABORTS the restart (see FormClosing).
#
# Saved as UTF-8 WITH BOM: Windows PowerShell 5.1 decodes BOM-less files as ANSI.

$ErrorActionPreference = 'Continue'

# 日志与状态放在脚本同级：脚本部署到哪，日志就在哪，不写死盘符。
$logDir    = Join-Path $PSScriptRoot 'logs'
$log       = Join-Path $logDir 'restart.log'
$stateFile = Join-Path $logDir 'restart-state.json'

# 要重启哪个程序由插件通过 config.json 告知（它自己就是 DSH 进程，知道 exe 在哪），
# 所以这里不能写死路径。读不到就退回常见安装位置，全都找不到才报错退出。
$exe = ''

# 形象图片，按优先级找：
#
#   1) 用户自己放的：images 目录下的 mascot.png（.jpg/.jpeg/.webp 也认）
#   2) 用户装了 dsh-whale-widget：直接用它的鲸鱼图，装了就该用上
#   3) 都没有：画一张白色占位图
#
# 本插件不打包任何美术素材，所以第 2 条是"读用户已安装的插件"，不涉及再分发。
$imageDir   = Join-Path $PSScriptRoot 'images'
$mascotPath = ''
$mascotFrom = ''

foreach ($candidate in @('mascot.png', 'mascot.jpg', 'mascot.jpeg', 'mascot.webp')) {
    $full = Join-Path $imageDir $candidate
    if (Test-Path $full) { $mascotPath = $full; $mascotFrom = 'custom'; break }
}

if ($mascotPath -eq '') {
    # 鲸鱼挂件装在 profile 的 node_modules 里，路径随 DSH_HOME 走，按常见位置找。
    $whaleCandidates = @()
    if ($env:DSH_HOME) {
        $whaleCandidates += (Join-Path $env:DSH_HOME 'profiles\desktop\node_modules\dsh-whale-widget\assets\DSniang02.png')
    }
    if ($env:USERPROFILE) {
        $whaleCandidates += (Join-Path $env:USERPROFILE '.dsh\profiles\desktop\node_modules\dsh-whale-widget\assets\DSniang02.png')
        $whaleCandidates += (Join-Path $env:USERPROFILE '.dsh\profiles\desktop\node_modules\dsh-whale-widget\assets\DSniang1.png')
    }
    foreach ($probe in $whaleCandidates) {
        if (Test-Path $probe) { $mascotPath = $probe; $mascotFrom = 'whale-widget'; break }
    }
}

if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }

function Write-Log([string]$message) {
    $line = ('[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message)
    Add-Content -Path $log -Value $line -Encoding UTF8
}

# ---- 目标程序 ----
#
# 优先读 config.json 里的 exe（插件用 process.execPath 写进去，一定是对的）。
# 没有就试几个常见安装位置；再找不到就明确报错，而不是拿错误路径去结束进程。
$configFile = Join-Path $PSScriptRoot 'config.json'
if (Test-Path $configFile) {
    try {
        $cfg = Get-Content -LiteralPath $configFile -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($cfg.exe -is [string] -and $cfg.exe -ne '') { $exe = $cfg.exe }
    } catch {
        Write-Log ('config.json unreadable: ' + $_.Exception.Message)
    }
}

if ($exe -eq '' -or -not (Test-Path $exe)) {
    foreach ($probe in @(
        (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\DeepSeek Harness.exe'),
        (Join-Path $env:ProgramFiles 'DeepSeek Harness\DeepSeek Harness.exe')
    )) {
        if (Test-Path $probe) { $exe = $probe; break }
    }
}

if ($exe -eq '' -or -not (Test-Path $exe)) {
    Write-Log 'ERROR cannot locate DeepSeek Harness.exe; put its path in config.json'
    exit 1
}
Write-Log ('target: ' + $exe)

function Write-State([string]$phase, [string]$detail) {
    $payload = [ordered]@{
        phase  = $phase
        detail = $detail
        at     = [int64]((Get-Date).ToUniversalTime() - [datetime]'1970-01-01').TotalMilliseconds
    }
    try { $payload | ConvertTo-Json -Compress | Set-Content -Path $stateFile -Encoding UTF8 } catch { }
}

# ---- settings -------------------------------------------------------------
$graceSeconds = 15
$settingsFile = Join-Path $logDir 'restart-settings.json'
if (Test-Path $settingsFile) {
    try {
        $settings = Get-Content -LiteralPath $settingsFile -Raw -Encoding UTF8 | ConvertFrom-Json
        $raw = [int]$settings.waitSeconds
        if ($raw -ge 3 -and $raw -le 300) { $graceSeconds = $raw }
    } catch { }
}

$script:bubbleText        = '又要起床加班了'
$script:msgStopping        = '又要起床加班了'
$script:msgStoppingDetail  = 'T-T'
$script:msgWaiting         = '再等一会儿…'
$script:msgWaitingDetail   = 'T-T'
$script:msgLaunching       = '又要起床加班了'
$script:msgLaunchingDetail = 'T-T'
$script:msgReady           = '又要起床加班了'
$script:msgReadyDetail     = 'T-T'
$script:msgFailed          = '又要起床加班了'
$script:msgFailedDetail    = 'T-T'

if ($settings -and $settings.messages) {
    $m = $settings.messages
    if ($m.bubble)          { $script:bubbleText         = [string]$m.bubble }
    if ($m.stopping)        { $script:msgStopping        = [string]$m.stopping }
    if ($m.stoppingDetail)  { $script:msgStoppingDetail  = [string]$m.stoppingDetail }
    if ($m.waiting)         { $script:msgWaiting         = [string]$m.waiting }
    if ($m.waitingDetail)   { $script:msgWaitingDetail   = [string]$m.waitingDetail }
    if ($m.launching)       { $script:msgLaunching       = [string]$m.launching }
    if ($m.launchingDetail) { $script:msgLaunchingDetail = [string]$m.launchingDetail }
    if ($m.ready)           { $script:msgReady           = [string]$m.ready }
    if ($m.readyDetail)     { $script:msgReadyDetail     = [string]$m.readyDetail }
    if ($m.failed)          { $script:msgFailed          = [string]$m.failed }
    if ($m.failedDetail)    { $script:msgFailedDetail    = [string]$m.failedDetail }
}

Write-Log ("worker start (grace=" + $graceSeconds + "s)")
Write-State 'starting' ''

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# Declare DPI awareness before any window is created. Without it the process
# reports 2048x1152 logical pixels on this 125%-scaled display while
# UpdateLayeredWindow works in physical pixels (2768x1280), so the bitmap lands
# offset from the window and the two layers drift apart.
Add-Type -ReferencedAssemblies System.Runtime.InteropServices -TypeDefinition @'
using System.Runtime.InteropServices;
public static class NativeDpi
{
    [DllImport("shcore.dll")]
    private static extern int SetProcessDpiAwareness(int value);
    // 2 = PROCESS_PER_MONITOR_DPI_AWARE. Best effort: shcore.dll is missing on
    // very old builds and the failure is harmless there.
    public static int Set(int value)
    {
        try { return SetProcessDpiAwareness(value); } catch { return -1; }
    }
}
'@
try { [NativeDpi]::Set(2) | Out-Null } catch { }
Add-Type -ReferencedAssemblies System.Drawing, System.Windows.Forms -TypeDefinition @'
using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public static class Layer
{
    [StructLayout(LayoutKind.Sequential)] private struct POINT { public int X; public int Y; }
    [StructLayout(LayoutKind.Sequential)] private struct SIZE { public int cx; public int cy; }
    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    private struct BF { public byte op; public byte flags; public byte alpha; public byte fmt; }

    [DllImport("user32.dll")] private static extern IntPtr GetDC(IntPtr h);
    [DllImport("user32.dll")] private static extern int ReleaseDC(IntPtr h, IntPtr d);
    [DllImport("gdi32.dll")] private static extern IntPtr CreateCompatibleDC(IntPtr d);
    [DllImport("gdi32.dll")] private static extern bool DeleteDC(IntPtr d);
    [DllImport("gdi32.dll")] private static extern IntPtr SelectObject(IntPtr d, IntPtr o);
    [DllImport("gdi32.dll")] private static extern bool DeleteObject(IntPtr o);
    [DllImport("user32.dll", SetLastError = true)] private static extern int GetWindowLong(IntPtr h, int i);
    [DllImport("user32.dll", SetLastError = true)] private static extern int SetWindowLong(IntPtr h, int i, int v);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool UpdateLayeredWindow(IntPtr h, IntPtr dst, ref POINT pd, ref SIZE sz,
        IntPtr src, ref POINT ps, int key, ref BF b, int f);

    public static void Enable(Form form)
    {
        int style = GetWindowLong(form.Handle, -20);
        SetWindowLong(form.Handle, -20, style | 0x00080000);
    }

    public static void Push(Form form, Bitmap bmp, int x, int y)
    {
        IntPtr screen = GetDC(IntPtr.Zero);
        IntPtr mem = CreateCompatibleDC(screen);
        IntPtr hb = bmp.GetHbitmap(Color.FromArgb(0));
        IntPtr old = SelectObject(mem, hb);
        SIZE sz = new SIZE { cx = bmp.Width, cy = bmp.Height };
        POINT ps = new POINT { X = 0, Y = 0 };
        POINT pd = new POINT { X = x, Y = y };
        BF bf = new BF { op = 0, flags = 0, alpha = 255, fmt = 1 };
        UpdateLayeredWindow(form.Handle, screen, ref pd, ref sz, mem, ref ps, 0, ref bf, 2);
        SelectObject(mem, old);
        DeleteObject(hb);
        DeleteDC(mem);
        ReleaseDC(IntPtr.Zero, screen);
    }
}
'@

# ---------------------------------------------------------------------------
# Layout
# ---------------------------------------------------------------------------
# Fixed layout, no arithmetic: the mascot owns the right square, the countdown
# owns the left column. Nothing overlaps, so nothing can hide anything.
$winW = 760
$winH = 260

$mascotH = 256
$mascotW = 256
$mascotX = $winW - $mascotW - 2      # right edge
$mascotY = $winH - $mascotH - 2      # bottom aligned

# Left column anchors.
$countX = 30
$countY = 96
$subX   = 32
$subY   = 156
$barX   = 30
$barY   = 190
$barW   = 260

# Speech bubble inside DSniang02.png (1026x1026): the bubble occupies the
# upper-left of that square, its tail pointing down-right at the head. These
# fractions come from the artwork and only scale with $mascotW.
$bx = [int]($mascotX + $mascotW * 0.17)
$by = [int]($mascotY + $mascotH * 0.14)
$bw = [int]($mascotW * 0.60)
$bh = [int]($mascotH * 0.32)

function Load-Image([string]$path) {
    try {
        if ($path -and (Test-Path $path)) {
            $bytes = [IO.File]::ReadAllBytes($path)
            $ms = New-Object IO.MemoryStream(,$bytes)
            return [System.Drawing.Image]::FromStream($ms)
        }
    } catch {
        Write-Log ("image load failed: " + $path + " - " + $_.Exception.Message)
    }
    return $null
}

/**
 * 内置占位图：白色圆角底 + 一行提示。
 *
 * 用户没放图时用它。比什么都不画好 —— 一个空窗口会让人以为插件坏了。
 */
function New-Placeholder([int]$w, [int]$h) {
    $bmp = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
        $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
        $g.Clear([System.Drawing.Color]::Transparent)

        # 白色圆角底
        $path = New-Object System.Drawing.Drawing2D.GraphicsPath
        $d = 36
        $path.AddArc(2, 2, $d, $d, 180, 90)
        $path.AddArc($w - $d - 2, 2, $d, $d, 270, 90)
        $path.AddArc($w - $d - 2, $h - $d - 2, $d, $d, 0, 90)
        $path.AddArc(2, $h - $d - 2, $d, $d, 90, 90)
        $path.CloseFigure()
        $white = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::White)
        $g.FillPath($white, $path)
        $white.Dispose()
        $path.Dispose()

        $font = [System.Drawing.Font]::new('Microsoft YaHei UI', [single]15, [System.Drawing.FontStyle]::Bold)
        $ink = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(150, 160, 175))
        $fmt = New-Object System.Drawing.StringFormat
        $fmt.Alignment = [System.Drawing.StringAlignment]::Center
        $fmt.LineAlignment = [System.Drawing.StringAlignment]::Center
        $g.DrawString('放张图片在这里', $font, $ink, (New-Object System.Drawing.RectangleF(0, 0, $w, $h)), $fmt)
        $font.Dispose()
        $ink.Dispose()
        $fmt.Dispose()
    } finally {
        $g.Dispose()
    }
    return $bmp
}

$mascot = $null
if ($mascotPath -ne '') {
    $mascot = Load-Image $mascotPath
    if ($mascot -eq $null) {
        Write-Log ('image failed to load: ' + $mascotPath + ' - using the placeholder')
    } else {
        Write-Log ('image: ' + $mascotFrom + ' -> ' + $mascotPath)
    }
} else {
    Write-Log ('no custom image and no dsh-whale-widget - using the placeholder')
}

if ($mascot -eq $null) {
    $mascot = New-Placeholder $mascotW $mascotH
}

function New-Window {
    $f = New-Object System.Windows.Forms.Form
    $f.FormBorderStyle = 'None'
    $f.StartPosition = 'Manual'
    $f.TopMost = $true
    $f.ShowInTaskbar = $false
    $f.ClientSize = [System.Drawing.Size]::new($winW, $winH)
    # Centre on the working area (screen minus taskbar) in real pixels. With DPI
    # awareness on, Screen reports physical pixels, which is what
    # UpdateLayeredWindow expects too, so both layers line up on the same anchor.
    $wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
    $f.Location = New-Object System.Drawing.Point(
        [int]($wa.X + ($wa.Width - $winW) / 2),
        [int]($wa.Y + ($wa.Height - $winH) / 2))
    return $f
}

# ---- window 1: mascot ----
$wMascot = New-Window
$wMascot.Text = 'DeepSeek Harness - Restarting'
$canvasA = New-Object System.Drawing.Bitmap($winW, $winH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)

# 单一窗口、单张画布：文字与图片画在一起。
# 早先用两个窗口叠加，文字窗口虽然是透明的，但它整块矩形仍然盖住下面的大鱼；
# 合并到一张位图就没有这个问题，而且 GDI+ 的 AntiAliasGridFit 在 ARGB 位图上
# 渲染的文字是清晰的（已在 probe 中验证）。

$fCount   = [System.Drawing.Font]::new('Microsoft YaHei UI', [single]15, [System.Drawing.FontStyle]::Bold)
$fSub     = [System.Drawing.Font]::new('Microsoft YaHei UI', [single]10)
$fBubble  = [System.Drawing.Font]::new('Microsoft YaHei UI', [single]12, [System.Drawing.FontStyle]::Bold)
$fKaomoji = [System.Drawing.Font]::new('Microsoft YaHei UI', [single]9)
$brWhite  = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::White)
$brBlue     = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(96, 178, 255))
$brBlueSoft = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(130, 190, 250))
$brSub    = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(205, 215, 235))
$brInk    = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::Black)
$brSoft   = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::Black)
$brTrack  = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(70, 92, 120))
$brBar    = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(93, 176, 255))
$brHalo   = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(200, 0, 0, 0))

function Render-Frame([string]$countLine, [string]$subLine, [string]$bubbleLine, [string]$kaomoji, [int]$percent) {
    try {
        $g = [System.Drawing.Graphics]::FromImage($canvasA)
        $g.Clear([System.Drawing.Color]::Transparent)
        $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit

        # 1) mascot, right side, fixed square
        if ($mascot -ne $null) {
            $g.DrawImage($mascot, (New-Object System.Drawing.Rectangle($mascotX, $mascotY, $mascotW, $mascotH)))
        }

        # 2) LEFT column: the big countdown and one short caption. No kaomoji here -
        #    the kaomoji belongs to the bubble only.
        $g.DrawString($countLine, $fCount, $brBlue, [single]$countX, [single]$countY)
        if ($subLine -ne '') {
            $g.DrawString($subLine, $fSub, $brBlueSoft, [single]$subX, [single]$subY)
        }

        # 3) progress line under the caption
        $g.FillRectangle($brTrack, $barX, $barY, $barW, 4)
        $w = [int]($barW * [Math]::Max(0, [Math]::Min(100, $percent)) / 100.0)
        if ($w -gt 2) { $g.FillRectangle($brBar, $barX, $barY, $w, 4) }

        # 4) BUBBLE: phrase on top, kaomoji under it, pure black, centred.
        #    Skipped entirely when the mascot artwork is missing: text floating in
        #    empty space reads as a rendering bug, not as a fallback.
        $fmt = New-Object System.Drawing.StringFormat
        $fmt.Alignment = [System.Drawing.StringAlignment]::Center
        $fmt.LineAlignment = [System.Drawing.StringAlignment]::Center
        $headRect = New-Object System.Drawing.RectangleF($bx, ($by + $bh * 0.06), $bw, ($bh * 0.52))
        $kaoRect  = New-Object System.Drawing.RectangleF($bx, ($by + $bh * 0.58), $bw, ($bh * 0.34))
        if ($mascot -ne $null) {
            if ($bubbleLine -ne '') { $g.DrawString($bubbleLine, $fBubble, $brInk, $headRect, $fmt) }
            if ($kaomoji -ne '') { $g.DrawString($kaomoji, $fKaomoji, $brInk, $kaoRect, $fmt) }
        }

        $g.Dispose()
        [Layer]::Push($wMascot, $canvasA, $script:anchorX, $script:anchorY)
    } catch {
        Write-Log ("render failed: " + $_.Exception.Message)
    }
}

# Order matters. Enable() needs an HWND, so touch Handle first; a window that is
# already visible would paint its own background once before the bitmap arrives.
$null = $wMascot.Handle
[Layer]::Enable($wMascot)
$wMascot.Show()

# UpdateLayeredWindow takes the destination point explicitly; read it after Show
# so the value is the real on-screen position.
$script:anchorX = $wMascot.Left
$script:anchorY = $wMascot.Top

Render-Frame '' '' '' '' 0

# ---------------------------------------------------------------------------
# Drag: move both windows together.
# ---------------------------------------------------------------------------
$script:dragging = $false
$script:dragStart = $null
function Enable-Drag($ctrl) {
    $ctrl.Add_MouseDown({ param($s, $e) $script:dragging = $true; $script:dragStart = $e.Location })
    $ctrl.Add_MouseUp({ param($s, $e) $script:dragging = $false })
    $ctrl.Add_MouseMove({
        param($s, $e)
        if ($script:dragging -and $script:dragStart -ne $null) {
            $nx = $wMascot.Location.X + ($e.X - $script:dragStart.X)
            $ny = $wMascot.Location.Y + ($e.Y - $script:dragStart.Y)
            $script:anchorX = $nx
            $script:anchorY = $ny
            $wMascot.Location = New-Object System.Drawing.Point($nx, $ny)
            Render-Frame $script:countLine $script:subLine $script:bubbleLine $script:kaomoji $script:percent
        }
    })
}
Enable-Drag $wMascot

# ---------------------------------------------------------------------------
# Work state
# ---------------------------------------------------------------------------
$script:done = $false
$script:step = 0
$script:deadline = [DateTime]::MinValue
$script:countLine = ''
$script:subLine = ''
$script:bubbleLine = ''
$script:kaomoji = ''
$script:percent = 0

function Update-Hud([string]$phase, [string]$detail, [int]$percent, [int]$seconds, [string]$caption = '') {
    # Left column: the phase wording, with the seconds appended while waiting.
    # The kaomoji never appears here - it belongs to the bubble.
    # Left column shows a short stage word plus the seconds, NOT the configured
    # phrase: the bubble already shows that, and repeating it on both sides reads
    # like a rendering bug.
    $stage = $caption
    if ($stage -eq '') { $stage = $phase }
    if ($seconds -gt 0) { $script:countLine = $stage + '  ' + $seconds + 's' }
    else { $script:countLine = $stage }
    $script:subLine = ''  # one line is enough on the left

    # Bubble: the configured phrase, with the kaomoji underneath (never on the left).
    $script:bubbleLine = $script:bubbleText
    $script:kaomoji = $detail
    $script:percent = $percent
    Render-Frame $script:countLine $script:subLine $script:bubbleLine $script:kaomoji $percent
    [System.Windows.Forms.Application]::DoEvents()
}

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 200

function Finish-Hud {
    if ($script:done) { return }
    $script:done = $true
    $timer.Stop()
    $wMascot.Close()
    [System.Windows.Forms.Application]::ExitThread()
}

$timer.Add_Tick({
    try {
        if ($script:done) { return }

        # First tick runs immediately; afterwards settle into the normal cadence.
        if ($timer.Interval -lt 200) { $timer.Interval = 200 }

        switch ($script:step) {
            0 {
                # Close immediately. There used to be a 3-second buffer here that
                # claimed closing the window would cancel - it could not, the kill
                # had already been decided. A hint that lies is worse than no hint,
                # so the wait is gone and the window now just reports the shutdown.
                if (-not (Test-Path $exe)) {
                    Write-Log ("ERROR exe not found: " + $exe)
                    Update-Hud $script:msgFailed '找不到应用' 0 0 '找不到应用'
                    $script:deadline = (Get-Date).AddSeconds(3)
                    $script:step = 9
                    return
                }
                Update-Hud $script:msgStopping $script:msgStoppingDetail 3 0 '正在关闭'
                Write-Log 'killing DeepSeek Harness'
                $killed = 0
                Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | ForEach-Object {
                    try { $_.Kill(); $killed++ } catch { }
                }
                Write-Log ("killed " + $killed + " processes")
                Write-State 'quitting' ''
                $script:step = 1
                $script:deadline = (Get-Date).AddSeconds(20)
            }
            1 {
                $left = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)
                if ($left.Count -eq 0 -or (Get-Date) -gt $script:deadline) {
                    Write-Log ('processes cleared, left=' + $left.Count)
                    Write-State 'waiting' ''
                    $script:step = 2
                    $script:deadline = (Get-Date).AddSeconds($graceSeconds)
                }
            }
            2 {
                $remain = [int][Math]::Ceiling(($script:deadline - (Get-Date)).TotalSeconds)
                if ($remain -le 0) { $script:step = 3; return }
                $total = [Math]::Max(1, $graceSeconds)
                $pct = 20 + [int](52 * ($total - $remain) / $total)
                Update-Hud $script:msgWaiting $script:msgWaitingDetail $pct $remain '正在等待'
            }
            3 {
                Write-Log 'starting app'
                Write-State 'launching' ''
                Update-Hud $script:msgLaunching $script:msgLaunchingDetail 78 0 '正在启动'
                try {
                    # Launch DSH THROUGH EXPLORER, not with Start-Process.
                    #
                    # The worker itself runs inside a console (powershell.exe is a
                    # console program). Start-Process would make DSH inherit that
                    # console, so DSH would come back with a black window attached -
                    # and closing that window takes DSH down with it, because the
                    # console owns the whole process group.
                    #
                    # Explorer is outside that console and outside the app's job
                    # object, so a process it starts has no console and behaves
                    # exactly like the user double-clicking the app.
                    Start-Process -FilePath 'explorer.exe' -ArgumentList ('"' + $exe + '"')
                } catch {
                    Write-Log ("ERROR start failed: " + $_.Exception.Message)
                    Update-Hud $script:msgFailed '启动失败' 0 0 '启动失败'
                    $script:step = 9
                    $script:deadline = (Get-Date).AddSeconds(5)
                    return
                }
                $script:step = 4
                $script:deadline = (Get-Date).AddSeconds(30)
            }
            4 {
                $seen = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue).Count
                if ($seen -gt 0) {
                    Write-Log ("app is up (" + $seen + " processes)")
                    Write-State 'done' ''
                    Update-Hud $script:msgReady $script:msgReadyDetail 100 0 '启动完成'
                    $script:step = 9
                    $script:deadline = (Get-Date).AddSeconds(1)
                    return
                }
                if ((Get-Date) -gt $script:deadline) {
                    Write-Log 'ERROR app did not come up'
                    Write-State 'failed' 'not-up'
                    Update-Hud $script:msgFailed '请手动打开应用' 0 0 '未启动'
                    $script:step = 9
                    $script:deadline = (Get-Date).AddSeconds(5)
                    return
                }
                Update-Hud $script:msgLaunching $script:msgLaunchingDetail 88 0 '等待窗口'
            }
            9 {
                if ((Get-Date) -ge $script:deadline) { Finish-Hud }
            }
        }
    } catch {
        Write-Log ("tick error: " + $_.Exception.Message)
        Finish-Hud
    }
})

# Only the text window takes input, so closing it is the cancel gesture.
# The window is display-only while the restart runs.
#
# It used to accept a close during step 0 and report 'cancelled', but step 0 no
# longer waits, so there is no honest cancel window left - by the time a click
# lands the kill has started. Closing it silently killed the worker mid-way,
# which looked like the restart dying for no reason. So: refuse the close.
$wMascot.Add_FormClosing({
    param($sender, $eventArgs)
    if (-not $script:done) { $eventArgs.Cancel = $true }
})

# Fire once right away instead of waiting a full interval: the user just clicked
# Restart, and the close should begin now, not up to 200 ms later.
$timer.Interval = 1
$timer.Start()
try {
    [System.Windows.Forms.Application]::Run($wMascot)
} catch {
    Write-Log ("message loop failed: " + $_.Exception.Message)
}

try { $wMascot.Close() } catch { }
Write-Log 'worker done'
