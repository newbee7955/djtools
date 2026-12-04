import { useMemo, useState } from 'react'
import { trips, type Place } from '../lib/memories'
import { tripPlaces } from '../lib/trip-places'
import { Grid, type Library } from './Discover'

export default function Trips({ points, view }: { points: Place[]; view: Library['view'] }) {
  const albums = useMemo(() => trips(points).map((group) => ({ group, ...tripPlaces(group) })), [points])
  const [trip, open] = useState<string>()
  return (
    <>
      <p>按拍摄位置和日期推测行程。相隔超过两天或 800 公里会分组，有常驻地时会排除附近 50 公里内的照片。</p>
      <p className="text-xs">地名由离线数据估算，按首次拍摄顺序排列。展开可查看首张照片的坐标。</p>
      {!albums.length && <p>暂无行程，每段至少需要两张带位置的照片。</p>}
      {albums.map(({ group, names, first }, i) => {
        const start = group[0],
          id = start.photo.id
        const expanded = trip === id
        const shown = expanded ? names : names.slice(0, 3)
        return (
          <section key={id} className="border p-3 rounded-xl space-y-3">
            <button
              className="text-left w-full"
              aria-expanded={expanded}
              onClick={() => open(expanded ? '' : id)}
            >
              <strong className="block break-words">
                旅行 {albums.length - i} ·{' '}
                {shown.length ? shown.map((name) => name + '附近').join('、') : '附近地名未知'}
                {shown.length < names.length && ' 等 ' + names.length + ' 处'}
              </strong>
              <span className="block text-xs mt-2">
                {start.photo.dateStr} — {group[group.length - 1].photo.dateStr} · {group.length} 张 ·{' '}
                {expanded ? '收起' : '查看全部'}
              </span>
              {(expanded || !names.length) && (
                <span className="block text-xs mt-2">
                  首张照片 · {first && first + '附近 · '}
                  {start.lat.toFixed(3)}°, {start.lon.toFixed(3)}°
                </span>
              )}
            </button>
            <Grid photos={(expanded ? group : group.slice(0, 5)).map((p) => p.photo)} view={view} />
          </section>
        )
      })}
    </>
  )
}
