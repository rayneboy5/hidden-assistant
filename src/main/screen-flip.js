'use strict';

/**
 * 屏幕上下翻转（FR-22）
 *
 * Windows 没有给上层应用「转屏」的接口，Electron 的 screen 模块也只能读不能写。
 * 真正管这件事的是 user32 的 `ChangeDisplaySettingsExW`：把 DEVMODE 里的
 * `dmDisplayOrientation` 设成 DMDO_180，显示驱动就会把整个桌面倒过来。
 *
 * 所以这里走「PowerShell + 内联 C#（P/Invoke）」这条路：
 *   - 不引入原生模块，不用为了一个开关去做 node-gyp 编译、也要不了管理员权限；
 *   - 脚本用 -EncodedCommand 传，不落盘、不需要分发 .ps1，asar 打包也不受影响。
 *
 * 三条安全阀，改动前务必保留：
 *
 * 1) **不写注册表**（flags = 0 而不是 CDS_UPDATEREGISTRY）。
 *    否则用户重启电脑后桌面还是倒的，而且是开机就倒 —— 那时候他连托盘都找不到。
 *    临时模式只影响本次会话，重启自然恢复。
 *
 * 2) **改之前先读**，DEVMODE 的大小必须正好 220 字节（Windows 上 DEVMODEW 的
 *    固定大小）。结构对不上说明字段错位，此时绝不能往下改 —— 那会把分辨率、
 *    刷新率一起写坏。
 *
 * 3) **失败自动回滚**：任何一台显示器改失败，就把它和其他已改的一起改回原值，
 *    绝不留「一半正一半倒」的桌面。
 */

const path = require('path');
const { execFile } = require('child_process');

/** DEVMODEW 的固定大小；对不上就是结构定义错了 */
const DEVMODE_SIZE = 220;

/** DM_DISPLAYORIENTATION */
const DM_DISPLAYORIENTATION = 0x00000080;

const MODES = ['status', 'toggle', 'restore'];

/**
 * 内联 C#：枚举所有活动显示器 → 读当前方向 → 按 mode 改 → 返回 JSON。
 *
 * 输出只要 ASCII（设备名里的反斜杠手动转义），这样不用操心 PowerShell 的
 * 控制台编码：中文 Windows 默认 OEM 936，一旦输出中文就会变成乱码。
 */
