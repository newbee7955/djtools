const {contextBridge, ipcRenderer}=require('electron')
const gif='data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs='
contextBridge.exposeInMainWorld('doujiaoSDK',{
  lifecycle:{
    setAlbumAnalysisActive: active => ipcRenderer.invoke('plugin:lifecycle:set-album-analysis-active',active),
    onShown: cb => { const fn=()=>cb();ipcRenderer.on('plugin:lifecycle:shown',fn);return ()=>ipcRenderer.removeListener('plugin:lifecycle:shown',fn) }
  },
  workspace:{
    getDirectory:async ()=>'synthetic-album',
    listFiles:()=>ipcRenderer.invoke('fixture:list-album'),
    readFile:async ()=>gif,readPhotoPreview:async ()=>({dataUrl:gif})
  }
})
