import { randomUUID } from 'node:crypto'
/**
 * 信令服务内存设备注册表 (纯内存，不落地存储任何用户数据)
 */

export interface RegisteredDevice {
  deviceCode: string
  displayName?: string
  publicKey?: string
  socket: any
  connectionId: string
  registeredAt: number
  lastSeenAt: number
}

export class SessionRegistry {
  private devices = new Map<string, RegisteredDevice>()

  public register(deviceCode: string, socket: any, displayName?: string, publicKey?: string): void {
    const clean = deviceCode.replace(/\s+/g, '')
    const now = Date.now()
    this.devices.set(clean, {
      deviceCode,
      displayName,
      publicKey,
      socket,
      connectionId: randomUUID(),
      registeredAt: now,
      lastSeenAt: now
    })
  }

  public unregisterBySocket(socket: any): string | null {
    for (const [code, dev] of this.devices.entries()) {
      if (dev.socket === socket) {
        this.devices.delete(code)
        return dev.deviceCode
      }
    }
    return null
  }

  public getBySocket(socket: any): RegisteredDevice | undefined {
    for (const dev of this.devices.values()) {
      if (dev.socket === socket) {
        return dev
      }
    }
    return undefined
  }

  public get(deviceCode: string): RegisteredDevice | undefined {
    const clean = deviceCode.replace(/\s+/g, '')
    return this.devices.get(clean)
  }

  public snapshot() {
    return Array.from(this.devices, ([code, { displayName, registeredAt, lastSeenAt }]) => ({
      code, name: (displayName || '').replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, '').trim(),
      registeredAt, lastSeenAt
    }))
  }

  public get count(): number {
    return this.devices.size
  }
}