const CSHARP = String.raw`
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class ScreenFlip
{
    const int ENUM_CURRENT_SETTINGS = -1;
    const uint DM_DISPLAYORIENTATION = 0x00000080;
    const uint DMDO_DEFAULT = 0;
    const uint DMDO_180 = 2;
    const uint DISPLAY_DEVICE_ACTIVE = 0x00000001;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct DEVMODE
    {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;
        public ushort dmSpecVersion;
        public ushort dmDriverVersion;
        public ushort dmSize;
        public ushort dmDriverExtra;
        public uint dmFields;
        public int dmPositionX;
        public int dmPositionY;
        public uint dmDisplayOrientation;
        public uint dmDisplayFixedOutput;
        public short dmColor;
        public short dmDuplex;
        public short dmYResolution;
        public short dmTTOption;
        public short dmCollate;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;
        public ushort dmLogPixels;
        public uint dmBitsPerPel;
        public uint dmPelsWidth;
        public uint dmPelsHeight;
        public uint dmDisplayFlags;
        public uint dmDisplayFrequency;
        public uint dmICMMethod;
        public uint dmICMIntent;
        public uint dmMediaType;
        public uint dmDitherType;
        public uint dmReserved1;
        public uint dmReserved2;
        public uint dmPanningWidth;
        public uint dmPanningHeight;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct DISPLAY_DEVICE
    {
        public int cb;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceString;
        public int StateFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceID;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceKey;
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern bool EnumDisplayDevices(string lpDevice, uint iDevNum, ref DISPLAY_DEVICE lpDisplayDevice, uint dwFlags);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern bool EnumDisplaySettings(string deviceName, int modeNum, ref DEVMODE devMode);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int ChangeDisplaySettingsEx(string deviceName, ref DEVMODE devMode, IntPtr hwnd, uint flags, IntPtr lParam);

    static string Esc(string s)
    {
        return (s == null ? "" : s).Replace("\\", "\\\\").Replace("\"", "\\\"");
    }

    public static string Run(string mode)
    {
        int size = Marshal.SizeOf(typeof(DEVMODE));
        if (size != 220)
            return "{\"ok\":false,\"error\":\"DEVMODE_SIZE\",\"size\":" + size + "}";

        List<string> names = new List<string>();
        DISPLAY_DEVICE dd = new DISPLAY_DEVICE();
        dd.cb = Marshal.SizeOf(typeof(DISPLAY_DEVICE));
        for (uint i = 0; EnumDisplayDevices(null, i, ref dd, 0) && i < 32; i++)
        {
            if ((dd.StateFlags & DISPLAY_DEVICE_ACTIVE) != 0)
                names.Add(dd.DeviceName);
            dd = new DISPLAY_DEVICE();
            dd.cb = Marshal.SizeOf(typeof(DISPLAY_DEVICE));
        }

        if (names.Count == 0)
            return "{\"ok\":false,\"error\":\"NO_DISPLAY\"}";

        StringBuilder sb = new StringBuilder();
        sb.Append("{\"ok\":true,\"mode\":\"").Append(Esc(mode)).Append("\",\"displays\":[");

        List<string> touched = new List<string>();
        List<uint> touchedOrig = new List<uint>();
        int changed = 0;
        bool first = true;
        string firstError = null;

        foreach (string name in names)
        {
            DEVMODE dm = new DEVMODE();
            dm.dmSize = (ushort)Marshal.SizeOf(typeof(DEVMODE));
            if (!EnumDisplaySettings(name, ENUM_CURRENT_SETTINGS, ref dm))
            {
                if (!first) sb.Append(",");
                sb.Append("{\"device\":\"").Append(Esc(name)).Append("\",\"error\":\"ENUM_FAILED\"}");
                first = false;
                continue;
            }

            uint cur = dm.dmDisplayOrientation;
            uint want = cur;

            if (mode == "toggle") want = (cur == DMDO_180) ? DMDO_DEFAULT : DMDO_180;
            else if (mode == "restore") want = DMDO_DEFAULT;

            int code = 0;
            bool applied = (mode == "status") || (want == cur);

            if (mode != "status" && want != cur)
            {
                dm.dmFields = DM_DISPLAYORIENTATION;
                dm.dmDisplayOrientation = want;
                code = ChangeDisplaySettingsEx(name, ref dm, IntPtr.Zero, 0, IntPtr.Zero);
                applied = (code == 0);
                if (applied)
                {
                    changed++;
                    touched.Add(name);
                    touchedOrig.Add(cur);
                }
                else if (firstError == null)
                {
                    firstError = "CHANGE_FAILED_" + code;
                }
            }

            if (!first) sb.Append(",");
            sb.Append("{\"device\":\"").Append(Esc(name)).Append("\"");
            sb.Append(",\"orientation\":").Append(cur);
            sb.Append(",\"target\":").Append(mode == "status" ? cur : want);
            sb.Append(",\"width\":").Append(dm.dmPelsWidth);
            sb.Append(",\"height\":").Append(dm.dmPelsHeight);
            sb.Append(",\"applied\":").Append(applied ? "true" : "false");
            if (code != 0) sb.Append(",\"code\":").Append(code);
            sb.Append("}");
            first = false;
        }

        // 有一台失败就整体回滚：只翻一半的桌面比不翻更让人抓狂
        if (firstError != null && touched.Count > 0)
        {
            for (int i = 0; i < touched.Count; i++)
            {
                DEVMODE back = new DEVMODE();
                back.dmSize = (ushort)Marshal.SizeOf(typeof(DEVMODE));
                if (!EnumDisplaySettings(touched[i], ENUM_CURRENT_SETTINGS, ref back)) continue;
                back.dmFields = DM_DISPLAYORIENTATION;
                back.dmDisplayOrientation = touchedOrig[i];
                ChangeDisplaySettingsEx(touched[i], ref back, IntPtr.Zero, 0, IntPtr.Zero);
            }
            sb.Append("],\"changed\":0,\"rolledBack\":true");
            if (firstError != null)
                sb.Append(",\"error\":\"").Append(Esc(firstError)).Append("\"");
            sb.Append("}");
            return sb.ToString();
        }

        sb.Append("],\"changed\":").Append(changed).Append("}");
        return sb.ToString();
    }
}
`;

