import type * as Electron from 'electron'

type Runtime = Pick<typeof Electron, 'clipboard' | 'ClipboardItem' | 'nativeImage'>
const rawFormat = (name: string) => 'electron application/osclipboard;format="' + name + '"'

export function clipboardAccess({ clipboard, ClipboardItem, nativeImage }: Runtime) {
  async function readFormat(matches: (type: string) => boolean): Promise<Blob | undefined> {
    for (const item of await clipboard.read()) {
      const type = item.types.find(matches)
      if (type) {
        const data = await item.getType(type)
        if ('arrayBuffer' in data) return data
      }
    }
  }
  async function readImage() {
    const blob = await readFormat(type => type.startsWith('image/'))
    return blob ? nativeImage.createFromBuffer(Buffer.from(await blob.arrayBuffer())) : nativeImage.createEmpty()
  }
  async function writeBuffers(formats: Record<string, Buffer>): Promise<void> {
    const entries = Object.entries(formats).map(([name, bytes]) => [rawFormat(name), new Blob([new Uint8Array(bytes)])])
    await clipboard.write([new ClipboardItem(Object.fromEntries(entries))])
  }
  return {
    readImage,
    readText: () => clipboard.readText(),
    readHTML: async () => (await readFormat(type => type === 'text/html'))?.text() ?? '',
    readBuffer: async (name: string) => {
      const data = await readFormat(type => type.toLowerCase() === rawFormat(name).toLowerCase())
      return data ? Buffer.from(await data.arrayBuffer()) : Buffer.alloc(0)
    },
    writeText: (value: string) => clipboard.writeText(value),
    writeImage: (image: Electron.NativeImage) => clipboard.write([new ClipboardItem({
      'image/png': new Blob([new Uint8Array(image.toPNG())], { type: 'image/png' })
    })]),
    writeBuffers
  }
}

export function systemClipboard() {
  return clipboardAccess(require('electron') as Runtime)
}
