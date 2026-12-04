import { useEffect, useMemo, useRef, useState } from 'react'
import * as L from 'leaflet'
import { feature } from 'topojson-client'
import world from 'world-atlas/land-50m.json'
import cityData from '../lib/places.json' with { type: 'json' }
import { clusters, coordinate, nearestName, validPoint, type City } from '../lib/map-places'
import { StreetTiles } from '../lib/map-tiles'
import type { GPS, Place } from '../lib/memories'
import type { Library } from './Discover'
import { PhotoThumbnail } from './PhotoThumbnail'
import 'leaflet/dist/leaflet.css'
import './photo-map.css'

const cities = cityData as City[]
const land = feature(world, world.objects.land)
const ll = (p: GPS): L.LatLngTuple => [p.lat, p.lon]

function fit(map: L.Map, points: Place[], maxZoom = 12) {
  if (!points.length) return
  map.fitBounds(L.latLngBounds(points.map(ll)), { padding: [42, 42], maxZoom, animate: false })
}

// Reserve space for photo pins and the most populous places first.
function drawNames(map: L.Map, layer: L.LayerGroup, pins: L.Point[]) {
  const bounds = map.getBounds()
  const size = map.getSize()
  const occupied: L.Point[] = []
  for (const [name, lat, lon] of cities) {
    if (!bounds.contains([lat, lon])) continue
    const base = map.latLngToContainerPoint([lat, lon])
    const shift = [0, 36, -36, 48, -48].find((dy) => {
      const pos = base.add([0, dy])
      if (pos.y < 12 || pos.y > size.y - 22 || pos.x < 22 || pos.x > size.x - 22) return false
      if (pins.some((p) => Math.abs(p.x - pos.x) < 54 && Math.abs(p.y - pos.y) < 32)) return false
      return !occupied.some((p) => Math.abs(p.x - pos.x) < 102 && Math.abs(p.y - pos.y) < 42)
    })
    if (shift === undefined) continue
    occupied.push(base.add([0, shift]))
    const text = document.createElement('span')
    text.textContent = name
    L.marker([lat, lon], {
      interactive: false,
      keyboard: false,
      pane: 'names',
      icon: L.divIcon({
        className: 'place-name',
        html: text,
        iconSize: [96, 20],
        iconAnchor: [48, 10 - shift]
      })
    }).addTo(layer)
    if (occupied.length > 100) break
  }
}

