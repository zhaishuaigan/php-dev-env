!include "common.nsh"
!include "extractAppPackage.nsh"

# https://github.com/electron-userland/electron-builder/issues/3972#issuecomment-505171582
CRCCheck off
WindowIcon Off
AutoCloseWindow True
RequestExecutionLevel ${REQUEST_EXECUTION_LEVEL}

# 切换启动画面帧（frame-NN.bmp 由 .onGUIInit 解压到 $PLUGINSDIR）
!macro SHOW_SPLASH_FRAME N
  !ifdef SPLASH_IMAGE
    BgImage::SetBg "$PLUGINSDIR\splash-${N}.bmp"
    BgImage::Redraw
  !endif
!macroend

# 分阶段解压：每个阶段切换一帧，让首次解压期间能看到进度变化
!macro EXTRACT_STAGED
  ; 12% 程序主体（主 EXE + Electron 运行文件）
  SetOutPath $INSTDIR
  !insertmacro SHOW_SPLASH_FRAME 02
  File "${APP_DIR_64}\*.dll"
  File "${APP_DIR_64}\*.pak"
  File "${APP_DIR_64}\*.bin"
  File "${APP_DIR_64}\*.dat"
  File "${APP_DIR_64}\*.json"
  File "${APP_DIR_64}\*.html"
  File "${APP_DIR_64}\*.txt"
  File "${APP_DIR_64}\*.exe"

  ; 20% 界面资源
  !insertmacro SHOW_SPLASH_FRAME 03
  SetOutPath "$INSTDIR\locales"
  File /r "${APP_DIR_64}\locales\*.*"

  ; 28% 运行库（应用资源 + VC++ 运行库）
  !insertmacro SHOW_SPLASH_FRAME 04
  SetOutPath "$INSTDIR\resources"
  File "${APP_DIR_64}\resources\app.asar"
  File "${APP_DIR_64}\resources\elevate.exe"
  File "${APP_DIR_64}\resources\icon.ico"
  SetOutPath "$INSTDIR\resources\runtime\vc-runtime"
  File /r "${APP_DIR_64}\resources\runtime\vc-runtime\*.*"

  ; 36% Nginx
  !insertmacro SHOW_SPLASH_FRAME 05
  SetOutPath "$INSTDIR\resources\runtime\nginx"
  File /r "${APP_DIR_64}\resources\runtime\nginx\*.*"

  ; 46% Redis
  !insertmacro SHOW_SPLASH_FRAME 06
  SetOutPath "$INSTDIR\resources\runtime\redis"
  File /r "${APP_DIR_64}\resources\runtime\redis\*.*"

  ; 60% PHP（所有版本，用户后续导入的版本也会被包含）
  !insertmacro SHOW_SPLASH_FRAME 07
  SetOutPath "$INSTDIR\resources\runtime\php"
  File /r "${APP_DIR_64}\resources\runtime\php\*.*"

  ; 72% MySQL 配置与文档
  !insertmacro SHOW_SPLASH_FRAME 08
  SetOutPath "$INSTDIR\resources\runtime\mysql"
  File "${APP_DIR_64}\resources\runtime\mysql\LICENSE"
  File "${APP_DIR_64}\resources\runtime\mysql\README"
  SetOutPath "$INSTDIR\resources\runtime\mysql\include"
  File /r "${APP_DIR_64}\resources\runtime\mysql\include\*.*"
  SetOutPath "$INSTDIR\resources\runtime\mysql\share"
  File /r "${APP_DIR_64}\resources\runtime\mysql\share\*.*"

  ; 86% MySQL 可执行程序
  !insertmacro SHOW_SPLASH_FRAME 09
  SetOutPath "$INSTDIR\resources\runtime\mysql\bin"
  File /r "${APP_DIR_64}\resources\runtime\mysql\bin\*.*"

  ; 96% MySQL 依赖库
  !insertmacro SHOW_SPLASH_FRAME 10
  SetOutPath "$INSTDIR\resources\runtime\mysql\lib"
  File /r "${APP_DIR_64}\resources\runtime\mysql\lib\*.*"
!macroend

Function .onInit
  !ifndef SPLASH_IMAGE
    SetSilent silent
  !endif

  !insertmacro check64BitAndSetRegView
FunctionEnd

