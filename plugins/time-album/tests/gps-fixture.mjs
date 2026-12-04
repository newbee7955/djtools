export function fixture(little, dms = [31, 30, 0, 121, 15, 0], hemisphere = 'SW') {
  const bytes = new Uint8Array(140)
  bytes.set([255, 216, 255, 225, 0, 136, 69, 120, 105, 102, 0, 0])
  const view = new DataView(bytes.buffer, 12)
  const short = (at, n) => view.setUint16(at, n, little),
    long = (at, n) => view.setUint32(at, n, little)
  short(0, little ? 0x4949 : 0x4d4d)
  short(2, 42)
  long(4, 8)
  short(8, 1)
  short(10, 0x8825)
  short(12, 4)
  long(14, 1)
  long(18, 26)
  short(26, 4)
  for (let i = 0; i < 4; i++) {
    const pos = 28 + i * 12
    short(pos, i + 1)
    short(pos + 2, i % 2 ? 5 : 2)
    long(pos + 4, i % 2 ? 3 : 2)
    if (i % 2) long(pos + 8, i === 1 ? 80 : 104)
    else view.setUint8(pos + 8, hemisphere.charCodeAt(i / 2))
  }
  for (let i = 0; i < 6; i++) {
    long(80 + i * 8, dms[i])
    long(84 + i * 8, 1)
  }
  return bytes
}
