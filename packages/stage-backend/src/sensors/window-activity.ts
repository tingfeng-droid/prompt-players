/**
 * 窗口与作息感知传感器（方案 6.2 / 契约 5.6）。
 *
 * 每 2 秒读一次前台进程名与窗口标题，映射为
 * writing / coding / browser / meeting_or_fullscreen / desktop；
 * 场景变化时产出 WINDOW_SCENE_CHANGED（fields 带 appName / windowTitle / scene）。
 *
 * 深夜守护：本地 01:00–05:59 仍检测到高频键鼠输入（距上次输入 <= 60 秒）时，
 * 只产出 LATE_NIGHT_ACTIVE（fields.localHour / idleMinutes）。
 * 契约 5.6 明确：**不做任何自动备份/快照写盘**（原方案 6.2 的备份功能已删除）。
 *
 * 默认探针走常驻 powershell.exe 子进程（GetForegroundWindow + GetWindowText +
 * 进程名 + GetLastInputInfo + 全屏矩形判断）；测试可注入 probe。
 */

import type { FactEvent, FactFields, WindowScene } from '@dsh-stage/protocol';
import { newId, truncate } from '../util';
import type {
  Sensor,
  SensorContext,
  WindowActivitySensorOptions,
  WindowProbe,
  WindowProbeResult,
} from './index';
import { isJsonObject, startPowerShellJsonStream, type PsJsonStream } from './ps-child';

export const DEFAULT_WINDOW_INTERVAL_MS = 2000;

/** 深夜守护窗口：本地 01:00（含）到 06:00（不含）。 */
export const NIGHT_START_HOUR = 1;
export const NIGHT_END_HOUR = 6;
/** 距上次键鼠输入 <= 该毫秒数视为「仍在高频操作」。 */
export const ACTIVE_IDLE_MS = 60_000;
/** 同一深夜连续在线时，重复提醒的最小间隔（避免每 2 秒刷屏）。 */
export const LATE_NIGHT_REPEAT_MS = 30 * 60_000;

const SCENE_LABELS: Record<WindowScene, string> = {
  writing: '写作',
  coding: '编程',
  browser: '浏览器',
  meeting_or_fullscreen: '会议/全屏',
  desktop: '桌面',
};

// ───────────────────────── 纯函数：场景分类 ─────────────────────────

const MEETING_PROCESS_RE =
  /^(zoom|zoommtg|teams|ms-teams|webex|webexmta|wemeetapp|wemeet|tencentmeeting|meeting)$/;
const MEETING_TITLE_RE =
  /(会议|會議|meeting|zoom|teams|webex|腾讯会议|飞书会议|钉钉会议|视频会议|在线会议|online meeting)/i;

const BROWSER_PROCESS_RE =
  /^(chrome|msedge|firefox|brave|arc|opera|opera_gx|vivaldi|360se|360chrome|qqbrowser|sogouexplorer|maxthon|safari|chromium|edge|browser)$/;

const CODING_PROCESS_RE =
  /^(code|code - insiders|cursor|windsurf|trae|void|idea64|idea|webstorm64|webstorm|pycharm64|pycharm|goland64|goland|rider64|rider|clion64|clion|phpstorm64|phpstorm|rubymine64|rubymine|datagrip64|datagrip|appcode|sublime_text|subl|atom|nvim|vim|gvim|emacs|devenv|qtcreator|notepad\+\+|windowsterminal|powershell|pwsh|cmd|conemu|alacritty|wezterm|kitty)$/;

const WRITING_PROCESS_RE =
  /^(winword|wps|wordpad|notepad|obsidian|typora|marktext|joplin|notion|logseq|yuque|write|writer|soffice|libreoffice)$/;

const CODING_TITLE_RE =
  /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|java|go|rs|rb|php|c|cc|cpp|h|hpp|cs|vue|svelte|json|yaml|yml|toml|sql|sh|ps1|css|scss|html?)\b|visual studio code|visual studio|intellij|pycharm|webstorm|goland|rider|clion|phpstorm|cursor|windsurf|jetbrains|neovim|\bvim\b/i;

const WRITING_TITLE_RE =
  /\.(docx?|doc|rtf|odt|wps|txt|md)\b|文档|筆記|笔记|写作|寫作|备忘录|便签|论文|論文|报告|報告|简历|簡歷|日记|日記|周记|週記|word|wps|notepad|obsidian|typora|notion|语雀|飛書文檔|飞书文档|腾讯文档|腾讯文档|石墨|shimo|金山文档/i;

const BROWSER_TITLE_RE =
  /google chrome|microsoft edge|mozilla firefox|firefox|brave|opera|vivaldi|360安全浏览器|360极速浏览器|qq浏览器|搜狗浏览器|maxthon|safari|浏览器/i;

