import { execFile } from 'node:child_process';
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
    IntPtr bestVisible = IntPtr.Zero;
    long bestVisibleArea = -1;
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
        if (title.Length > 0 || cls.ToString().StartsWith("Chrome_WidgetWin")) {
          if (area > bestVisibleArea || bestVisible == IntPtr.Zero) {
            bestVisible = hWnd;
            bestVisibleArea = area;
          }
        }
      } else if (bestHidden == IntPtr.Zero && cls.ToString() == "Chrome_WidgetWin_1" && title.Length > 0) {
        bestHidden = hWnd;
      }
      return true;
    }, IntPtr.Zero);

    if (bestVisible != IntPtr.Zero) return bestVisible;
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
      await execFileAsync('open', ['-a', 'Antigravity'], { timeout: 5_000 });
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
