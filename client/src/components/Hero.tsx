import { SearchIcon } from './Icons';
import type { SearchSource } from '../api';

interface HeroProps {
  query: string;
  onQueryChange: (v: string) => void;
  onSearch: () => void;
  loading: boolean;
  sources: SearchSource[];
  selectedSources: string[];
  onToggleSource: (id: string) => void;
  /** 输入内容被识别为歌单分享链接：将走「链接导入」，搜索源不生效 */
  isShareLink: boolean;
}

// 搜索分类的展示名（顺序与标签页一致）
const TYPE_LABELS: [string, string][] = [
  ['song', '单曲'],
  ['playlist', '歌单'],
  ['artist', '歌手'],
  ['album', '专辑'],
];
const ALL_TYPES = TYPE_LABELS.map(([k]) => k);

// 把某搜索源的能力标记（types）转成 chips 上的短标签与悬停完整说明：
// 网易云 → 「全类」；QQ / 咪咕 → 「仅歌单」，让用户一眼明白它们为什么不贡献单曲。
function describeCapabilities(s: SearchSource): { short: string; full: string } {
  const types = s.types && s.types.length ? s.types : ALL_TYPES;
  const names = TYPE_LABELS.filter(([k]) => types.includes(k)).map(([, label]) => label);
  if (!names.length) return { short: '', full: '' };
  const full = names.join(' / ');
  if (ALL_TYPES.every((k) => types.includes(k))) return { short: '全类', full };
  return { short: names.length === 1 ? `仅${names[0]}` : names.join('·'), full };
}

export default function Hero({
  query,
  onQueryChange,
  onSearch,
  loading,
  sources,
  selectedSources,
  onToggleSource,
  isShareLink,
}: HeroProps) {
  const hasText = query.trim().length > 0;
  return (
    <header className="hero shell">
      <h1 className="hero__display">搜遍多平台，畅听与保存。</h1>
      <p className="hero__sub">
        输入歌曲、歌单、歌手或专辑名称，跨搜索源聚合检索；单曲无损优先解析，支持歌单链接导入与批量下载到 NAS 或本机。
      </p>

      <div className="search">
        <form
          className="search__bar"
          onSubmit={(e) => {
            e.preventDefault();
            onSearch();
          }}
        >
          <input
            className="search__input"
            type="search"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder="搜索歌曲 / 歌单 / 歌手 / 专辑，或粘贴歌单分享链接"
            aria-label="搜索关键词"
            enterKeyHint="search"
          />
          <button
            type="submit"
            className={`search__submit${loading ? ' search__submit--loading' : ''}`}
            disabled={loading || !query.trim()}
          >
            {loading ? <span className="spinner" aria-hidden="true" /> : <SearchIcon />}
            {loading ? (isShareLink ? '导入中…' : '搜索中…') : isShareLink ? '导入' : '搜索'}
          </button>
        </form>

        {isShareLink ? (
          <p className="search-mode search-mode--link" role="status">
            已识别为歌单分享链接 → 将直接导入并解析
            <span className="search-mode__sub">不走关键词搜索，不受搜索源影响</span>
          </p>
        ) : hasText ? (
          <p className="search-mode">
            关键词搜索
            <span className="search-mode__sub">
              在已勾选搜索源中检索{selectedSources.length ? `（${selectedSources.length} 个）` : ''}
            </span>
          </p>
        ) : null}

        {sources.length > 0 && (
          <div
            className={isShareLink ? 'source-toggles source-toggles--disabled' : 'source-toggles'}
            role="group"
            aria-label="选择搜索的音乐源（仅关键词搜索）"
            aria-disabled={isShareLink}
          >
            <span className="source-toggles__label">搜索源</span>
            {sources.map((s) => {
              const active = selectedSources.includes(s.id);
              const cap = describeCapabilities(s);
              return (
                <button
                  key={s.id}
                  type="button"
                  className={active ? 'source-chip source-chip--on' : 'source-chip'}
                  aria-pressed={active}
                  onClick={() => onToggleSource(s.id)}
                  disabled={isShareLink}
                  title={
                    isShareLink
                      ? '当前输入是歌单分享链接，直接导入，不受搜索源影响'
                      : cap.full
                        ? `${s.name} 可搜：${cap.full}${cap.short === '全类' ? '' : '（不提供其它分类）'}`
                        : undefined
                  }
                >
                  {s.name}
                  {cap.short && <span className="source-chip__cap"> · {cap.short}</span>}
                </button>
              );
            })}
            <span
              className="source-toggles__hint"
              title={
                isShareLink
                  ? '歌单链接会按域名识别平台后直接导入，与这里勾选的搜索源无关。'
                  : '这里只列可关键词搜索的平台，chip 上标注了各家可搜的分类：网易云覆盖单曲/歌单/歌手/专辑，QQ 音乐、咪咕音乐目前仅提供歌单搜索（单曲/歌手/专辑只来自网易云）。Solara（单曲直链解析）与汽水音乐（歌单链接导入）不作为搜索源，详见设置。'
              }
            >
              {isShareLink ? '链接导入不使用搜索源' : '仅关键词搜索源（标注为可搜分类）'}
            </span>
          </div>
        )}
      </div>
    </header>
  );
}