/**
 * 前台窗口 → 五场景。
 * 判定优先级：会议应用/会议标题或全屏 → 会议/全屏；
 * 已知浏览器进程 → 浏览器；编程进程/代码标题 → 编程；
 * 写作进程/写作标题 → 写作；浏览器标题兜底；其余 → 桌面。
 */
export function classifyWindow(
  processName: string,
  title: string,
  isFullscreen: boolean,
): WindowScene {
  const process = (processName ?? '').toLowerCase().replace(/\.exe$/i, '').trim();
  const windowTitle = title ?? '';

  if (isFullscreen || MEETING_PROCESS_RE.test(process) || MEETING_TITLE_RE.test(windowTitle)) {
    return 'meeting_or_fullscreen';
  }
  if (BROWSER_PROCESS_RE.test(process)) {
    return 'browser';
  }
  if (CODING_PROCESS_RE.test(process) || CODING_TITLE_RE.test(windowTitle)) {
    return 'coding';
  }
  if (WRITING_PROCESS_RE.test(process) || WRITING_TITLE_RE.test(windowTitle)) {
    return 'writing';
  }
  if (BROWSER_TITLE_RE.test(windowTitle)) {
    return 'browser';
  }
  return 'desktop';
}

// ───────────────────────── FactEvent 构造 ─────────────────────────

function buildSceneFact(ctx: SensorContext, snap: WindowProbeResult, scene: WindowScene): FactEvent {
  const fields: FactFields = {
    appName: snap.processName,
    windowTitle: snap.title,
    scene,
  };
  const titlePart = snap.title ? `：${truncate(snap.title, 80)}` : '';
  return {
    id: newId('fact'),
    ts: ctx.clock(),
    source: 'window',
    kind: 'WINDOW_SCENE_CHANGED',
    hazard: 'none',
    summary: `前台场景切换为${SCENE_LABELS[scene]}（${snap.processName || '未知进程'}${titlePart}）`,
    fields,
  };
}

function buildLateNightFact(ctx: SensorContext, hour: number, idleMinutes: number): FactEvent {
  const fields: FactFields = { localHour: hour, idleMinutes };
  return {
    id: newId('fact'),
    ts: ctx.clock(),
    source: 'window',
    kind: 'LATE_NIGHT_ACTIVE',
    hazard: 'none',
    summary: `深夜守护：本地 ${hour} 点仍有高频键鼠输入（距上次操作约 ${idleMinutes} 分钟），注意休息`,
    fields,
  };
}

// ───────────────────────── 默认 PowerShell 探针 ─────────────────────────

