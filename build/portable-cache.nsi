!include "common.nsh"
!include "extractAppPackage.nsh"

# https://github.com/electron-userland/electron-builder/issues/3972#issuecomment-505171582
CRCCheck off
WindowIcon Off
AutoCloseWindow True
RequestExecutionLevel ${REQUEST_EXECUTION_LEVEL}

; 首次解压交给后台子进程执行，主进程专注循环播放启动动画，直到解压完成。
; 用环境变量传递模式与目标目录，避免命令行参数中的空格解析问题。
Var extractWorkerMode

; 应用文件解压到 $INSTDIR 的公共逻辑，父子进程共用。
!macro EXTRACT_APP_FILES
  !ifdef APP_DIR_64
    !ifdef APP_DIR_ARM64
      !ifdef APP_DIR_32
        ${if} ${IsNativeARM64}
          File /r "${APP_DIR_ARM64}\*.*"
        ${elseif} ${RunningX64}
          File /r "${APP_DIR_64}\*.*"
        ${else}
          File /r "${APP_DIR_32}\*.*"
        ${endIf}
      !else
        ${if} ${IsNativeARM64}
          File /r "${APP_DIR_ARM64}\*.*"
        ${else}
          File /r "${APP_DIR_64}\*.*"
        ${endIf}
      !endif
    !else
      !ifdef APP_DIR_32
        ${if} ${RunningX64}
          File /r "${APP_DIR_64}\*.*"
        ${else}
          File /r "${APP_DIR_32}\*.*"
        ${endIf}
      !else
        File /r "${APP_DIR_64}\*.*"
      !endif
    !endif
  !else
    !insertmacro extractEmbeddedAppPackage
  !endif
!macroend

Function .onInit
  ; 后台解压子进程：静默运行，不显示启动画面
  ClearErrors
  ReadEnvStr $extractWorkerMode "PORTABLE_EXTRACT_MODE"
  ClearErrors
  StrCmp $extractWorkerMode "1" workerInit normalInit
workerInit:
  SetSilent silent
  Goto initDone
normalInit:
  !ifndef SPLASH_IMAGE
    SetSilent silent
  !endif
initDone:

  !insertmacro check64BitAndSetRegView
FunctionEnd

; 把一帧 BMP 画到 BgImage 背景窗口并停留一帧时间。
; n 为两位帧号（00~15），帧文件在 .onGUIInit 阶段已复制到 $PLUGINSDIR\frames。
!macro SPLASH_FRAME n
  BgImage::SetBg "$PLUGINSDIR\frames\f${n}.bmp"
  BgImage::Redraw
  Sleep 90
!macroend

; 播放一轮完整动画（16 帧）。使用 BgImage 原生 SetBg 切换，
; 不依赖 AnimGif 插件（它与 Unicode NSIS 不兼容，实测无法播放 GIF）。
Function PlaySplashAnimation
  !insertmacro SPLASH_FRAME 00
  !insertmacro SPLASH_FRAME 01
  !insertmacro SPLASH_FRAME 02
  !insertmacro SPLASH_FRAME 03
  !insertmacro SPLASH_FRAME 04
  !insertmacro SPLASH_FRAME 05
  !insertmacro SPLASH_FRAME 06
  !insertmacro SPLASH_FRAME 07
  !insertmacro SPLASH_FRAME 08
  !insertmacro SPLASH_FRAME 09
  !insertmacro SPLASH_FRAME 10
  !insertmacro SPLASH_FRAME 11
  !insertmacro SPLASH_FRAME 12
  !insertmacro SPLASH_FRAME 13
  !insertmacro SPLASH_FRAME 14
  !insertmacro SPLASH_FRAME 15
FunctionEnd

Function .onGUIInit
  InitPluginsDir

  ; 后台解压子进程不显示启动画面
  StrCmp $extractWorkerMode "1" 0 guiInitNormal
  Return