export function PhotoMap({ points, view }: { points: Place[]; view: Library['view'] }) {
  const places = useMemo(() => points.filter(validPoint), [points])
  const canvas = useRef<HTMLDivElement>(null)
  const map = useRef<L.Map>()
  const autoFit = useRef(true)
  const list = useRef<HTMLDivElement>(null)
  const [online, setOnline] = useState(false)
  const [tileError, setTileError] = useState(false)
  const [selection, setSelection] = useState<Set<string>>()
  const [focused, focus] = useState<string>()
  const [count, more] = useState(40)
  const [copied, copyStatus] = useState('')
  const current = places.length === 1 ? places[0] : places.find((p) => p.photo.id === focused)
  const displayed = useMemo(
    () => (selection ? places.filter((p) => selection.has(p.photo.id)) : places),
    [places, selection]
  )
  const name = useMemo(() => (current ? nearestName(current, cities) : ''), [current])
  const reset = () => {
    setSelection(undefined)
    focus(undefined)
    more(40)
    copyStatus('')
    if (list.current) list.current.scrollTop = 0
  }
  const locate = (p: Place) => {
    autoFit.current = false
    focus(p.photo.id)
    copyStatus('')
    map.current?.setView(ll(p), 19, { animate: false })
  }
  const pick = (group: Place[]) => {
    autoFit.current = false
    setSelection(new Set(group.map((p) => p.photo.id)))
    more(40)
    copyStatus('')
    if (list.current) list.current.scrollTop = 0
    if (group.every((p) => p.lat === group[0].lat && p.lon === group[0].lon)) locate(group[0])
    else {
      focus(undefined)
      const m = map.current!
      const old = m.getZoom()
      fit(m, group, 20)
      if (m.getZoom() <= old) m.setZoom(Math.min(old + 1, 20), { animate: false })
    }
  }

  useEffect(() => {
    const m = L.map(canvas.current!, {
      zoomControl: false,
      attributionControl: false,
      zoomAnimation: false,
      markerZoomAnimation: false,
      minZoom: 1,
      maxZoom: 20,
      maxBounds: [
        [-85.05113, -180],
        [85.05113, 180]
      ],
      maxBoundsViscosity: 1
    }).setView([24, 108], 3)
    map.current = m
    m.createPane('land').style.zIndex = '150'
    m.createPane('names').style.zIndex = '350'
    L.geoJSON(land, {
      pane: 'land',
      interactive: false,
      style: { color: '#79a99b', weight: 1, fillColor: '#d9e9d7', fillOpacity: 1 }
    }).addTo(m)
    L.control.scale({ imperial: false, position: 'bottomleft' }).addTo(m)
    const touched = () => {
      autoFit.current = false
    }
    const element = m.getContainer()
    element.addEventListener('wheel', touched)
    element.addEventListener('pointerdown', touched)
    element.addEventListener('keydown', touched)
    const observer = new ResizeObserver(() => m.invalidateSize({ pan: false }))
    observer.observe(element)
    return () => {
      observer.disconnect()
      element.removeEventListener('wheel', touched)
      element.removeEventListener('pointerdown', touched)
      element.removeEventListener('keydown', touched)
      m.remove()
      map.current = undefined
    }
  }, [])

  useEffect(() => {
    const m = map.current!
    if (autoFit.current) fit(m, places)
  }, [places])

  useEffect(() => {
    const m = map.current!
    const markers = L.layerGroup().addTo(m)
    const labels = L.layerGroup().addTo(m)
    const draw = () => {
      markers.clearLayers()
      labels.clearLayers()
      const pins: L.Point[] = []
      const bounds = m.getBounds().pad(0.18)
      const groups = clusters(
        places.filter((p) => bounds.contains(ll(p))),
        (p) => m.project(ll(p))
      )
      for (const group of groups) {
        const n = group.points.length
        const active = group.points.find((p) => p.photo.id === current?.photo.id)
        const point = active ?? group
        const pos = m.latLngToContainerPoint(ll(point))
        pins.push(pos)
        if (active) pins.push(pos.subtract([0, 29]))
        const description =
          n === 1 ? group.points[0].photo.name + ' · ' + coordinate(point) : n + ' 张照片，点击展开'
        const icon = L.divIcon({
          className: 'photo-pin' + (active ? ' is-selected' : ''),
          html: String(n),
          iconSize: [38, 38],
          iconAnchor: active ? [19, 48] : [19, 19]
        })
        const marker = L.marker(ll(point), {
          icon,
          title: description,
          alt: description,
          riseOnHover: true,
          zIndexOffset: active ? 1000 : 0
        })
          .on('click', () => pick(group.points))
          .addTo(markers)
        marker.getElement()?.setAttribute('aria-label', description)
      }
      if (!online || tileError) drawNames(m, labels, pins)
    }
    draw()
    m.on('moveend resize', draw)
    return () => {
      m.off('moveend resize', draw)
      markers.remove()
      labels.remove()
    }
  }, [places, focused, online, tileError])

  useEffect(() => {
    if (!online) return
    const tiles = new StreetTiles({
      noWrap: true,
      maxNativeZoom: 19,
      maxZoom: 20,
      updateWhenIdle: true,
      keepBuffer: 0
    })
    let failed = false
    tiles.on('loading', () => {
      failed = false
    })
    tiles.on('tileerror', () => {
      failed = true
      setTileError(true)
    })
    tiles.on('load', () => setTileError(failed))
    tiles.addTo(map.current!)
    return () => {
      tiles.remove()
      tiles.off()
    }
  }, [online])

  return (
    <div className="photo-atlas">
      <div className="flex flex-wrap items-center gap-2">
        <button
          className="chip"
          onClick={() => {
            autoFit.current = false
            map.current?.zoomIn()
          }}
        >
          放大
        </button>
        <button
          className="chip"
          onClick={() => {
            autoFit.current = false
            map.current?.zoomOut()
          }}
        >
          缩小
        </button>
        <button
          className="chip"
          onClick={() => {
            reset()
            autoFit.current = true
            fit(map.current!, places)
          }}
        >
          全部照片
        </button>
        <button
          className="chip"
          onClick={() => {
            reset()
            autoFit.current = false
            map.current?.fitWorld({ animate: false })
          }}
        >
          全球
        </button>
        <button
          className={'chip ' + (online ? 'primary' : '')}
          aria-pressed={online}
          onClick={() => {
            setTileError(false)
            setOnline(!online)
          }}
        >
          {online ? '切回离线地图' : '开启街道地图'}
        </button>
      </div>
      <p className="text-xs">
        {online
          ? '街道底图由 OpenStreetMap 提供。'
          : '离线显示附近地名。开启街道地图后，将向 OpenStreetMap 请求当前可见区域的地图，不发送照片。'}{' '}
        滚轮缩放，点击数字展开。
      </p>
      {tileError && (
        <p role="alert">部分街道地图未能加载，仍可离线查看拍摄点和坐标。请检查网络后重新开启。</p>
      )}
      <div className="atlas-layout">
        <div className="atlas-frame">
          <div ref={canvas} className="atlas-canvas" aria-label="照片拍摄地点" role="region" />
          {current && !online && (
            <div className="atlas-hint">
              <span>
                {name.split(' · ')[0] || '拍摄位置'} · {coordinate(current)}
              </span>
              <button
                onClick={() => {
                  locate(current)
                  setOnline(true)
                }}
              >
                查看街道
              </button>
            </div>
          )}
          <div className="atlas-credit">
            {online ? (
              <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">
                © OpenStreetMap contributors
              </a>
            ) : (
              'Natural Earth · GeoNames (CC BY 4.0)'
            )}
          </div>
        </div>
        <aside className="atlas-panel">
          <div className="atlas-caption">
            <strong>
              {selection ? '选中区域' : '全部拍摄点'} · {displayed.length} 张
            </strong>
            {places.length > 1 && (selection || focused) && <button onClick={reset}>清除选择</button>}
          </div>
          {current && (
            <div className="atlas-detail">
              <div className="font-medium break-all">拍摄位置 · {current.photo.name}</div>
              {name && <div>{name}</div>}
              <div className="atlas-coordinate">
                <span>{coordinate(current)}</span>
                <button
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(coordinate(current))
                      copyStatus('已复制')
                    } catch {
                      copyStatus('请手动复制')
                    }
                  }}
                >
                  {copied || '复制坐标'}
                </button>
              </div>
            </div>
          )}
          <div ref={list} className="atlas-list">
            {!displayed.length && <p className="p-3">暂无带位置的照片。</p>}
            {displayed.slice(0, count).map((p) => (
              <div
                key={p.photo.id}
                className={'atlas-row ' + (p.photo.id === current?.photo.id ? 'chosen' : '')}
              >
                <button
                  className="atlas-thumbnail"
                  title={'查看原图 ' + p.photo.name}
                  onClick={() =>
                    view(
                      p.photo,
                      displayed.map((q) => q.photo)
                    )
                  }
                >
                  <PhotoThumbnail photo={p.photo} />
                </button>
                <button
                  className="atlas-locate"
                  aria-label={'定位 ' + p.photo.name}
                  onClick={() => locate(p)}
                >
                  <span>{p.photo.name}</span>
                  <span>
                    {p.photo.dateStr} · <b>定位</b>
                  </span>
                </button>
              </div>
            ))}
            {count < displayed.length && (
              <button className="chip" onClick={() => more(count + 40)}>
                更多照片
              </button>
            )}
          </div>
        </aside>
      </div>
    </div>
  )
}
