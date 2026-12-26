<#
  创建「图屿笔记」的桌面 / 开始菜单快捷方式（可固定到任务栏）。

  为什么不能直接用 开启笔记.cmd 的快捷方式固定：
  · Windows 只允许把 .exe（或指向 .exe 的快捷方式）固定到任务栏，.cmd / .bat 不行；
  · 开发运行时任务栏上那个按钮属于 node_modules 里的 electron.exe，
    直接固定它会记住一个没有项目路径的 electron.exe，下次打开是空白窗口；
  · 应用自己声明了 AppUserModelID（com.yalen.tuyunotes），Windows 需要
    开始菜单里有同 ID 的快捷方式才认这个应用，才给「固定到任务栏」。

  所以这里建一个指向 electron.exe、带项目路径、图标和 AppUserModelID 的快捷方式。
  建好后：右键桌面 / 开始菜单里的「图屿笔记」→ 固定到任务栏；
  或者在软件运行时右键任务栏按钮 → 固定到任务栏。

  用法：
    powershell -ExecutionPolicy Bypass -File launcher\Make-Shortcut.ps1
    powershell -ExecutionPolicy Bypass -File launcher\Make-Shortcut.ps1 -StartMenuOnly
#>
[CmdletBinding()]
param(
  [switch]$StartMenuOnly,
  [switch]$NoStartMenu,
  [string]$ShortcutName = '图屿笔记',
  # 默认用应用自己的图标（assets\tuyu.ico，窗口 / 任务栏 / 安装包都用它）
  [string]$IconPath = ''
)

$ErrorActionPreference = 'Stop'

$appDir = Split-Path -Parent $PSScriptRoot
$electron = Join-Path $appDir 'node_modules\electron\dist\electron.exe'
$appIcon = Join-Path $appDir 'assets\tuyu.ico'
$icon = if ($IconPath -and (Test-Path -LiteralPath $IconPath)) { (Resolve-Path -LiteralPath $IconPath).Path }
        elseif (Test-Path -LiteralPath $appIcon) { $appIcon }
        else { $electron }
$appPath = Join-Path $appDir '.'

if (-not (Test-Path -LiteralPath $electron)) {
  throw "找不到 Electron：$electron（先在项目里 npm install）"
}
if (-not (Test-Path -LiteralPath $appDir)) { throw "找不到项目目录：$appDir" }

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

namespace TuyuShell
{
    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    public struct PropertyKey
    {
        public Guid formatId;
        public uint propertyId;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct PropVariant
    {
        [FieldOffset(0)] public ushort valueType;
        [FieldOffset(8)] public IntPtr pointerValue;
    }

    [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IPropertyStore
    {
        [PreserveSig] int GetCount(out uint propertyCount);
        [PreserveSig] int GetAt(uint propertyIndex, out PropertyKey key);
        [PreserveSig] int GetValue(ref PropertyKey key, out PropVariant value);
        [PreserveSig] int SetValue(ref PropertyKey key, ref PropVariant value);
        [PreserveSig] int Commit();
    }

    public static class ShortcutProps
    {
        [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = true)]
        private static extern int SHGetPropertyStoreFromParsingName(
            [MarshalAs(UnmanagedType.LPWStr)] string path,
            IntPtr bindingContext,
            uint flags,
            ref Guid riid,
            out IPropertyStore propertyStore);

        private static readonly Guid IID_IPropertyStore = new Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99");
        private static readonly Guid PKEY_AppUserModel_ID = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3");
        private const uint GPS_READWRITE = 2;
        private const ushort VT_LPWSTR = 31;

        public static bool SetAppUserModelId(string shortcutPath, string aumid)
        {
            IPropertyStore store;
            Guid iid = IID_IPropertyStore;
            int hr = SHGetPropertyStoreFromParsingName(shortcutPath, IntPtr.Zero, GPS_READWRITE, ref iid, out store);
            if (hr != 0 || store == null) return false;

            PropertyKey key = new PropertyKey();
            key.formatId = PKEY_AppUserModel_ID;
            key.propertyId = 5;

            PropVariant value = new PropVariant();
            value.valueType = VT_LPWSTR;
            value.pointerValue = Marshal.StringToCoTaskMemUni(aumid);
            try
            {
                hr = store.SetValue(ref key, ref value);
                if (hr != 0) return false;
                return store.Commit() == 0;
            }
            finally
            {
                Marshal.FreeCoTaskMem(value.pointerValue);
                Marshal.ReleaseComObject(store);
            }
        }
    }
}
'@

function New-AppShortcut([string]$path) {
  $shell = New-Object -ComObject WScript.Shell
  try {
    $sc = $shell.CreateShortcut($path)
    $sc.TargetPath = $electron
    $sc.Arguments = '"' + $appPath + '"'
    $sc.WorkingDirectory = $appDir
    $sc.IconLocation = "$icon,0"
    $sc.Description = '图屿笔记 Tuyu Notes · 本地双栏知识图谱笔记'
    $sc.WindowStyle = 1
    $sc.Save()
  } finally {
    [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($shell)
  }
  $ok = [TuyuShell.ShortcutProps]::SetAppUserModelId($path, 'com.yalen.tuyunotes')
  Write-Host ("快捷方式: {0}  (AppUserModelID: {1})" -f $path, $(if ($ok) { 'com.yalen.tuyunotes' } else { '设置失败（不影响启动，但任务栏可能分成两个图标）' }))
}

$made = @()
if (-not $StartMenuOnly) {
  $desktop = [Environment]::GetFolderPath('Desktop')
  $lnk = Join-Path $desktop ($ShortcutName + '.lnk')
  if (Test-Path -LiteralPath $lnk) { Remove-Item -LiteralPath $lnk -Force }
  New-AppShortcut $lnk
  $made += $lnk
}
if (-not $NoStartMenu) {
  $programs = [Environment]::GetFolderPath('Programs')
  $lnk = Join-Path $programs ($ShortcutName + '.lnk')
  if (Test-Path -LiteralPath $lnk) { Remove-Item -LiteralPath $lnk -Force }
  New-AppShortcut $lnk
  $made += $lnk
}

Write-Host ''
Write-Host '完成。固定到任务栏：'
Write-Host '  · 右键上面这些快捷方式 → 「固定到任务栏」；或'
Write-Host '  · 先打开软件，再右键任务栏上的图标 → 「固定到任务栏」。'
