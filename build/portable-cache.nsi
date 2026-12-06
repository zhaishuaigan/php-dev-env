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
    File /oname=$PLUGINSDIR\splash.bmp "${SPLASH_IMAGE}"
    BgImage::SetBg $PLUGINSDIR\splash.bmp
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
      !ifdef APP_DIR_32
        File /r "${APP_DIR_32}\*.*"
      !else
        !insertmacro extractEmbeddedAppPackage
      !endif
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
    BgImage::Destroy
  !endif

  ExecWait "$INSTDIR\${APP_EXECUTABLE_FILENAME} $R0" $0
  SetErrorLevel $0

  SetOutPath $EXEDIR
  ; 关键：不再删除缓存目录，下次启动直接复用
SectionEnd
