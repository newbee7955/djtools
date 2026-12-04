!macro customUnInstallCheck
  # 忽略历史旧版本卸载器的返回值，严禁因历史版本卸载冲突或退出码非0而终止安装
  DetailPrint "旧版本卸载检查完成，继续执行覆盖安装..."
!macroend

!macro customUnInstallCheckCurrentUser
  DetailPrint "旧版本卸载检查完成，继续执行覆盖安装..."
!macroend

!macro customRemoveFiles
  # 自定义清理逻辑：更新场景下避免使用 un.atomicRMDir 移动文件到临时目录导致的文件占用冲突
  ${if} ${isUpdated}
    DetailPrint "准备更新，由新安装程序覆盖文件..."
  ${else}
    DetailPrint "正在清理安装目录..."
    RMDir /r "$INSTDIR"
  ${endif}
!macroend

!macro moveAlbumModel FILE GROUP
  ${If} ${FileExists} "$INSTDIR\resources\album-assets\${FILE}"
  ${AndIfNot} ${FileExists} "$APPDATA\doujiao\album-models\${FILE}"
  ${AndIfNot} ${FileExists} "$APPDATA\doujiao\album-models\${GROUP}.removed"
    CreateDirectory "$APPDATA\doujiao\album-models"
    Rename "$INSTDIR\resources\album-assets\${FILE}" "$APPDATA\doujiao\album-models\${FILE}"
    # Different drives may prevent a rename. The host also verifies and imports legacy files.
    ClearErrors
  ${EndIf}
!macroend

!macro customInstall
  !insertmacro moveAlbumModel "visual.litertlm" "vision"
  !insertmacro moveAlbumModel "chi_sim.traineddata.gz" "ocr"
  !insertmacro moveAlbumModel "eng.traineddata.gz" "ocr"
  # 安装完成后清理历史残留的临时文件（严禁重命名已释放的新 exe）
  ${if} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}.old"
    Delete /REBOOTOK "$INSTDIR\${APP_EXECUTABLE_FILENAME}.old"
  ${endif}
!macroend