guiInitNormal:

  !ifdef SPLASH_IMAGE
    ; 静态首帧：electron-builder 的 splashImage 入口，同时作为动画帧的兜底。
    File /oname=$PLUGINSDIR\splash.bmp "${BUILD_RESOURCES_DIR}\splash.bmp"
    ; 动画帧：由 make-splash.py 生成，BgImage 逐帧切换形成动画。
    CreateDirectory "$PLUGINSDIR\frames"
    File /oname=$PLUGINSDIR\frames\f00.bmp "${BUILD_RESOURCES_DIR}\splash-frames\f00.bmp"
    File /oname=$PLUGINSDIR\frames\f01.bmp "${BUILD_RESOURCES_DIR}\splash-frames\f01.bmp"
    File /oname=$PLUGINSDIR\frames\f02.bmp "${BUILD_RESOURCES_DIR}\splash-frames\f02.bmp"
    File /oname=$PLUGINSDIR\frames\f03.bmp "${BUILD_RESOURCES_DIR}\splash-frames\f03.bmp"
    File /oname=$PLUGINSDIR\frames\f04.bmp "${BUILD_RESOURCES_DIR}\splash-frames\f04.bmp"
    File /oname=$PLUGINSDIR\frames\f05.bmp "${BUILD_RESOURCES_DIR}\splash-frames\f05.bmp"
    File /oname=$PLUGINSDIR\frames\f06.bmp "${BUILD_RESOURCES_DIR}\splash-frames\f06.bmp"
    File /oname=$PLUGINSDIR\frames\f07.bmp "${BUILD_RESOURCES_DIR}\splash-frames\f07.bmp"
    File /oname=$PLUGINSDIR\frames\f08.bmp "${BUILD_RESOURCES_DIR}\splash-frames\f08.bmp"
    File /oname=$PLUGINSDIR\frames\f09.bmp "${BUILD_RESOURCES_DIR}\splash-frames\f09.bmp"
    File /oname=$PLUGINSDIR\frames\f10.bmp "${BUILD_RESOURCES_DIR}\splash-frames\f10.bmp"
    File /oname=$PLUGINSDIR\frames\f11.bmp "${BUILD_RESOURCES_DIR}\splash-frames\f11.bmp"
    File /oname=$PLUGINSDIR\frames\f12.bmp "${BUILD_RESOURCES_DIR}\splash-frames\f12.bmp"
    File /oname=$PLUGINSDIR\frames\f13.bmp "${BUILD_RESOURCES_DIR}\splash-frames\f13.bmp"
    File /oname=$PLUGINSDIR\frames\f14.bmp "${BUILD_RESOURCES_DIR}\splash-frames\f14.bmp"
    File /oname=$PLUGINSDIR\frames\f15.bmp "${BUILD_RESOURCES_DIR}\splash-frames\f15.bmp"
    BgImage::SetBg $PLUGINSDIR\splash.bmp
    BgImage::Redraw
  !endif
FunctionEnd

