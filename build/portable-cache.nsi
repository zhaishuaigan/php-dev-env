!include "common.nsh"
!include "extractAppPackage.nsh"

# https://github.com/electron-userland/electron-builder/issues/3972#issuecomment-505171582
CRCCheck off
WindowIcon Off
AutoCloseWindow True
RequestExecutionLevel ${REQUEST_EXECUTION_LEVEL}

Function .onInit
  !ifndef SPLASH_IMAGE
    SetSilent silent
  !endif

  !insertmacro check64BitAndSetRegView
FunctionEnd

Function .onGUIInit
  InitPluginsDir

  !ifdef SPLASH_IMAGE
    ; 首次解压期间的引导图：BgImage 先铺静态 BMP（也作为 GIF 加载失败时的回退），
    ; 再由 AnimGif 插件在同一个背景窗口上叠加循环播放的 GIF。
    ; Electron 启动后的实时进度动画仍由 Electron 启动窗口接管。
    File /oname=$PLUGINSDIR\splash.bmp "${BUILD_RESOURCES_DIR}\splash.bmp"
    File /oname=$PLUGINSDIR\splash.gif "${BUILD_RESOURCES_DIR}\splash.gif"
    BgImage::SetBg $PLUGINSDIR\splash.bmp
    BgImage::Redraw

    ; BgImage 创建的顶层窗口类名固定为 NSISBGImage，找到后把 GIF 画在它上面。
    ; 找不到窗口时保持静态 BMP，不影响启动流程。
    FindWindow $R1 "NSISBGImage" ""
    StrCmp $R1 "" splash_gif_done
    AnimGif::play /NOUNLOAD /HWND=$R1 /HALIGN=50 /VALIGN=50 /FIT=BOTH /BGCOL=0x0B0B0C "$PLUGINSDIR\splash.gif"
  splash_gif_done:
  !endif
FunctionEnd

Section
  !ifdef SPLASH_IMAGE
    HideWindow
  !endif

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
    ; 清理旧版本缓存目录（仍被旧实例占用的会删不掉，忽略即可，下次再清）。
    !ifdef UNPACK_DIR_NAME
      CreateDirectory "$R5"
      ClearErrors
      FindFirst $R3 $R4 "$R5\*"
      cleanup_loop:
        StrCmp $R4 "" cleanup_done
        StrCmp $R4 "." cleanup_next
        StrCmp $R4 ".." cleanup_next
        StrCmp $R4 "${VERSION}" cleanup_next
        ClearErrors
        RMDir /r "$R5\$R4"
        Delete "$R5\$R4"
      cleanup_next:
        FindNext $R3 $R4
        Goto cleanup_loop
      cleanup_done:
      FindClose $R3
    !endif

    ; 清理当前版本残留目录后重新解压
    RMDir /r $INSTDIR
    CreateDirectory $INSTDIR
    SetOutPath $INSTDIR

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

    ; 写入就绪标记文件，供下次启动判断
    FileOpen $R0 "$INSTDIR\app-ready.flag" w
    IfErrors cache_valid
    FileClose $R0

  cache_valid:
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_DIR", "$EXEDIR").r0'
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_FILE", "$EXEPATH").r0'
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_APP_FILENAME", "${APP_FILENAME}").r0'
  ${StdUtils.GetAllParameters} $R0 0

  !ifdef SPLASH_IMAGE
    AnimGif::stop
    BgImage::Destroy
  !endif

  ExecWait "$INSTDIR\${APP_EXECUTABLE_FILENAME} $R0" $0
  SetErrorLevel $0

  SetOutPath $EXEDIR
  ; 关键：不再删除缓存目录，下次启动直接复用
SectionEnd
