import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const WIN_FOCUS_PS = `
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class AgyWinFocusHelper {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(int dwProcessId);
  [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int maxCount);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int maxCount);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left, Top, Right, Bottom; }

  private const int GWL_EXSTYLE = -20;
  private const int WS_EX_TOOLWINDOW = 0x00000080;
  private const uint GW_OWNER = 4;
  private const int SW_SHOW = 5;
  private const int SW_RESTORE = 9;
  private static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
  private static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);
  private const uint SWP_NOSIZE = 0x0001;
  private const uint SWP_NOMOVE = 0x0002;
  private const uint SWP_NOACTIVATE = 0x0010;
  private const uint SWP_SHOWWINDOW = 0x0040;

  public static IntPtr FindWindowForPids(HashSet<uint> targetPids, out bool wasHidden) {
    IntPtr bestTitledVisible = IntPtr.Zero;
    long bestTitledArea = -1;
    IntPtr bestUntitledVisible = IntPtr.Zero;
    long bestUntitledArea = -1;
    IntPtr bestHidden = IntPtr.Zero;
    wasHidden = false;

    EnumWindows((hWnd, lParam) => {
      uint pid;
      GetWindowThreadProcessId(hWnd, out pid);
      if (!targetPids.Contains(pid)) return true;
      if (GetWindow(hWnd, GW_OWNER) != IntPtr.Zero) return true;
      if ((GetWindowLong(hWnd, GWL_EXSTYLE) & WS_EX_TOOLWINDOW) != 0) return true;

      var cls = new StringBuilder(128);
      GetClassName(hWnd, cls, cls.Capacity);
      var title = new StringBuilder(256);
      GetWindowText(hWnd, title, title.Capacity);

      if (IsWindowVisible(hWnd)) {
        RECT r;
        long area = 0;
        if (GetWindowRect(hWnd, out r)) {
          area = (long)Math.Max(0, r.Right - r.Left) * Math.Max(0, r.Bottom - r.Top);
        }
        if (title.Length > 0) {
          if (area > bestTitledArea || bestTitledVisible == IntPtr.Zero) {
            bestTitledVisible = hWnd;
            bestTitledArea = area;
          }
        } else if (cls.ToString().StartsWith("Chrome_WidgetWin")) {
          if (area > bestUntitledArea || bestUntitledVisible == IntPtr.Zero) {
            bestUntitledVisible = hWnd;
            bestUntitledArea = area;
          }
        }
      } else if (bestHidden == IntPtr.Zero && cls.ToString() == "Chrome_WidgetWin_1" && title.Length > 0) {
        bestHidden = hWnd;
      }
      return true;
    }, IntPtr.Zero);

    if (bestTitledVisible != IntPtr.Zero) return bestTitledVisible;
    if (bestUntitledVisible != IntPtr.Zero) return bestUntitledVisible;
    if (bestHidden != IntPtr.Zero) {
      wasHidden = true;
      return bestHidden;
    }
    return IntPtr.Zero;
  }

  public static string Activate(IntPtr hWnd, bool wasHidden) {
    uint targetPid;
    uint targetTid = GetWindowThreadProcessId(hWnd, out targetPid);
    IntPtr fgWnd = GetForegroundWindow();
    uint fgPid;
    uint fgTid = fgWnd != IntPtr.Zero ? GetWindowThreadProcessId(fgWnd, out fgPid) : 0;
    uint curTid = GetCurrentThreadId();

    AllowSetForegroundWindow((int)targetPid);
    AllowSetForegroundWindow(-1);

    if (wasHidden) {
      ShowWindow(hWnd, SW_SHOW);
    }
    if (IsIconic(hWnd)) {
      ShowWindow(hWnd, SW_RESTORE);
    }

    bool attachedFg = false;
    bool attachedTarget = false;
    try {
      if (fgTid != 0 && fgTid != curTid) {
        attachedFg = AttachThreadInput(curTid, fgTid, true);
      }
      if (targetTid != 0 && targetTid != curTid && targetTid != fgTid) {
        attachedTarget = AttachThreadInput(curTid, targetTid, true);
      }

      SetWindowPos(hWnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
      SetWindowPos(hWnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
      BringWindowToTop(hWnd);
      bool ok = SetForegroundWindow(hWnd);
      if (!ok || GetForegroundWindow() != hWnd) {
        SwitchToThisWindow(hWnd, true);
      }
      return GetForegroundWindow() == hWnd ? "FOCUSED" : "RAISED";
    } finally {
      if (attachedTarget) AttachThreadInput(curTid, targetTid, false);
      if (attachedFg) AttachThreadInput(curTid, fgTid, false);
    }
  }
}
"@

$agyProcs = @(Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue)
$pids = New-Object 'System.Collections.Generic.HashSet[uint32]'
foreach ($p in $agyProcs) { [void]$pids.Add([uint32]$p.Id) }

$wasHidden = $false
$hwnd = [IntPtr]::Zero
if ($pids.Count -gt 0) {
  $hwnd = [AgyWinFocusHelper]::FindWindowForPids($pids, [ref]$wasHidden)
}

if ($hwnd -ne [IntPtr]::Zero) {
  Write-Output ([AgyWinFocusHelper]::Activate($hwnd, $wasHidden))
} elseif ($agyProcs.Count -gt 0) {
  $exe = $agyProcs | Where-Object { $_.Path } | Select-Object -First 1 -ExpandProperty Path
  if ($exe) {
    Start-Process -FilePath $exe | Out-Null
    Write-Output "RELAUNCHED"
  } else {
    Write-Output "NOT_FOUND"
  }
} else {
  Write-Output "NOT_FOUND"
}
`.trim();