const WINDOW_PS_SCRIPT = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
namespace StageSensors {
  public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  public static class Win32 {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  }
}
"@
while ($true) {
  try {
    $hwnd = [StageSensors.Win32]::GetForegroundWindow()
    $sb = New-Object System.Text.StringBuilder 512
    [void][StageSensors.Win32]::GetWindowText($hwnd, $sb, 512)
    $title = $sb.ToString()
    $pidValue = [uint32]0
    [void][StageSensors.Win32]::GetWindowThreadProcessId($hwnd, [ref]$pidValue)
    $pname = ''
    if ($pidValue -gt 0) {
      try { $proc = Get-Process -Id $pidValue -ErrorAction Stop; $pname = [string]$proc.ProcessName } catch { $pname = '' }
    }
    $idleMs = $null
    try {
      $lii = New-Object StageSensors.LASTINPUTINFO
      $lii.cbSize = [System.Runtime.InteropServices.Marshal]::SizeOf($lii)
      if ([StageSensors.Win32]::GetLastInputInfo([ref]$lii)) {
        $diff = [int64][Environment]::TickCount - [int64]$lii.dwTime
        if ($diff -lt 0) { $diff = $diff + 4294967296 }
        $idleMs = [int]$diff
      }
    } catch { $idleMs = $null }
    $isFull = $false
    try {
      $rect = New-Object StageSensors.RECT
      if ([StageSensors.Win32]::GetWindowRect($hwnd, [ref]$rect)) {
        $screen = [System.Windows.Forms.Screen]::FromHandle($hwnd).Bounds
        if ($rect.Left -le $screen.Left -and $rect.Top -le $screen.Top -and $rect.Right -ge $screen.Right -and $rect.Bottom -ge $screen.Bottom) {
          $isFull = $true
        }
      }
    } catch { $isFull = $false }
    $o = [pscustomobject]@{ processName = $pname; title = $title; isFullscreen = [bool]$isFull; idleMs = $idleMs }
    $o | ConvertTo-Json -Compress -Depth 2
  } catch {
    [pscustomobject]@{ error = $_.Exception.Message } | ConvertTo-Json -Compress
  }
  Start-Sleep -Milliseconds 2000
}
`;

/**
 * 默认窗口探针 PS 子进程：每轮把前台窗口快照通过 onSnap 回调推给传感器。
 * 生命周期由传感器在 start()/stop() 时懒启动/停止，避免未 start 就泄漏子进程。
 */
function createDefaultWindowStream(
  log: SensorContext['log'],
  onSnap: (snap: WindowProbeResult) => void,
): PsJsonStream {
  return startPowerShellJsonStream({
    label: 'window-probe',
    log,
    script: WINDOW_PS_SCRIPT,
    onLine: (value) => {
      if (!isJsonObject(value)) return;
      if (typeof value.processName !== 'string' && typeof value.title !== 'string') return;
      onSnap({
        processName: typeof value.processName === 'string' ? value.processName : '',
        title: typeof value.title === 'string' ? value.title : '',
        isFullscreen: value.isFullscreen === true,
        idleMs:
          typeof value.idleMs === 'number' && Number.isFinite(value.idleMs)
            ? value.idleMs
            : undefined,
      });
    },
  });
}

// ───────────────────────── 传感器工厂 ─────────────────────────

export function createWindowActivitySensor(
  ctx: SensorContext,
  options: WindowActivitySensorOptions = {},
): Sensor {
  const log = ctx.log.child('window');
  const intervalMs =
    typeof options.intervalMs === 'number' && options.intervalMs > 0
      ? options.intervalMs
      : DEFAULT_WINDOW_INTERVAL_MS;

  const injectedProbe: WindowProbe | null =
    typeof options.probe === 'function' ? options.probe : null;
  let latestSnap: WindowProbeResult | null = null;
  let stream: PsJsonStream | null = null;
  // 注入探针优先；默认实现读 PS 子进程缓存的最新快照。
  const probe: WindowProbe = injectedProbe ?? (() => latestSnap);

  const startDefaultStream = (): void => {
    if (injectedProbe || stream) return;
    stream = createDefaultWindowStream(log, (snap) => {
      latestSnap = snap;
    });
  };

  const stopDefaultStream = (): void => {
    if (!stream) return;
    try {
      stream.stop();
    } catch (err) {
      log.warn('停止窗口探针 PowerShell 子进程失败', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    stream = null;
    latestSnap = null;
  };

  let timer: NodeJS.Timeout | null = null;
  let started = false;
  let stopped = false;
  let lastScene: WindowScene | null = null;
  let lateNightActive = false;
  let lastLateNightAt = 0;

  const emitFact = (fact: FactEvent): void => {
    try {
      ctx.bus.emitFact(fact);
    } catch (err) {
      log.error('窗口事实写入总线失败', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const checkLateNight = (snap: WindowProbeResult): void => {
    const now = ctx.clock();
    const hour = new Date(now).getHours();
    const idleMs =
      typeof snap.idleMs === 'number' && Number.isFinite(snap.idleMs) ? snap.idleMs : undefined;

    const isNight = hour >= NIGHT_START_HOUR && hour < NIGHT_END_HOUR;
    const isActive =
      isNight && idleMs !== undefined && idleMs >= 0 && idleMs <= ACTIVE_IDLE_MS;

    if (!isActive) {
      // 离开深夜活跃状态后复位，下一段深夜活跃可以再次提醒。
      lateNightActive = false;
      return;
    }

    const idleMinutes = Math.max(0, Math.round(idleMs / 60_000));
    if (!lateNightActive || now - lastLateNightAt >= LATE_NIGHT_REPEAT_MS) {
      lateNightActive = true;
      lastLateNightAt = now;
      try {
        emitFact(buildLateNightFact(ctx, hour, idleMinutes));
      } catch (err) {
        log.error('构造深夜守护事实失败', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  };

  const poll = (): void => {
    if (stopped) return;

    let snap: WindowProbeResult | null;
    try {
      snap = probe();
    } catch (err) {
      log.warn('读取前台窗口失败，本轮跳过', {
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (!snap || typeof snap !== 'object') return;

    const processName = typeof snap.processName === 'string' ? snap.processName : '';
    const title = typeof snap.title === 'string' ? snap.title : '';
    const isFullscreen = snap.isFullscreen === true;

    const scene = classifyWindow(processName, title, isFullscreen);
    if (scene !== lastScene) {
      lastScene = scene;
      try {
        emitFact(buildSceneFact(ctx, { processName, title, isFullscreen, idleMs: snap.idleMs }, scene));
      } catch (err) {
        log.error('构造窗口场景事实失败', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    checkLateNight({ processName, title, isFullscreen, idleMs: snap.idleMs });
  };

  return {
    id: 'window-activity',

    start(): void {
      if (started || stopped) return;
      started = true;
      // 默认探针懒启动；注入 probe 时无子进程。
      startDefaultStream();
      try {
        timer = setInterval(poll, intervalMs);
      } catch (err) {
        log.error('窗口活动传感器启动失败，已降级为缺席', {
          error: err instanceof Error ? err.message : String(err),
        });
        timer = null;
      }
    },

    stop(): void {
      if (stopped) return;
      stopped = true;
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      stopDefaultStream();
    },
  };
}