/**
 * 组装整段 PowerShell。
 *
 * here-string（@" ... "@）比逐行转义可靠；`$` 在双引号 here-string 里会被当变量，
 * 所以 C# 代码里一个 `$` 都不能有（字符串插值一律不用）。
 */
function buildScript(mode) {
  const safe = MODES.includes(mode) ? mode : 'status';
  return [
    '$ErrorActionPreference = "Stop"',
    '$ProgressPreference = "SilentlyContinue"',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$src = @"',
    CSHARP,
    '"@',
    'Add-Type -TypeDefinition $src -Language CSharp',
    `[ScreenFlip]::Run("${safe}")`,
  ].join('\r\n');
}

function powershellPath() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** 从 stdout 里抠出最后一段 JSON（PowerShell 可能先吐几行警告） */
function parseOutput(stdout) {
  const text = String(stdout || '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch (_) {
    return null;
  }
}

function createScreenFlip(opts = {}) {
  const logger = opts.logger || (() => {});
  const timeout = opts.timeout || 20000;
  let last = null;
  let busy = false;

  /**
   * 跑一次脚本。永远 resolve，把失败收敛成 { ok:false, error }，
   * 因为调用方（托盘菜单点击）没有地方处理 Promise 异常。
   */
  function run(mode) {
    return new Promise((resolve) => {
      if (busy) {
        resolve({ ok: false, error: 'BUSY' });
        return;
      }
      busy = true;

      const encoded = Buffer.from(buildScript(mode), 'utf16le').toString('base64');
      const args = [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-EncodedCommand',
        encoded,
      ];

      execFile(
        powershellPath(),
        args,
        { windowsHide: true, timeout, encoding: 'utf8', maxBuffer: 1024 * 1024 },
        (err, stdout, stderr) => {
          busy = false;

          const parsed = parseOutput(stdout);
          if (parsed) {
            last = { ...parsed, mode, at: Date.now() };
            if (!parsed.ok) logger('screen-flip failed', parsed.error);
            resolve(parsed);
            return;
          }

          const detail = String(
            (err && err.message) || stderr || stdout || 'no output'
          ).slice(0, 300);
          logger('screen-flip spawn failed', detail);
          resolve({ ok: false, error: err && err.code ? 'SPAWN_FAILED' : 'NO_OUTPUT', detail });
        }
      );
    });
  }

  return {
    /** 只读：当前各屏的方向、分辨率，不改变任何显示设置 */
    status: () => run('status'),
    /** 上下翻转（已是倒的就转正） */
    toggle: () => run('toggle'),
    /** 强制转正：给「翻完找不着北」留的退路 */
    restore: () => run('restore'),
    /** 最近一次结果（托盘菜单勾选态用它，避免每次右键都跑一次 PowerShell） */
    getLast: () => (last ? { ...last } : null),
    isFlipped: () => Boolean(last && last.ok && last.displays && last.displays.some((d) => d.target === 2)),
    buildScript,
  };
}

module.exports = {
  createScreenFlip,
  buildScript,
  parseOutput,
  MODES,
  DEVMODE_SIZE,
  DM_DISPLAYORIENTATION,
};