const WIN_FOCUS_PS_ENCODED = Buffer.from(WIN_FOCUS_PS, 'utf16le').toString('base64');

export interface FocusHostResult {
  ok: boolean;
  message: string;
}

/**
 * Brings the Antigravity main window to the foreground on Windows and macOS.
 */
export async function focusAntigravityWindow(): Promise<FocusHostResult> {
  try {
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-EncodedCommand',
          WIN_FOCUS_PS_ENCODED,
        ],
        { timeout: 6_000, windowsHide: true },
      );
      if (
        stdout.includes('FOCUSED') ||
        stdout.includes('RAISED') ||
        stdout.includes('RELAUNCHED')
      ) {
        return { ok: true, message: '已切换回 Antigravity 窗口' };
      }
      return { ok: false, message: '未找到正在运行的 Antigravity 窗口' };
    }

    if (process.platform === 'darwin') {
      try {
        await execFileAsync('open', ['-a', 'Antigravity'], { timeout: 5_000 });
      } catch {
        await execFileAsync('open', ['-a', 'Google Antigravity'], { timeout: 5_000 });
      }
      return { ok: true, message: '已切换回 Antigravity 窗口' };
    }

    return { ok: false, message: `当前平台 (${process.platform}) 暂不支持自动切窗` };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : '切窗失败',
    };
  }
}

export interface HostForegroundState {
  focused: boolean;
  title: string;
}

export interface HostForegroundWatcher {
  stop(): void;
}

export interface HostForegroundWatcherOptions {
  pollMs?: number;
  onChange: (state: HostForegroundState) => void;
  onError?: (message: string) => void;
}

const WIN_WATCH_PS = String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class AgyWinForegroundWatcher {
  [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int maxCount);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowTextLength(IntPtr hWnd);

  private static bool IsParentAlive(int parentPid) {
    if (parentPid <= 0) return true;
    try {
      using (var proc = Process.GetProcessById(parentPid)) {
        return !proc.HasExited;
      }
    } catch {
      return false;
    }
  }

  private static bool IsAntigravityProcess(uint pid) {
    if (pid == 0) return false;
    try {
      using (var proc = Process.GetProcessById((int)pid)) {
        string name = proc.ProcessName ?? "";
        return string.Equals(name, "Antigravity", StringComparison.OrdinalIgnoreCase)
          || string.Equals(name, "Google Antigravity", StringComparison.OrdinalIgnoreCase);
      }
    } catch {
      return false;
    }
  }

  private static string ReadWindowTitle(IntPtr hWnd) {
    int len = GetWindowTextLength(hWnd);
    if (len <= 0) return "";
    if (len > 512) len = 512;
    var sb = new StringBuilder(len + 2);
    int copied = GetWindowText(hWnd, sb, sb.Capacity);
    return copied > 0 ? sb.ToString(0, copied) : "";
  }

  private static string EscapeJson(string s) {
    if (string.IsNullOrEmpty(s)) return "";
    var sb = new StringBuilder(s.Length + 16);
    foreach (char ch in s) {
      if (ch == '\\') sb.Append("\\\\");
      else if (ch == '"') sb.Append("\\\"");
      else if (ch == '\r') sb.Append("\\r");
      else if (ch == '\n') sb.Append("\\n");
      else if (ch == '\t') sb.Append("\\t");
      else if (ch < 0x20 || ch > 0x7E) sb.AppendFormat("\\u{0:X4}", (int)ch);
      else sb.Append(ch);
    }
    return sb.ToString();
  }

  public static void RunLoop(int parentPid, int pollMs) {
    if (pollMs < 200) pollMs = 200;
    string lastKey = null;
    int tick = 0;
    while (true) {
      if ((tick++ % 5) == 0 && !IsParentAlive(parentPid)) {
        return;
      }
      bool focused = false;
      string title = "";
      IntPtr hWnd = GetForegroundWindow();
      if (hWnd != IntPtr.Zero) {
        uint pid;
        GetWindowThreadProcessId(hWnd, out pid);
        if (IsAntigravityProcess(pid)) {
          focused = true;
          title = ReadWindowTitle(hWnd);
        }
      }
      string key = (focused ? "1|" : "0|") + title;
      if (!string.Equals(key, lastKey, StringComparison.Ordinal)) {
        lastKey = key;
        try {
          Console.WriteLine("{\"focused\":" + (focused ? "true" : "false") + ",\"title\":\"" + EscapeJson(title) + "\"}");
          Console.Out.Flush();
        } catch {
          return;
        }
      }
      Thread.Sleep(pollMs);
    }
  }
}
'@