Function .onGUIInit
  InitPluginsDir

  !ifdef SPLASH_IMAGE
    ; 把 11 帧动画画面嵌入安装包（由 build/make-splash.py 生成）
    File /oname=$PLUGINSDIR\splash-01.bmp "${BUILD_RESOURCES_DIR}\splash-frames\frame-01.bmp"
    File /oname=$PLUGINSDIR\splash-02.bmp "${BUILD_RESOURCES_DIR}\splash-frames\frame-02.bmp"
    File /oname=$PLUGINSDIR\splash-03.bmp "${BUILD_RESOURCES_DIR}\splash-frames\frame-03.bmp"
    File /oname=$PLUGINSDIR\splash-04.bmp "${BUILD_RESOURCES_DIR}\splash-frames\frame-04.bmp"
    File /oname=$PLUGINSDIR\splash-05.bmp "${BUILD_RESOURCES_DIR}\splash-frames\frame-05.bmp"
    File /oname=$PLUGINSDIR\splash-06.bmp "${BUILD_RESOURCES_DIR}\splash-frames\frame-06.bmp"
    File /oname=$PLUGINSDIR\splash-07.bmp "${BUILD_RESOURCES_DIR}\splash-frames\frame-07.bmp"
    File /oname=$PLUGINSDIR\splash-08.bmp "${BUILD_RESOURCES_DIR}\splash-frames\frame-08.bmp"
    File /oname=$PLUGINSDIR\splash-09.bmp "${BUILD_RESOURCES_DIR}\splash-frames\frame-09.bmp"
    File /oname=$PLUGINSDIR\splash-10.bmp "${BUILD_RESOURCES_DIR}\splash-frames\frame-10.bmp"
    File /oname=$PLUGINSDIR\splash-11.bmp "${BUILD_RESOURCES_DIR}\splash-frames\frame-11.bmp"

    BgImage::SetBg $PLUGINSDIR\splash-01.bmp
    BgImage::Redraw
  !endif
FunctionEnd

Section
  !ifdef SPLASH_IMAGE
    HideWindow
  !endif

  ; 默认解压到插件目录（临时），设置了 UNPACK_DIR_NAME 时使用持久缓存目录
  StrCpy $INSTDIR "$PLUGINSDIR\app"
  !ifdef UNPACK_DIR_NAME
    StrCpy $INSTDIR "$LOCALAPPDATA\${UNPACK_DIR_NAME}"
  !endif

  ; 缓存有效性判断：标记文件存在且 VERSION 目录存在则直接复用，跳过解压
  StrCpy $R1 "0"
  !ifdef UNPACK_DIR_NAME
    IfFileExists "$INSTDIR\cache-version.txt" 0 cache_invalid
      FileOpen $R0 "$INSTDIR\cache-version.txt" r
      IfErrors cache_invalid
      FileRead $R0 $R2
      FileClose $R0
      StrCmp $R2 "${VERSION}" cache_valid cache_invalid
  !endif

  cache_invalid:
    ; 缓存不存在或版本不一致：清理后重新解压
    RMDir /r $INSTDIR

    !ifdef APP_DIR_64
      !ifdef APP_DIR_ARM64
        !ifdef APP_DIR_32
          ${if} ${IsNativeARM64}
            File /r "${APP_DIR_ARM64}\*.*"
          ${elseif} ${RunningX64}
            !insertmacro EXTRACT_STAGED
          ${else}
            File /r "${APP_DIR_32}\*.*"
          ${endIf}
        !else
          ${if} ${IsNativeARM64}
            File /r "${APP_DIR_ARM64}\*.*"
          ${else}
            !insertmacro EXTRACT_STAGED
          ${endIf}
        !endif
      !else
        !ifdef APP_DIR_32
          ${if} ${RunningX64}
            !insertmacro EXTRACT_STAGED
          ${else}
            File /r "${APP_DIR_32}\*.*"
          ${endIf}
        !else
          !insertmacro EXTRACT_STAGED
        !endif
      !endif
    !else
      !insertmacro extractEmbeddedAppPackage
    !endif

    ; 写入版本标记文件，供下次启动判断
    FileOpen $R0 "$INSTDIR\cache-version.txt" w
    IfErrors cache_valid
    FileWrite $R0 "${VERSION}"
    FileClose $R0

  cache_valid:
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_DIR", "$EXEDIR").r0'
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_FILE", "$EXEPATH").r0'
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_APP_FILENAME", "${APP_FILENAME}").r0'
  ${StdUtils.GetAllParameters} $R0 0

  !ifdef SPLASH_IMAGE
    !insertmacro SHOW_SPLASH_FRAME 11
    BgImage::Destroy
  !endif

  ExecWait "$INSTDIR\${APP_EXECUTABLE_FILENAME} $R0" $0
  SetErrorLevel $0

  SetOutPath $EXEDIR
  ; 关键：不再删除缓存目录，下次启动直接复用
SectionEnd
