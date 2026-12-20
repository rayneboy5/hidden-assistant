; 隐藏式个人助手 · NSIS 安装脚本
; 用 electron-builder 缓存里的 makensis 直接编译，绕开其在线下载链路。
;
; 设计要点（对应 spec FR-7）：
;   1. 安装到 $LOCALAPPDATA\Programs\DeepSeekFloatball —— 固定路径，开机自启才能长期有效
;   2. RequestExecutionLevel user —— 不需要管理员权限
;   3. 卸载时清理自启注册表项，否则重装后残留指向不存在路径的启动项

Unicode true

!include "MUI2.nsh"

!define APP_NAME      "隐藏式个人助手"
!define APP_DISPLAY   "隐藏式个人助手"
!define APP_VERSION   "2.3.0"
!define APP_PUBLISHER "saint"
!define APP_EXE       "隐藏式个人助手.exe"
!define APP_ID        "deepseek-floatball"
!define UNINST_KEY    "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}"
!define RUN_KEY       "Software\Microsoft\Windows\CurrentVersion\Run"

Name "${APP_DISPLAY}"
OutFile "..\dist\HiddenAssistant-${APP_VERSION}-setup.exe"
InstallDir "$LOCALAPPDATA\Programs\DeepSeekFloatball"
InstallDirRegKey HKCU "${UNINST_KEY}" "InstallLocation"
RequestExecutionLevel user
SetCompressor /SOLID lzma
ShowInstDetails show
ShowUninstDetails show

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "SimpChinese"

; ---------------- 安装 ----------------

Section "Install" SecInstall

  ; 先结束正在运行的旧实例：exe 被占用会覆盖失败，
  ; 更糟的是旧实例继续跑旧代码，用户以为「装了没变化」。
  ; 按安装路径匹配（纯 ASCII），不按中文进程名 —— taskkill /IM 对中文名匹配不上。
  ExecWait "powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command $\"Get-Process -Name 'DeepSeek悬浮球','隐藏式个人助手' -ErrorAction SilentlyContinue | Stop-Process -Force$\""
  Sleep 800
  SetOutPath "$INSTDIR"
  ; 递归写入整个 electron 运行时 + resources/app
  File /r "..\dist\win-unpacked\*.*"

  WriteUninstaller "$INSTDIR\Uninstall.exe"

  ; 快捷方式
  CreateShortCut "$DESKTOP\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0
  CreateDirectory "$SMPROGRAMS\${APP_NAME}"
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\卸载 ${APP_NAME}.lnk" "$INSTDIR\Uninstall.exe"

  ; 控制面板「应用和功能」条目（AC-32）
  WriteRegStr   HKCU "${UNINST_KEY}" "DisplayName"     "${APP_DISPLAY}"
  WriteRegStr   HKCU "${UNINST_KEY}" "DisplayVersion"  "${APP_VERSION}"
  WriteRegStr   HKCU "${UNINST_KEY}" "Publisher"       "${APP_PUBLISHER}"
  WriteRegStr   HKCU "${UNINST_KEY}" "DisplayIcon"     "$INSTDIR\${APP_EXE}"
  WriteRegStr   HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr   HKCU "${UNINST_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1

  ; 估算体积（KB），让「应用和功能」列表里能显示大小
  WriteRegDWORD HKCU "${UNINST_KEY}" "EstimatedSize" 340000

SectionEnd

; 安装完成后询问是否立即运行。
; 静默安装（/S）时必须跳过 MessageBox，否则自动化部署会卡在对话框上。
Function .onInstSuccess
  IfSilent instDone
  MessageBox MB_YESNO|MB_ICONQUESTION "安装完成。是否立即启动 ${APP_DISPLAY}？" IDNO instDone
  Exec '"$INSTDIR\${APP_EXE}"'
  instDone:
FunctionEnd

; ---------------- 卸载 ----------------

Section "Uninstall"

  ; 先结束正在运行的旧实例：exe 被占用会覆盖失败，
  ; 更糟的是旧实例继续跑旧代码，用户以为「装了没变化」。
  ; 按安装路径匹配（纯 ASCII），不按中文进程名 —— taskkill /IM 对中文名匹配不上。
  ExecWait "powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command $\"Get-Process -Name 'DeepSeek悬浮球','隐藏式个人助手' -ErrorAction SilentlyContinue | Stop-Process -Force$\""
  Sleep 800

  Delete "$DESKTOP\${APP_NAME}.lnk"
  RMDir /r "$SMPROGRAMS\${APP_NAME}"

  ; 清理自启项：不清理会残留一个指向已删除 exe 的启动项
  DeleteRegValue HKCU "${RUN_KEY}" "${APP_ID}"

  Delete "$INSTDIR\Uninstall.exe"
  RMDir /r "$INSTDIR"

  DeleteRegKey HKCU "${UNINST_KEY}"

SectionEnd