$parentPid = 0
[void][int]::TryParse($env:AGY_PET_PARENT_PID, [ref]$parentPid)
$pollMs = 600
[void][int]::TryParse($env:AGY_PET_POLL_MS, [ref]$pollMs)
[AgyWinForegroundWatcher]::RunLoop($parentPid, $pollMs)
`.trim();

const WIN_WATCH_PS_ENCODED = Buffer.from(WIN_WATCH_PS, 'utf16le').toString('base64');

const MAC_FOREGROUND_SCRIPT = `
tell application "System Events"
  set frontApp to first application process whose frontmost is true
  set appName to name of frontApp
  if appName is "Antigravity" or appName is "Google Antigravity" then
    set winTitle to ""
    try
      set winTitle to name of front window of frontApp
    end try
    return "1|" & winTitle
  else
    return "0|"
  end if
end tell
`.trim();

/**
 * Parses a single JSON line emitted by the Windows foreground watcher.
 */
export function parseHostFocusLine(raw: string): HostForegroundState | null {
  const line = raw.trim();
  if (!line || !line.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(line) as { focused?: unknown; title?: unknown };
    if (typeof parsed.focused !== 'boolean') return null;
    const title = typeof parsed.title === 'string' ? parsed.title.trim() : '';
    return { focused: parsed.focused, title };
  } catch {
    return null;
  }
}

/**
 * Starts a lightweight OS-native foreground window watcher that emits whenever the
 * active Antigravity window focus or title changes. Intended to run lazily only while
 * completed ('done') bubbles are visible.
 */
export function startHostForegroundWatcher(
  options: HostForegroundWatcherOptions,
): HostForegroundWatcher {
  const pollMs = Math.max(300, Math.min(5_000, Math.round(options.pollMs ?? 600)));
  let stopped = false;

  if (process.platform === 'win32') {
    let child: ChildProcess | null = null;
    try {
      child = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-EncodedCommand',
          WIN_WATCH_PS_ENCODED,
        ],
        {
          env: {
            ...process.env,
            AGY_PET_PARENT_PID: String(process.pid),
            AGY_PET_POLL_MS: String(pollMs),
          },
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true,
        },
      );
    } catch (err) {
      options.onError?.(err instanceof Error ? err.message : String(err));
      return { stop: () => undefined };
    }

    let buffer = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (stopped) return;
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const parsed = parseHostFocusLine(line);
        if (parsed) options.onChange(parsed);
      }
    });
    child.on('error', (err) => {
      if (!stopped) options.onError?.(err.message);
    });

    return {
      stop() {
        if (stopped) return;
        stopped = true;
        if (child && !child.killed) {
          try {
            child.kill();
          } catch {
            // ignore kill race
          }
        }
        child = null;
      },
    };
  }

  if (process.platform === 'darwin' || process.platform === 'linux') {
    let inFlight = false;
    let lastKey: string | null = null;

    const pollOnce = async (): Promise<void> => {
      if (stopped || inFlight) return;
      inFlight = true;
      try {
        let next: HostForegroundState | null = null;
        if (process.platform === 'darwin') {
          const { stdout } = await execFileAsync('osascript', ['-e', MAC_FOREGROUND_SCRIPT], {
            timeout: 2_500,
          });
          const out = stdout.trim();
          const sep = out.indexOf('|');
          if (sep !== -1) {
            next = {
              focused: out.slice(0, sep) === '1',
              title: out.slice(sep + 1).trim(),
            };
          }
        } else {
          const { stdout } = await execFileAsync(
            'xdotool',
            ['getactivewindow', 'getwindowpid', 'getwindowname'],
            { timeout: 2_000 },
          );
          const lines = stdout.trim().split(/\r?\n/);
          const pidStr = lines[0]?.trim() ?? '';
          const title = lines.slice(1).join(' ').trim();
          let isAgy = false;
          if (/^\d+$/.test(pidStr)) {
            const comm = (await readFile(`/proc/${pidStr}/comm`, 'utf8').catch(() => ''))
              .trim()
              .toLowerCase();
            isAgy = comm === 'antigravity' || comm === 'google antigravity';
          }
          next = { focused: isAgy, title: isAgy ? title : '' };
        }

        if (next && !stopped) {
          const key = `${next.focused ? '1' : '0'}|${next.title}`;
          if (key !== lastKey) {
            lastKey = key;
            options.onChange(next);
          }
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ENOENT') {
          stopped = true;
          clearInterval(timer);
        }
      } finally {
        inFlight = false;
      }
    };

    const timer = setInterval(
      () => {
        void pollOnce();
      },
      Math.max(800, pollMs),
    );
    void pollOnce();

    return {
      stop() {
        if (stopped) return;
        stopped = true;
        clearInterval(timer);
      },
    };
  }

  return { stop: () => undefined };
}
