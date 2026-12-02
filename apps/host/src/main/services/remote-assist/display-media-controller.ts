import { desktopCapturer, session, type WebContents } from 'electron'
import { approvedSource, BrowserCapturePermit } from './display-grant.ts'

type Grant = {id?:string; permit:BrowserCapturePermit}

export class DisplayMediaController {
  private grants = new Map<WebContents, Grant>()

  constructor(partitionName: string) {
    const ses = session.fromPartition(partitionName)
    ses.setPermissionRequestHandler((contents, permission, callback, details) => {
      const grant = this.grants.get(contents)
      if (!grant || !details.isMainFrame || contents.mainFrame.url !== details.requestingUrl) return callback(false)
      callback(permission === 'fullscreen' || (!!grant.id && grant.permit.permission(permission,details as Electron.MediaAccessPermissionRequest)))
    })
    ses.setPermissionCheckHandler((contents, permission, _origin, details) => {
      if (!contents || !this.grants.has(contents)) return false
      const grant = this.grants.get(contents)!
      const kind = String(permission)
      return kind === 'fullscreen' || (!!grant.id && grant.permit.active() &&
        (kind==='display-capture' || (kind==='media' && details.mediaType==='unknown')))
    })
    ses.setDisplayMediaRequestHandler(async (request, callback) => {
      const owner = [...this.grants.keys()].find(w => !w.isDestroyed() && w.mainFrame === request.frame)
      const grant = owner && this.grants.get(owner)
      if (!owner || !grant?.id || !grant.permit.take() || !request.videoRequested || request.audioRequested) return callback({})
      try {
        const sources = await desktopCapturer.getSources({types:['screen'],thumbnailSize:{width:0,height:0},fetchWindowIcons:false})
        const source = approvedSource(sources,grant.id)
        callback(source && !owner.isDestroyed() && this.grants.get(owner)===grant && owner.mainFrame===request.frame ? {video:source} : {})
      } catch { callback({}) }
    })
  }
  arm(contents:WebContents):boolean {
    const grant=this.grants.get(contents)
    if (!grant?.id) return false
    grant.permit.arm()
    return true
  }
  register(contents:WebContents, displayId?:string):()=>void {
    this.grants.set(contents,{id:displayId,permit:new BrowserCapturePermit()})
    return () => this.grants.delete(contents)
  }
}
