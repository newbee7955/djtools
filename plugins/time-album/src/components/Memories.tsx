import { lazy, useMemo, useState } from 'react'
import { getSDK } from '@doujiao/plugin-sdk'
import { ages, locations, trips, type Place } from '../lib/memories'
import { parseExifFromBytes, parseExifFromDataUrl } from '../lib/exif-parser'
import { photoKey } from '../lib/discovery'
import { useFeatureIndex } from '../lib/use-feature-index'
import { Grid, type Library } from './Discover'
import type { PhotoItem } from '../types/album'

const PhotoMap = lazy(() => import('./PhotoMap').then((m) => ({ default: m.PhotoMap })))
const coord = (p: Place) => p.lat.toFixed(3) + '°, ' + p.lon.toFixed(3) + '°'

async function readLocation(photo: PhotoItem) {
  if (photo.dataUrl) {
    const res = await fetch(photo.dataUrl, { headers: { Range: 'bytes=0-131071' } })
    if (!res.ok) throw Error('读取照片位置失败')
    return parseExifFromBytes(new Uint8Array(await res.arrayBuffer())).gps ?? null
  }
  const sdk = getSDK()
  if (!sdk.workspace.readPhotoPreview)
    return parseExifFromDataUrl(await sdk.workspace.readFile(photo.relativePath, 'time-album')).gps ?? null
  const preview = await sdk.workspace.readPhotoPreview(photo.relativePath)
  return parseExifFromDataUrl(preview.exifHeader || preview.dataUrl).gps ?? null
}
export function Memories({ library, tab }: { library: Library; tab: string }) {
  const { photos, scope, view } = library
  const older = useMemo(
    () => photos.filter((p) => !p.exif?.gpsChecked && !p.exif?.gps && /\.jpe?g$/i.test(p.name)),
    [photos]
  )
  const gps = useFeatureIndex('positions-v1:' + scope, older, readLocation)
  const points = useMemo(
    () => locations(photos, (p) => gps.items?.get(photoKey(p))),
    [photos, gps.items, gps.revision]
  )
  const albums = useMemo(() => trips(points), [points])
  const [trip, open] = useState<string>()
  if (tab === '成长') return <Family {...library} />
  return (
    <>
      <p>
        {photos.length} 张照片中有 {points.length} 张带拍摄位置。拍摄坐标从照片中读取，默认离线显示。
      </p>
      {older.length > gps.count && (
        <div className="flex items-center gap-2 flex-wrap">
          <button className="chip" onClick={() => gps.run(!gps.running)}>
            {gps.running ? '暂停补读' : '补读旧照片位置'}
          </button>
          将读取旧版缓存缺少的 JPEG 信息 · {gps.count} / {older.length}
          {gps.error && <span role="alert">{gps.error}</span>}
        </div>
      )}
      {tab === '地图' && <PhotoMap points={points} view={view} />}
      {tab === '旅行' && (
        <>
          <p>
            按拍摄位置和日期推测行程。相隔超过两天或 800 公里会分组，有常驻地时会排除附近 50 公里内的照片。
          </p>
          {!albums.length && <p>暂无行程，每段至少需要两张带位置的照片。</p>}
          {albums.map((group, i) => {
            const first = group[0],
              id = first.photo.id
            return (
              <section key={id} className="border p-3 rounded-xl space-y-3">
                <button className="text-left w-full" onClick={() => open(trip === id ? '' : id)}>
                  <strong>
                    旅行 {albums.length - i}　{first.photo.dateStr} — {group[group.length - 1].photo.dateStr}
                  </strong>
                  <span className="block text-xs mt-2">
                    {coord(first)} 附近 · {group.length} 张 · {trip === id ? '收起' : '查看全部'}
                  </span>
                </button>
                <Grid photos={(trip === id ? group : group.slice(0, 5)).map((p) => p.photo)} view={view} />
              </section>
            )
          })}
        </>
      )}
    </>
  )
}

function Family({ people, photos, scope, view }: Library) {
  const [person, setPerson] = useState('')
  const profile = people.find((p) => p.id === person) ?? people[0]
  const [revision, update] = useState(0)
  if (!profile) return <p>请先到人物页标记家庭成员，再查看成长时间轴。</p>
  const key = 'birthday:' + scope + ':' + profile.id,
    birth = localStorage.getItem(key) || ''
  const ids = new Set(profile.photoIds)
  const months = new Map<string, PhotoItem[]>()
  for (const p of photos.filter((p) => ids.has(p.id)).sort((a, b) => a.dateStr.localeCompare(b.dateStr))) {
    const month = p.dateStr.slice(0, 7)
    if (!months.has(month)) months.set(month, [])
    months.get(month)!.push(p)
  }
  return (
    <>
      <div className="flex flex-wrap gap-3 items-center">
        <select aria-label="家庭成员" value={profile.id} onChange={(e) => setPerson(e.target.value)}>
          {people.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <label>
          生日（可选，仅存在本机）{' '}
          <input
            type="date"
            value={birth}
            onChange={(e) => {
              localStorage.setItem(key, e.target.value)
              update(revision + 1)
            }}
          />
        </label>
      </div>
      {!months.size && <p>当前相册中还没有这位成员的照片。</p>}
      {Array.from(months, ([month, list]) => (
        <section key={month} className="space-y-3 border-l-2 border-orange-300 pl-5 pb-4">
          <strong>
            {month}　{ages(birth, list[0].dateStr)} · {list.length} 张
          </strong>
          <Grid photos={list} view={view} />
        </section>
      ))}
    </>
  )
}