Section
  !ifdef SPLASH_IMAGE
    HideWindow
  !endif

  ; ------------------------------------------------------------------
  ; 后台解压子进程：由父进程带 PORTABLE_EXTRACT_MODE=1 环境变量启动，
  ; 只负责清理旧缓存、解压文件、写就绪标记和完成标记，然后直接退出。
  ; ------------------------------------------------------------------
  StrCmp $extractWorkerMode "1" 0 mainStart

  ReadEnvStr $R7 "PORTABLE_EXTRACT_TARGET"
  StrCpy $INSTDIR $R7
  !ifdef UNPACK_DIR_NAME
    StrCpy $R5 "$LOCALAPPDATA\${UNPACK_DIR_NAME}"

    ; 清理旧版本缓存目录（仍被旧实例占用的会删不掉，忽略即可，下次再清）。
    CreateDirectory "$R5"
    ClearErrors
    FindFirst $R3 $R4 "$R5\*"
    worker_cleanup_loop:
      StrCmp $R4 "" worker_cleanup_done
      StrCmp $R4 "." worker_cleanup_next
      StrCmp $R4 ".." worker_cleanup_next
      StrCmp $R4 "${VERSION}" worker_cleanup_next
      ClearErrors
      RMDir /r "$R5\$R4"
      Delete "$R5\$R4"
    worker_cleanup_next:
      FindNext $R3 $R4
      Goto worker_cleanup_loop
    worker_cleanup_done:
    FindClose $R3
  !endif

  ; 清理当前版本残留目录后重新解压
  RMDir /r $INSTDIR
  CreateDirectory $INSTDIR
  SetOutPath $INSTDIR
  !insertmacro EXTRACT_APP_FILES

  ; 就绪标记：供下次启动判断是否跳过解压
  FileOpen $R0 "$INSTDIR\app-ready.flag" w
  IfErrors workerDone
  FileClose $R0

  workerDone:
  ; 完成标记：父进程轮询到后立即停止动画
  FileOpen $R0 "$INSTDIR\extract.done" w
  IfErrors workerQuit
  FileClose $R0
  workerQuit:
  SetErrorLevel 0
  Quit

  ; ------------------------------------------------------------------
  ; 主进程：常规启动流程
  ; ------------------------------------------------------------------
  mainStart:
  ; 默认解压到插件目录（临时），设置了 UNPACK_DIR_NAME 时使用持久缓存目录。
  StrCpy $INSTDIR "$PLUGINSDIR\app"
  !ifdef UNPACK_DIR_NAME
    ; 缓存按版本分子目录：$LOCALAPPDATA\<UNPACK_DIR_NAME>\<VERSION>。
    ; 关键：源码改动会让签名(VERSION)变化，若仍原地覆盖旧缓存，而旧实例正在运行、
    ; 占用其中的 dll/exe，NSIS 的 CopyFiles 会失败并弹"应用无法关闭"。
    ; 分版本目录后新版本写到全新目录，不碰旧实例占用的文件。
    StrCpy $R5 "$LOCALAPPDATA\${UNPACK_DIR_NAME}"
    StrCpy $INSTDIR "$R5\${VERSION}"
  !endif

  ; 缓存有效性判断：当前版本目录里存在就绪标记即可直接复用，跳过解压
  !ifdef UNPACK_DIR_NAME
    IfFileExists "$INSTDIR\app-ready.flag" cache_valid cache_invalid
  !else
    Goto cache_invalid
  !endif

  cache_invalid:
    ; 首次解压比较耗时（数百 MB），改成后台子进程解压，
    ; 主进程在这里循环播放启动动画，直到解压完成标记出现才停止。
    !ifdef SPLASH_IMAGE
      Delete "$INSTDIR\extract.done"
      System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXTRACT_MODE", "1").r0'
      System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXTRACT_TARGET", "$INSTDIR").r0'
      Exec '"$EXEPATH"'
      System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXTRACT_MODE", "0").r0'
      System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXTRACT_TARGET", "").r0'

      StrCpy $R6 "0"
    extract_wait_loop:
      Call PlaySplashAnimation
      IfFileExists "$INSTDIR\extract.done" extract_wait_done
      IntOp $R6 $R6 + 1
      ; 安全上限：400 轮约 9.6 分钟，避免子进程异常时无限循环
      ; NSIS IntCmp 参数顺序：(相等, 小于, 大于)
      IntCmp $R6 400 extract_wait_timeout 0 extract_wait_timeout
      Goto extract_wait_loop
    extract_wait_timeout:
      MessageBox MB_ICONSTOP "首次初始化超时，请重新启动程序。"
      SetErrorLevel 1
      Quit
    extract_wait_done:
      Delete "$INSTDIR\extract.done"
      BgImage::SetBg "$PLUGINSDIR\frames\f00.bmp"
      BgImage::Redraw
    !else
      ; 无启动动画时保持原有同步解压逻辑
      RMDir /r $INSTDIR
      CreateDirectory $INSTDIR
      SetOutPath $INSTDIR
      !insertmacro EXTRACT_APP_FILES
      FileOpen $R0 "$INSTDIR\app-ready.flag" w
      IfErrors cache_valid
      FileClose $R0
    !endif

  cache_valid:
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_DIR", "$EXEDIR").r0'
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_FILE", "$EXEPATH").r0'
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_APP_FILENAME", "${APP_FILENAME}").r0'
  ${StdUtils.GetAllParameters} $R0 0

  !ifdef SPLASH_IMAGE
    BgImage::Destroy
  !endif

  ExecWait "$INSTDIR\${APP_EXECUTABLE_FILENAME} $R0" $0
  SetErrorLevel $0

  SetOutPath $EXEDIR
  ; 关键：不再删除缓存目录，下次启动直接复用
SectionEnd
