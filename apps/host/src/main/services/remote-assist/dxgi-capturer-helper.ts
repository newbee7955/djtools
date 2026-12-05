import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const directory = typeof __dirname === 'string' ? __dirname : path.dirname(fileURLToPath(import.meta.url))
const MAGIC = 0x32474a44
const HEADER = 32
export interface CaptureProfile {width:number; height:number; fps:number; refresh?:boolean}
export interface NativeFrame {width:number; height:number; dropped:number; cursor:number; timestamp:number; pixels:Uint8Array}
interface Pending {resolve:(frame: NativeFrame)=>void; reject:(error:Error)=>void; timer:ReturnType<typeof setTimeout>}

export class DxgiCapturerHelper {
  private child: ChildProcessWithoutNullStreams | null = null
  private token = ''
  private pending: Pending | null = null
  private header = Buffer.alloc(HEADER)
  private headerBytes = 0
  private pixels: Buffer | null = null
  private pixelBytes = 0
  private readonly helperPath: string
  private readonly spawnHelper?: () => ChildProcessWithoutNullStreams

  constructor(options: {helperPath?:string; spawnHelper?:()=>ChildProcessWithoutNullStreams} = {}) {
    this.spawnHelper = options.spawnHelper
    const name = 'doujiao-dxgi-capturer.exe'
    const candidates = [process.resourcesPath && path.join(process.resourcesPath,'bin',name),
      path.resolve(directory,'../../native/dxgi-screen-capturer/bin',name),
      path.resolve(process.cwd(),'apps/host/native/dxgi-screen-capturer/bin',name),
      path.resolve(process.cwd(),'native/dxgi-screen-capturer/bin',name)]
    this.helperPath = options.helperPath || candidates.find(p=>p && fs.existsSync(p)) || name
  }

  async start(point: {x:number;y:number}): Promise<void> {
    if (this.child) throw new Error('capture already started')
    if (!Number.isInteger(point?.x) || !Number.isInteger(point?.y)) throw new Error('display selection required')
    const child = this.spawnHelper ? this.spawnHelper() : spawn(this.helperPath,[],{stdio:'pipe',windowsHide:true})
    this.child = child
    this.token = randomBytes(32).toString('hex')
    child.stdout.on('data',(chunk:Buffer)=>{ if (this.child === child) this.onData(chunk) })
    const failed = () => { if (this.child === child) void this.stop() }
    child.on('error',failed)
    child.on('exit',failed)
    child.stdin.on('error',failed)
    child.stderr.resume()
    await this.command('HELLO ' + this.token + ' ' + point.x + ' ' + point.y, true)
  }

  async readFrame(profile:CaptureProfile): Promise<NativeFrame> {
    const {width,height,fps} = profile
    if (![width,height].every(n=>Number.isInteger(n) && n >= 0 && n <= 8192) ||
        ![15,30,60].includes(fps)) throw new Error('invalid capture profile')
    return this.command(['FRAME',this.token,width,height,fps,...(profile.refresh===true?['refresh']:[])].join(' '),false)
  }

  private command(line:string, hello:boolean):Promise<NativeFrame> {
    if (!this.child) return Promise.reject(new Error('capture stopped'))
    if (this.pending) return Promise.reject(new Error('capture frame in flight'))
    this.headerBytes = this.pixelBytes = 0
    this.pixels = null
    return new Promise((resolve,reject)=>{
      const timer = setTimeout(()=>void this.stop(),hello ? 2200 : 2000)
      this.pending = {resolve,reject,timer}
      this.child!.stdin.write(line+'\n')
    })
  }

  private onData(chunk:Buffer): void {
    if (!this.pending) return
    let offset = 0
    if (this.headerBytes < HEADER) {
      const count = Math.min(HEADER-this.headerBytes,chunk.length)
      chunk.copy(this.header,this.headerBytes,0,count)
      this.headerBytes += count
      offset += count
      if (this.headerBytes < HEADER) return
      const width = this.header.readUInt32LE(8), height = this.header.readUInt32LE(12)
      if (this.header.readUInt32LE(0) !== MAGIC || width > 8192 || height > 8192 || width*height > 16777216 ||
          (width === 0) !== (height === 0)) { void this.stop(); return }
      this.pixels = Buffer.allocUnsafeSlow(width*height*4)
    }
    const pixels = this.pixels!
    if (chunk.length-offset > pixels.length-this.pixelBytes) { void this.stop(); return }
    this.pixelBytes += chunk.copy(pixels,this.pixelBytes,offset)
    if (this.pixelBytes !== pixels.length) return
    const pending = this.pending
    clearTimeout(pending.timer)
    this.pending = null
    this.pixels = null
    if (this.header.readUInt32LE(4) > 2) {pending.reject(new Error('native capture interrupted'));void this.stop();return}
    pending.resolve({width:this.header.readUInt32LE(8),height:this.header.readUInt32LE(12),
      dropped:this.header.readUInt32LE(16),cursor:this.header.readUInt32LE(20),
      timestamp:Number(this.header.readBigUInt64LE(24)),pixels})
  }

  async stop():Promise<void> {
    const child = this.child
    this.child = null
    this.token = ''
    if (this.pending) {clearTimeout(this.pending.timer);this.pending.reject(new Error('native capture stopped'));this.pending=null}
    this.pixels = null
    if (child) {child.stdin.end();child.kill()}
  }
}
