import type { Pool, PoolClient, Notification } from 'pg'

export interface Revocation {
  leaseId: string, sessionId: string, controllerKey: string, targetKey: string,
  controllerConnection: string, targetConnection: string
}

export class LeaseNotifications {
  private pool: Pool
  private deliver: (r: Revocation) => void
  private client?: PoolClient
  private retry?: NodeJS.Timeout
  private stopped = false
  constructor(pool: Pool, deliver: (r: Revocation) => void) { this.pool=pool; this.deliver=deliver }
  private receive = (n: Notification) => {
    if (n.channel !== 'ra_lease_revoked' || !n.payload) return
    try {
      const r=JSON.parse(n.payload)
      if (['leaseId','sessionId','controllerKey','targetKey','controllerConnection','targetConnection']
          .every(k=>typeof r?.[k]==='string')) this.deliver(r)
    } catch { /* Malformed notification cannot grant access. */ }
  }
  private lost = () => {
    this.release()
    if (!this.stopped && !this.retry) {
      console.warn('[accounts] lease notifications unavailable; clients continue enforcing lease expiry')
      this.retry=setTimeout(()=>{this.retry=undefined; void this.start()},2000)
      this.retry.unref()
    }
  }
  private release() {
    const c=this.client
    if (c) {
      this.client=undefined
      c.off('notification',this.receive).off('error',this.lost).off('end',this.lost)
      c.release(true)
    }
  }
  async start() {
    try {
      const c=await this.pool.connect()
      if (this.stopped) { c.release(true); return }
      this.client=c
      c.on('notification',this.receive).on('error',this.lost).on('end',this.lost)
      await c.query('LISTEN ra_lease_revoked')
    } catch { this.lost() }
  }
  stop() { this.stopped=true; clearTimeout(this.retry); this.release() }
}
