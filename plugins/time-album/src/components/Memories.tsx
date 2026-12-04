import { useMemo, useRef, useState } from 'react'
import { geoEquirectangular, geoPath } from 'd3-geo'
import { feature } from 'topojson-client'
import world from 'world-atlas/land-50m.json'
import { getSDK } from '@doujiao/plugin-sdk'
import { ages, locations, trips, type Place } from '../lib/memories'
import { parseExifFromBytes, parseExifFromDataUrl } from '../lib/exif-parser'
import { photoKey } from '../lib/discovery'
import { useFeatureIndex } from '../lib/use-feature-index'
import { Grid, type Library } from './Discover'
import type { PhotoItem } from '../types/album'

const coastline = geoPath(
  geoEquirectangular()
    .translate([500, 250])
    .scale(1000 / (2 * Math.PI))
)(feature(world, world.objects.land))
const coord = (p: Place) => p.lat.toFixed(3) + '°, ' + p.lon.toFixed(3) + '°'
function Atlas({ points, view }: { points: Place[]; view: Library['view'] }) {
  const [zoom, scale] = useState(1)
  const [center, move] = useState([500, 250])
  const [selected, select] = useState<Place[]>([])
  const drag = useRef<number[]>()
  const groups = useMemo(() => {
    const bins = new Map<string, Place[]>()
    for (const p of points) {
      const key = [Math.round((p.lon * zoom) / 12), Math.round((p.lat * zoom) / 12)].join()
      if (!bins.has(key)) bins.set(key, [])
      bins.get(key)!.push(p)
    }
    return Array.from(bins.values())
  }, [zoom, points])
  const x = (p: Place) => ((180 + p.lon) * 1000) / 360,
    y = (p: Place) => ((90 - p.lat) * 500) / 180
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <button className="chip" onClick={() => scale(Math.min(1024, zoom * 2))}>
          放大
        </button>
        <button className="chip" onClick={() => scale(Math.max(1, zoom / 2))}>
          缩小
        </button>
        <button
          className="chip"
          onClick={() => {
            move([500, 250])
            scale(1)
            select([])
          }}
        >
          全球
        </button>
        <span className="text-xs">点击数字查看照片，拖动地图平移 · 离线海岸线数据来自 Natural Earth</span>
      </div>
      <svg
        className="w-full rounded-2xl touch-none select-none"
        style={{ background: '#dbecef', cursor: 'grab' }}
        role="img"
        aria-label="照片拍摄地点"
        viewBox={[center[0] - 500 / zoom, center[1] - 250 / zoom, 1000 / zoom, 500 / zoom].join(' ')}
        onPointerDown={(e) => {
          if (e.target === e.currentTarget || (e.target as Element).tagName === 'path') {
            drag.current = [e.clientX, e.clientY, ...center]
            e.currentTarget.setPointerCapture(e.pointerId)
          }
        }}
        onPointerMove={(e) => {
          if (!drag.current) return
          const [a, b, c, d] = drag.current,
            unit = 1000 / e.currentTarget.clientWidth / zoom
          move([
            Math.max(0, Math.min(1000, c - (e.clientX - a) * unit)),
            Math.max(0, Math.min(500, d - (e.clientY - b) * unit))
          ])
        }}
        onLostPointerCapture={() => {
          drag.current = undefined
        }}
      >
        <path d={coastline} fill="#9fc5ad" stroke="#789c88" strokeWidth={0.5 / zoom} />
        {groups.map((group) => {
          const p = group[0]
          const show = () => {
            select(group)
            move([x(p), y(p)])
            scale(Math.min(1024, zoom * 2))
          }
          return (
            <g
              key={p.photo.id}
              transform={'translate(' + x(p) + ' ' + y(p) + ') scale(' + 1 / zoom + ')'}
              onClick={show}
              role="button"
              aria-label={coord(p) + ' 共 ' + group.length + ' 张'}
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter') show()
              }}
              style={{ cursor: 'pointer' }}
            >
              <title>{coord(p)}</title>
              <circle r={18} fill="#bc480e" stroke="white" strokeWidth={2} />
              <text fill="white" textAnchor="middle" y={5} fontSize={group.length > 999 ? 11 : 14}>
                {group.length}
              </text>
            </g>
          )
        })}
      </svg>
      {selected.length > 0 && (
        <>
          <p>
            {coord(selected[0])} 附近 · {selected.length} 张
          </p>
          <Grid photos={selected.map((p) => p.photo)} view={view} />
        </>
      )}
    </>
  )
}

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
        {photos.length} 张照片中有 {points.length} 张带拍摄位置。位置仅在本机处理。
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
      {tab === '地图' && <Atlas points={points} view={view} />}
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
