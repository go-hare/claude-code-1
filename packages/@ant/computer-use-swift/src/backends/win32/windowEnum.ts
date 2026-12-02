/**
 * Window enumeration using Win32 EnumWindows API.
 * Returns visible windows with their HWND, PID, and title.
 */

import { spawnSync } from 'node:child_process'

export interface WindowInfo {
  hwnd: string
  pid: number
  title: string
  executablePath?: string
  processName?: string
}

const ENUM_WINDOWS_PS = `
Add-Type @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
public class WinEnum {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

    [DllImport("user32.dll")]
    public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll")]
    public static extern int GetWindowTextLength(IntPtr hWnd);
    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
    [DllImport("kernel32.dll", SetLastError=true)]
    public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    public static extern bool QueryFullProcessImageNameW(IntPtr hProcess, uint dwFlags, StringBuilder lpExeName, ref uint lpdwSize);
    [DllImport("kernel32.dll", SetLastError=true)]
    public static extern bool CloseHandle(IntPtr hObject);

    public static List<string> results = new List<string>();

    private static string SanitizeField(string s) {
        if (string.IsNullOrEmpty(s)) return "";
        return s.Replace("|", "").Replace("\\r", "").Replace("\\n", "");
    }

    private static void ResolveProcessIdentity(uint pid, out string exePath, out string procName) {
        exePath = "";
        procName = "";
        if (pid == 0) return;
        IntPtr hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (hProc != IntPtr.Zero) {
            try {
                uint size = 1024;
                StringBuilder exeSb = new StringBuilder((int)size);
                if (QueryFullProcessImageNameW(hProc, 0, exeSb, ref size) && size > 0) {
                    exePath = exeSb.ToString();
                    procName = Path.GetFileNameWithoutExtension(exePath);
                }
            } finally {
                CloseHandle(hProc);
            }
        }
        if (string.IsNullOrEmpty(procName)) {
            try {
                using (Process proc = Process.GetProcessById((int)pid)) {
                    procName = proc.ProcessName ?? "";
                    if (string.IsNullOrEmpty(exePath)) {
                        try { exePath = proc.MainModule != null ? (proc.MainModule.FileName ?? "") : ""; } catch {}
                    }
                }
            } catch {}
        }
        exePath = SanitizeField(exePath);
        procName = SanitizeField(procName);
    }

    public static void Run() {
        results.Clear();
        EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
            if (!IsWindowVisible(hWnd)) return true;
            int len = GetWindowTextLength(hWnd);
            if (len == 0) return true;
            StringBuilder sb = new StringBuilder(len + 1);
            GetWindowText(hWnd, sb, sb.Capacity);
            string title = sb.ToString();
            if (string.IsNullOrWhiteSpace(title)) return true;
            uint pid = 0;
            GetWindowThreadProcessId(hWnd, out pid);
            string exePath;
            string procName;
            ResolveProcessIdentity(pid, out exePath, out procName);
            results.Add(hWnd.ToInt64() + "|" + pid + "|" + exePath + "|" + procName + "|" + title);
            return true;
        }, IntPtr.Zero);
    }
}
'@
[WinEnum]::Run()
[WinEnum]::results | ForEach-Object { $_ }
`

/**
 * List all visible windows with non-empty titles.
 * Returns HWND, PID, executable path, process name, and window title for each.
 */
export function listWindows(): WindowInfo[] {
  const encoded = Buffer.from(ENUM_WINDOWS_PS, 'utf16le').toString('base64')
  const result = spawnSync(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  )
  const raw = result.stdout ? result.stdout.toString('utf8').trim() : ''
  if (!raw) return []

  return raw
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const trimmed = line.trim()
      const p1 = trimmed.indexOf('|')
      const p2 = p1 === -1 ? -1 : trimmed.indexOf('|', p1 + 1)
      const p3 = p2 === -1 ? -1 : trimmed.indexOf('|', p2 + 1)
      const p4 = p3 === -1 ? -1 : trimmed.indexOf('|', p3 + 1)
      if (p1 === -1 || p2 === -1 || p3 === -1 || p4 === -1) return null

      const hwnd = trimmed.slice(0, p1)
      const pid = Number(trimmed.slice(p1 + 1, p2))
      const executablePath = trimmed.slice(p2 + 1, p3) || undefined
      const processName = trimmed.slice(p3 + 1, p4) || undefined
      const title = trimmed.slice(p4 + 1)

      if (!hwnd || isNaN(pid) || !title) return null
      return {
        hwnd,
        pid,
        title,
        ...(executablePath ? { executablePath } : {}),
        ...(processName ? { processName } : {}),
      }
    })
    .filter((item): item is WindowInfo => item !== null)
}
