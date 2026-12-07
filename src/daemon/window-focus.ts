import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const WIN_FOCUS_PS = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class WinFocusHelper {
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
}
"@
$procs = Get-Process | Where-Object {
  $_.MainWindowHandle -ne 0 -and ($_.ProcessName -match 'Antigravity' -or $_.MainWindowTitle -match 'Antigravity')
} | Select-Object -First 1
if ($procs) {
  $h = $procs.MainWindowHandle
  if ([WinFocusHelper]::IsIconic($h)) { [void][WinFocusHelper]::ShowWindowAsync($h, 9) }
  [void][WinFocusHelper]::SetForegroundWindow($h)
  Write-Output "FOCUSED"
} else {
  Write-Output "NOT_FOUND"
}
`.trim();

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
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WIN_FOCUS_PS],
        { timeout: 5_000, windowsHide: true },
      );
      if (stdout.includes('FOCUSED')) {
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
