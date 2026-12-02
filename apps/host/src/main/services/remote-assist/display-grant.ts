type Point = {x: number; y: number}
export function resolveDisplayGrant(id: string | undefined, displays: ReadonlyArray<{id:number; bounds:{x:number;y:number;width:number;height:number}}>, toPixels: (p:Point)=>Point) {
  const d = displays.find(item => String(item.id) === id)
  if (!d || !id) return null
  const b = d.bounds
  return {displayId:id, point:toPixels({x: b.x + Math.floor(b.width/2), y: b.y + Math.floor(b.height/2)})}
}
export function approvedSource<T extends {display_id:string}>(sources: T[], id: string | undefined) {
  return id ? sources.find(source => source.display_id === id) : undefined
}

/** Electron 33 reports desktop capture as media with an empty device list. */
export class BrowserCapturePermit {
  private expires = 0
  private granted = false
  arm(now=Date.now()):void { this.expires=now+4000; this.granted=false }
  active(now=Date.now()):boolean { return this.expires>now }
  permission(kind:string,details:{mediaTypes?:unknown},now=Date.now()):boolean {
    if (!this.active(now) || this.granted) return false
    const desktop = kind==='display-capture' || (kind==='media' && Array.isArray(details.mediaTypes) && details.mediaTypes.length===0)
    if (desktop) this.granted=true
    return desktop
  }
  take(now=Date.now()):boolean {
    const allowed=this.active(now)
    this.expires=0
    return allowed
  }
}
