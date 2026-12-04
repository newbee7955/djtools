import { useEffect, useMemo, useState } from 'react'
import { photoKey } from '../lib/discovery'
import { containsText, duplicateGroups, jointPhotos, measure, sceneFor } from '../lib/organize'
import { recognize } from '../lib/ocr'
import { embed, persist, readFeatures } from '../lib/visual'
import { useFeatureIndex } from '../lib/use-feature-index'
import { Grid, type Library } from './Discover'

const scenes = new Map([
  ['山川森林', 'a photograph of mountains, trees and green countryside'],
  ['海边湖泊', 'beach, ocean, lake and water'],
  ['美食', 'food, cake and meals'],
  ['宠物', 'a pet cat or dog'],
  ['人像合影', 'a portrait or a group of people'],
  ['建筑街景', 'architecture and streets of a city'],
  ['夜景', 'a city at night with lights'],
  ['花卉', 'a photograph of flowers'],
  ['文档截图', 'a screenshot or printed text on paper'],
  ['室内', 'indoor room and furniture']
])
const labelScope = 'scene-prompts-v1'

export function Organize({
  library,
  tab,
  index
}: {
  library: Library
  tab: string
  index: ReturnType<typeof useFeatureIndex<Float32Array>>
}) {
  const { photos, people, view, scope } = library
  const dedup = useFeatureIndex('prints-v1:' + scope, photos, measure)
  const ocr = useFeatureIndex('ocr-v1:' + scope, photos, recognize)
  const [text, setText] = useState('')
  const [selected, select] = useState<string[]>([])
  const [labels, setLabels] = useState<Map<string, Float32Array>>(new Map())
  const [scene, choose] = useState('')
  const [failure, fail] = useState('')
  const [page, showMore] = useState(20)
  useEffect(() => {
    if (tab !== '场景' || labels.size === scenes.size) return
    let canceled = false
    async function classify() {
      const data = await readFeatures<Float32Array>(labelScope)
      if (canceled) return
      setLabels(new Map(data))
      for (const [name, prompt] of scenes) {
        if (canceled) return
        if (data.has(name)) continue
        const vector = await embed(prompt)
        await persist(labelScope, name, vector)
        if (canceled) return
        data.set(name, vector)
        setLabels(new Map(data))
      }
    }
    fail('')
    void classify().catch((e) => {
      if (!canceled) fail(String(e))
    })
    return () => {
      canceled = true
    }
  }, [tab])
  // Recompute duplicate candidates in batches to keep large albums responsive.
  const groups = useMemo(
    () =>
      tab === '重复与优选' && dedup.items
        ? duplicateGroups(photos, (p) => dedup.items!.get(photoKey(p)))
        : [],
    [
      tab,
      photos,
      dedup.items,
      Math.floor(dedup.revision / 20),
      dedup.count === photos.filter((p) => p.thumbnailUrl || p.dataUrl).length,
      dedup.running
    ]
  )
  // A newly indexed photo should not reclassify every existing vector.
  const classifications = useMemo(() => new WeakMap<Float32Array, string>(), [labels])
  const buckets = useMemo(() => {
    const map = new Map<string, typeof photos>()
    if (tab === '场景' && labels.size === scenes.size)
      for (const p of photos) {
        const v = index.items?.get(photoKey(p))
        if (!v) continue
        const category = classifications.get(v) ?? sceneFor(v, labels)
        classifications.set(v, category)
        if (!map.has(category)) map.set(category, [])
        map.get(category)!.push(p)
      }
    return map
  }, [tab, photos, labels, classifications, index.items, index.revision])
  if (tab === '场景')
    return (
      <>
        <p>
          自动按最接近的场景归类，结果仅供参考。
          {labels.size < scenes.size && '正在准备分类 ' + labels.size + ' / ' + scenes.size}
        </p>
        {failure && <p role="alert">{failure}</p>}
        <div className="flex flex-wrap gap-2">
          {Array.from(buckets, ([name, list]) => (
            <button
              key={name}
              className={'chip ' + (scene === name ? 'primary' : '')}
              onClick={() => choose(name)}
            >
              {name} · {list.length}
            </button>
          ))}
        </div>
        <Grid photos={buckets.get(scene) ?? []} view={view} />
      </>
    )
  if (tab === '多人合照')
    return (
      <>
        <p>选择两位或更多人物，查找他们同时出现的照片。{!people.length && '请先到人物页识别或标记人物。'}</p>
        <div className="flex flex-wrap gap-2">
          {people.map((person) => (
            <button
              className={'chip ' + (selected.includes(person.id) ? 'primary' : '')}
              key={person.id}
              onClick={() =>
                select((ids) =>
                  ids.includes(person.id) ? ids.filter((id) => id !== person.id) : [...ids, person.id]
                )
              }
            >
              {person.name} · {person.photoIds.length}
            </button>
          ))}
        </div>
        {selected.length >= 2 && <Matches photos={jointPhotos(photos, people, selected)} view={view} />}
      </>
    )
  if (tab === '照片文字')
    return (
      <>
        <p>识别简体中文和英文，可搜索票据、路牌和截图。启用后会逐张读取原图，文字仅保存在本机。</p>
        <Progress task={ocr} total={photos.length} name="识字" />
        <input
          type="search"
          className="w-full"
          placeholder="输入照片中的文字"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        {text.trim() && (
          <Matches
            photos={photos.filter((p) => containsText(ocr.items?.get(photoKey(p)) || '', text))}
            view={view}
          />
        )}
      </>
    )
  if (tab === '重复与优选')
    return (
      <>
        <p>
          按缩略图的构图、明暗和颜色查找疑似重复。每组首张为推荐照片，综合清晰度、曝光与可用的分辨率信息。不会自动删除。
        </p>
        <Progress task={dedup} total={photos.length} name="查重" />
        <p>发现 {groups.length} 组疑似重复</p>
        {groups.slice(0, page).map((group, i) => (
          <section className="border rounded-xl p-4 space-y-3" key={group[0].id}>
            <strong>
              第 {i + 1} 组 · {group.length} 张
            </strong>
            <p className="text-orange-600 break-all">★ 推荐保留第一张 · {group[0].name}</p>
            <Grid photos={group} view={view} />
          </section>
        ))}
        {groups.length > page && (
          <button className="chip" onClick={() => showMore(page + 20)}>
            查看更多组
          </button>
        )}
      </>
    )
  return null
}

function Matches({ photos, view }: Pick<Library, 'photos' | 'view'>) {
  return (
    <>
      <p>找到 {photos.length} 张</p>
      <Grid photos={photos} view={view} />
    </>
  )
}
function Progress({
  task,
  total,
  name
}: {
  task: { count: number; running: boolean; error: string; run: (on: boolean) => void }
  total: number
  name: string
}) {
  return (
    <div className="flex gap-3 items-center flex-wrap">
      <button className="chip primary" onClick={() => task.run(!task.running)}>
        {task.running ? '暂停' : task.count ? '继续' : '开始'}
        {name}
      </button>
      已处理 {task.count} / {total} 张
      {task.error && <span role="alert">任务已暂停，继续可重试。{task.error}</span>}
    </div>
  )
}
