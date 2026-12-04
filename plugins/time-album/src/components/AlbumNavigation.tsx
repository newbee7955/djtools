import type { PhotoItem } from '../types/album'

const sections = [
  ['时间轴', 'M5 3v18M10 6h10M10 12h7M10 18h9M3 6h4M3 12h4M3 18h4'],
  [
    '人物',
    'M16 21v-2a5 5 0 0 0-5-5H7a5 5 0 0 0-5 5v2M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0M17 4a4 4 0 0 1 0 7M22 21v-2a5 5 0 0 0-4-5'
  ],
  ['智能搜图', 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6M10 7v6M7 10h6'],
  ['智能整理', 'M3 4h7v7H3zM14 4h7v7h-7zM3 15h7v6H3zM14 18l2.5 2.5L22 15'],
  ['地图', 'M3 5l6-2 6 2 6-2v16l-6 2-6-2-6 2zM9 3v16M15 5v16'],
  ['旅行', 'M3 7h18v13H3zM9 7V4h6v3M7 7v13M17 7v13'],
  ['成长', 'M12 21v-8C12 6 16 3 22 3c0 7-4 10-10 10M12 17C5 17 2 13 2 8c6 0 10 3 10 9M6 21h12'],
  ['视频', 'M3 5h13v14H3zM16 10l6-4v12l-6-4']
] as const

export type AlbumSection = (typeof sections)[number][0]
export type DiscoveryPanel =
  | { section: '智能搜图'; reference?: PhotoItem }
  | { section: Exclude<AlbumSection, '时间轴' | '人物' | '智能搜图'> }

interface Props {
  active: AlbumSection
  peopleCount: number
  onSelect: (section: AlbumSection) => void
}

export function AlbumNavigation({ active, peopleCount, onSelect }: Props) {
  return (
    <nav className="album-navigation" aria-label="相册导航">
      {sections.map(([name, path]) => (
        <button
          key={name}
          type="button"
          aria-label={name}
          aria-current={active === name ? 'page' : undefined}
          onClick={() => onSelect(name)}
        >
          <svg
            aria-hidden="true"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d={path} />
          </svg>
          {name}
          {name === '人物' && <span className="hidden lg:inline text-xs opacity-70">{peopleCount}</span>}
        </button>
      ))}
    </nav>
  )
}
