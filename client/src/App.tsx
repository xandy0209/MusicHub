import { useEffect, useMemo, useRef, useState } from 'react';
import type { Platform, ResultTab, SearchResults, Song, Playlist, Artist, Album, CollectionDetail, DrawerTab, CollectionKind, QualityPref } from './types';
import {
  fetchPlatforms, search, importPlaylist, fetchPlaylistDetail, fetchArtistSongs, fetchAlbumSongs, playUrl, downloadUrl, resolveSongUrl, saveSong, fetchSearchSources, prefetchSongs,
} from './api';
import type { ApiError, SearchSource } from './api';
import Nav from './components/Nav';
import Hero from './components/Hero';
import Results from './components/Results';
import PlayerBar from './components/PlayerBar';
import Footer from './components/Footer';
import CollectionDrawer from './components/CollectionDrawer';
import DownloadsDrawer, { type DownloadItem } from './components/DownloadsDrawer';
import SideRail, { type RailPanel } from './components/SideRail';
import HistoryDrawer, { type HistoryItem } from './components/HistoryDrawer';
import SettingsDrawer from './components/SettingsDrawer';
import { usePersistentState } from './hooks/usePersistentState';

interface Toast {
  id: number;
  msg: string;
  tone: 'default' | 'error' | 'ok';
}

export default function App() {
  const [platforms, setPlatforms] = useState<Platform[]>([]);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchResults | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<ResultTab>('song');
  const [resultLimit, setResultLimit] = useState<number>(10);
  // 搜索源多选：默认全选；持久化到本机，刷新不丢。仅包含真正可关键词搜索的源。
  const [searchSources, setSearchSources] = useState<SearchSource[]>([]);
  const [selectedSources, setSelectedSources] = usePersistentState<string[]>('resonate.searchSources', []);
  // 下载方式：nas = 服务端落盘到挂载目录（部署在 NAS 时文件直接进 NAS）；local = 浏览器本机下载。
  const [downloadMode, setDownloadMode] = usePersistentState<'nas' | 'local'>('resonate.downloadMode', 'nas');
  // 音质偏好：flac = 无损优先（FLAC，慢，10s+）；mp3 = 标准音质优先（320K MP3，约 1 秒出链）。
  // 持久化到本机，切换后对新解析的曲目生效（已解析的保持原样，避免无谓重取）。
  const [qualityPref, setQualityPref] = usePersistentState<QualityPref>('resonate.qualityPref', 'flac');

  const [currentSong, setCurrentSong] = useState<Song | null>(null);
  // 播放栏缩小态：收成右下角迷你胶囊（封面 + 歌名 + 播放/展开/关闭），避免横贯整屏遮挡内容。
  // 关闭则停止播放并隐藏播放栏（详见 handleClosePlayer），下次点歌会重新出现。
  const [playerMinimized, setPlayerMinimized] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);

  const [downloadingIds, setDownloadingIds] = useState<Set<string>>(new Set());
  // 下载记录 / 播放记录都持久化到本机，刷新页面不丢。
  const [downloads, setDownloads] = usePersistentState<DownloadItem[]>('resonate.downloads', []);
  const [history, setHistory] = usePersistentState<HistoryItem[]>('resonate.history', []);
  // 右侧图标栏当前打开的面板（三选一，互斥）
  const [railPanel, setRailPanel] = useState<RailPanel | null>(null);

  // 歌单 / 歌手 / 专辑 多标签页：每个标签独立加载、独立选择态，可同时打开多个对照查找。
  const [drawerTabs, setDrawerTabs] = useState<DrawerTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const tabSeq = useRef(0);
  const drawerTabsRef = useRef<DrawerTab[]>([]);
  useEffect(() => { drawerTabsRef.current = drawerTabs; }, [drawerTabs]);
  const resultsRef = useRef<SearchResults | null>(null);
  useEffect(() => { resultsRef.current = results; }, [results]);
  // 抽屉是否展开 = 是否还有打开的标签（驱动主内容左推 / 播放条避让）
  const drawerOpen = drawerTabs.length > 0;
  // 抽屉收起态：只保留右侧窄轨道（展开按钮 + 标签封面），主内容与播放条只让出窄轨道宽度。
  const [drawerCollapsed, setDrawerCollapsed] = useState(false);
  // 抽屉关闭（无标签）时复位为展开态，下次打开默认完整显示。
  useEffect(() => { if (!drawerOpen) setDrawerCollapsed(false); }, [drawerOpen]);
  // 通过 body class 让主内容 / 顶部 LOGO / 播放条 / 右侧图标栏的避让位置同步跟随抽屉状态。
  useEffect(() => {
    document.body.classList.toggle('drawer-open', drawerOpen);
    document.body.classList.toggle('drawer-collapsed', drawerOpen && drawerCollapsed);
    return () => { document.body.classList.remove('drawer-open', 'drawer-collapsed'); };
  }, [drawerOpen, drawerCollapsed]);

  // —— 详情后台自动解析（歌单 / 歌手 / 专辑 / 导入）——
  // 详情接口有整体截止，未及解析的曲目会以「待解析」返回；标签打开后自动按低并发补全，
  // 逐首回写 UI，用户无需再逐条点击「点击解析」。
  const autoActiveRef = useRef(0); // 当前全局在飞的后台解析数（多标签合计上限）
  const autoRunningTabsRef = useRef<Set<string>>(new Set());
  const autoTokenRef = useRef<Map<string, number>>(new Map()); // 同一标签重新加载时作废旧队列
  const closedTabsRef = useRef<Set<string>>(new Set());
  const [autoResolvingTabs, setAutoResolvingTabs] = useState<Set<string>>(new Set());
  const batchResolvingRef = useRef(false); // 批量下载全速解析时，后台队列让路

  // —— 搜索结果「单曲」列表的后台自动解析 ——
  // 与详情抽屉共用全局并发上限与在飞去重；抽屉打开时让路给抽屉，避免两边同时解析压垮上游。
  const [searchAutoResolving, setSearchAutoResolving] = useState(false);
  const searchAutoTokenRef = useRef(0); // 新搜索作废旧队列，避免上一轮的解析写回新列表

  const [toasts, setToasts] = useState<Toast[]>([]);
  // 正在解析音源的曲目 id：解析最长可达 20s+，必须给持续可见的反馈，
  // 否则用户会以为「点了播放没反应」。
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  // 音源服务（Solara）是否处于故障状态：503 时置真，任意一次解析成功即复位。
  // 与「暂无音源」严格区分——上游挂了不代表这些歌没版权，不能置灰禁用、也不能永久标记。
  const [upstreamDown, setUpstreamDown] = useState(false);
  const upstreamToastAt = useRef(0);
  const audioRef = useRef<HTMLAudioElement>(null);
  // 断点续播：待定位的起始秒数（仅续播时设置，loadedmetadata 后 seek 再播）
  const pendingSeekRef = useRef<number | null>(null);
  // 当前歌曲引用（供 timeupdate/ended 事件读取，避免闭包拿到旧 state）
  const currentSongRef = useRef<Song | null>(null);
  // 进度持久化节流：最多每 4 秒写一次 localStorage，避免频繁写入
  const lastProgressSaveRef = useRef(0);
  const toastId = useRef(0);
  // 播放失败的提示去重：同一次失败会同时触发 play() reject 与 <audio> onError，
  // 用时间窗合并成一条，避免弹两条互相矛盾的提示。
  const playErrorAtRef = useRef(0);

  const platformName = useMemo(() => {
    const map = new Map(platforms.map((p) => [p.id, p.name]));
    return (id: string) => map.get(id) || id;
  }, [platforms]);

  // 初始加载平台列表（仅用于结果卡片的来源标注）
  useEffect(() => {
    fetchPlatforms()
      .then((list) => setPlatforms(list))
      .catch(() => setError('无法连接后端服务，请确认服务已启动（见 README）。'));
  }, []);

  // 初始加载可选搜索源；首次（本地无记录）默认全选。
  useEffect(() => {
    fetchSearchSources()
      .then((list) => {
        setSearchSources(list);
        setSelectedSources((prev) => (prev && prev.length ? prev : list.map((s) => s.id)));
      })
      .catch(() => { /* 拉取失败则用兜底全选 */ });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // 播放器出现时为页面底部留出空间；缩小态不占底边（除非被迷你胶囊挡住右下角）
  useEffect(() => {
    document.body.style.paddingBottom = currentSong && !playerMinimized ? '96px' : '';
    return () => { document.body.style.paddingBottom = ''; };
  }, [currentSong, playerMinimized]);

  function pushToast(msg: string, tone: Toast['tone'] = 'default', ttlMs = 4000) {
    const id = ++toastId.current;
    setToasts((t) => [...t, { id, msg, tone }]);
    // ttlMs<=0 表示常驻，需由调用方 dismissToast(id) 收起（用于「解析中…」这类长任务）
    if (ttlMs > 0) setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), ttlMs);
    return id;
  }

  function dismissToast(id: number) {
    setToasts((t) => t.filter((x) => x.id !== id));
  }

  // 播放失败提示（去重版）：play() reject 与 audio onError 可能在同一故障里先后触发，
  // 1.5s 窗口内只弹一条，保证用户看到的是一句明确原因。
  function notifyPlayFailure(msg: string) {
    const now = Date.now();
    if (now - playErrorAtRef.current < 1500) return;
    playErrorAtRef.current = now;
    pushToast(msg, 'error');
  }

  // 上游恢复（任一解析成功）后：撤掉横幅，并把之前被标成 upstream 的行复位成「点击解析」。
  // 否则上游明明好了，界面上仍留着一批「服务重试」，看起来像还没恢复。
  function clearUpstreamMarks() {
    setUpstreamDown(false);
    const strip = (list: Song[]) =>
      list.map((x) => (x.resolveError === 'upstream' ? { ...x, resolveError: undefined } : x));
    setResults((r) => (r ? { ...r, songs: strip(r.songs) } : r));
    setDrawerTabs((tabs) =>
      tabs.map((t) =>
        t.detail ? { ...t, detail: { ...t.detail, songs: strip(t.detail.songs) } } : t
      )
    );
  }

  // 上游故障提示：整屏解析都会失败，逐首弹窗毫无意义，故 20s 内只提示一次。
  function noteUpstreamFailure() {
    const now = Date.now();
    if (now - upstreamToastAt.current < 20000) return;
    upstreamToastAt.current = now;
    pushToast('音源解析服务暂时不可用（上游故障），歌本身没问题，稍后点「重试」即可', 'error', 7000);
  }

  // 前端粗判：是否为歌单分享地址（后端会做精确的平台识别与解析）。
  function looksLikeUrl(text: string): boolean {
    const t = text.trim();
    return /^https?:\/\//i.test(t) || /\b[\w-]+\.(?:com|cn|net|fm|co)\b[^\s]*/i.test(t);
  }

  // 切换某个搜索源的勾选：至少保留一个（不允许全部取消，否则等于搜全部反而语义不清）。
  function handleToggleSource(id: string) {
    setSelectedSources((prev) => {
      const has = prev.includes(id);
      if (has) {
        if (prev.length <= 1) return prev; // 保留最后一个，不允许清空
        return prev.filter((s) => s !== id);
      }
      return [...prev, id];
    });
  }

  async function handleSearch() {
    const q = query.trim();
    if (!q) return;
    // 输入是歌单分享地址 → 走「分享地址导入」流程
    if (looksLikeUrl(q)) {
      await handleImportPlaylist(q);
      return;
    }
    setLoading(true);
    setError(null);
    // 新一轮搜索：作废上一轮搜索结果的后台自动解析队列，避免旧队列把解析结果
    // 写回新列表（gen 校验会拦住旧队列的写回，但先停掉更省上游请求）。
    searchAutoTokenRef.current += 1;
    setSearchAutoResolving(false);
    try {
      const data = await search(q, 'all', resultLimit, selectedSources);
      setResults(data);
      // 预先替用户把最可能被点的几首解析好（后端后台低并发进行，不阻塞搜索渲染）。
      warmUpSongs(data.songs);
      // 搜索结果单曲同样后台自动解析（逐首回写 UI），无需再逐条点「点击解析」。
      // 延后一拍：先让本次 setResults 渲染并同步 resultsRef，队列才能读到最新状态。
      window.setTimeout(() => autoResolveSearch(data.songs), 0);
      const order: ResultTab[] = ['song', 'playlist', 'artist', 'album'];
      const first = order.find((k) =>
        k === 'song' ? data.songs.length
          : k === 'artist' ? data.artists.length
          : data.albums.length
      );
      if (first) setActiveTab(first);
    } catch (e) {
      setError(e instanceof Error ? e.message : '搜索失败');
      setResults(null);
    } finally {
      setLoading(false);
    }
  }

  // ── 歌单 / 歌手 / 专辑 多标签抽屉 ──
  function updateTab(id: string, patch: Partial<DrawerTab>) {
    setDrawerTabs((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  }

  async function loadTab(id: string, explicitLoader?: () => Promise<CollectionDetail>) {
    const tab = drawerTabsRef.current.find((t) => t.id === id);
    const loader = explicitLoader ?? tab?.loader;
    if (!loader) return;
    updateTab(id, { loading: true, error: undefined });
    try {
      const detail = await loader();
      setDrawerTabs((prev) =>
        prev.map((t) =>
          t.id === id
            ? { ...t, loading: false, detail, error: undefined, title: detail.name || t.title, cover: detail.cover || t.cover }
            : t
        )
      );
      // 打开后自动补全剩余「待解析」曲目（不再逐首点击）；登录用户无需操作。
      // 延后一拍启动：先让本次 setDrawerTabs 渲染并同步 drawerTabsRef，队列才能读到最新歌曲状态。
      window.setTimeout(() => autoResolveTab(id, detail.songs), 0);
    } catch (e) {
      const msg = e instanceof Error ? e.message : '加载失败';
      // 保留错误原因到标签：抽屉内显示错误态 + 重试按钮。
      // （此前只弹一个一闪而过的 toast，detail 始终为 null → 详情区整片空白，用户以为卡死。）
      updateTab(id, { loading: false, error: msg });
      pushToast(msg, 'error');
    }
  }

  // 打开一个集合标签：若同 key 已存在则直接切换到该标签，避免重复打开。
  function openTab(kind: CollectionKind, key: string, title: string, loader: () => Promise<CollectionDetail>) {
    const existing = drawerTabs.find((t) => t.key === key);
    if (existing) {
      setActiveTabId(existing.id);
      setDrawerCollapsed(false);
      return;
    }
    const id = `tab-${++tabSeq.current}`;
    const tab: DrawerTab = { id, kind, key, title, cover: undefined, loading: true, detail: null, loader };
    setDrawerTabs((prev) => [...prev, tab]);
    setActiveTabId(id);
    setDrawerCollapsed(false);
    void loadTab(id, loader);
  }

  function closeTab(id: string) {
    closedTabsRef.current.add(id); // 通知后台自动解析队列停止该标签
    setDrawerTabs((prev) => {
      const idx = prev.findIndex((t) => t.id === id);
      const next = prev.filter((t) => t.id !== id);
      if (activeTabId === id) {
        const fallback = next[idx] || next[idx - 1] || null;
        setActiveTabId(fallback ? fallback.id : null);
      }
      return next;
    });
  }

  function closeAllTabs() {
    for (const t of drawerTabsRef.current) closedTabsRef.current.add(t.id);
    setDrawerTabs([]);
    setActiveTabId(null);
  }

  function handleOpenPlaylist(playlist: Playlist) {
    openTab('playlist', `pl-${playlist.platform}-${playlist.id}`, playlist.name, async () => {
      const d = await fetchPlaylistDetail(playlist.platform, playlist.id, qualityPref);
      return {
        name: d.name,
        cover: d.cover,
        subtitle: `创建者 ${d.owner || '未知'} · ${d.count} 首`,
        count: d.count,
        resolvedCount: d.resolvedCount,
        flacCount: d.flacCount,
        mp3Count: d.mp3Count,
        pendingCount: d.pendingCount,
        noSrcCount: d.noSrcCount,
        totalCount: d.totalCount,
        songs: d.songs,
      };
    });
  }

  function handleOpenArtist(artist: Artist) {
    openTab('artist', `ar-${artist.platform}-${artist.id}`, artist.name, async () => {
      const d = await fetchArtistSongs(artist.platform, artist.id, artist.name, qualityPref);
      return { ...d, name: d.name || artist.name, cover: d.cover || artist.avatar };
    });
  }

  function handleOpenAlbum(album: Album) {
    openTab('album', `al-${album.platform}-${album.id}`, album.name, async () => {
      const d = await fetchAlbumSongs(album.platform, album.id, album.name, qualityPref);
      return { ...d, name: d.name || album.name, cover: d.cover || album.cover };
    });
  }

  function handleImportPlaylist(url: string) {
    openTab('import', `url-${url}`, '歌单导入中…', async () => {
      const detail = await importPlaylist(url, qualityPref);
      const got = detail.resolvedCount ?? detail.songs.length;
      pushToast(
        `已导入歌单：${detail.name}（${got} 首可播${detail.mp3Count ? `，其中 ${detail.mp3Count} 首 MP3` : ''}）`,
        'ok'
      );
      return detail;
    });
  }

  // 把解析结果写回搜索结果与所有已打开的抽屉标签（按 netease id 匹配，解析前后 id 不变）。
  function mergeSongResolution(updated: Song) {
    setResults((prev) =>
      prev ? { ...prev, songs: prev.songs.map((x) => (x.id === updated.id ? updated : x)) } : prev
    );
    setDrawerTabs((prev) =>
      prev.map((t) =>
        t.detail
          ? { ...t, detail: { ...t.detail, songs: t.detail.songs.map((x) => (x.id === updated.id ? updated : x)) } }
          : t
      )
    );
  }

  // 同一首歌可能同时被「点击播放 / 后台自动解析 / 批量下载」请求：合并为同一个在飞 Promise，
  // 避免重复打上游（也避免用户与后台同时等两份 10s+）。
  const inflightResolveRef = useRef(new Map<string, Promise<Song>>());

  // 按需解析单曲直链：把 netease id 经 Solara 跳板解析为完整 FLAC。
  // 已解析（format 有值）或已确认失败（resolveFailed）则直接返回，不再打接口。
  // prefOverride：降级曲目点「重新取无损」时强制用 flac 档重解析（即使全局偏好是 mp3）。
  async function resolveSong(
    song: Song,
    prefOverride?: QualityPref,
    opts?: { bg?: boolean }
  ): Promise<Song> {
    if (song.format || song.resolveFailed) return song;
    const key = `${song.platform}:${song.id}`;
    const existing = inflightResolveRef.current.get(key);
    if (existing) return existing;
    const p = resolveSongInner(song, prefOverride, opts).finally(() => {
      if (inflightResolveRef.current.get(key) === p) inflightResolveRef.current.delete(key);
    });
    inflightResolveRef.current.set(key, p);
    return p;
  }

  async function resolveSongInner(
    song: Song,
    prefOverride?: QualityPref,
    opts?: { bg?: boolean }
  ): Promise<Song> {
    try {
      // 传时长（毫秒→秒）给后端做短片段识别；无时长则后端按无时长处理。
      const durSec = song.duration ? Math.round(song.duration / 1000) : null;
      const info = await resolveSongUrl(
        song.id,
        song.src || 'netease',
        durSec,
        prefOverride || qualityPref,
        opts
      );
      // 无损暂时取不到（限流/超时）：后端明确标记 pending，不是「没音源」。
      // 保持待解析态（不标 resolveFailed），后台队列稍后单发重试即可拿到真 FLAC。
      if (info && info.pending) {
        const pending: Song = { ...song, pending: true, resolveFailed: false, resolveError: undefined };
        mergeSongResolution(pending);
        return pending;
      }
      if (!info || !info.url) throw new Error('无可用直链');
      const updated: Song = {
        ...song,
        platform: 'solara',
        // 保留原始音源：JOOX 曲目 src='joox'，若写死 netease，缓存过期后再次播放/下载会用
        // JOOX 加密 id 走 netease 通道而取不到链。来源角标也依赖 fromPlatform 保留 joox。
        src: song.src || 'netease',
        size: info.size,
        format: info.format,
        br: info.br,
        flac: info.format === 'FLAC',
        provider: info.provider,
        degraded: !!info.degraded,
        fromPlatform: song.fromPlatform || song.platform || 'netease',
        pending: false,
        resolveError: undefined,
      };
      mergeSongResolution(updated);
      if (upstreamDown) clearUpstreamMarks(); // 任一成功即认定上游已恢复，顺手复位标记
      return updated;
    } catch (e) {
      // 关键区分：上游服务故障（503）不代表这首歌没有音源。
      // 若也标成「暂无音源」，整屏会看起来像「全歌库都没版权」，且上游恢复后仍永久置灰。
      const status = (e as ApiError)?.status;
      const code = (e as ApiError)?.code;
      const upstream = status === 503 || code === 'UPSTREAM_UNAVAILABLE';
      if (upstream) {
        setUpstreamDown(true);
        noteUpstreamFailure();
        const failed: Song = { ...song, pending: false, resolveError: 'upstream' };
        mergeSongResolution(failed);
        return failed;
      }
      const failed: Song = { ...song, pending: false, resolveFailed: true, resolveError: 'no_source' };
      mergeSongResolution(failed);
      return failed;
    }
  }

  // 单首「重新解析」/「重新取无损」：
  //  · 无音源/上游故障曲目：清除失败标记后按当前偏好重新取链（Solara 上游时变，重试常能拿到）。
  //  · 降级曲目（本有 FLAC、因限流/超时被降级成 MP3）：清除已降级的音源字段，强制用 flac
  //    档重解析——这样后台队列/点击才能重新拿到无损，而不是守着旧的 MP3。
  async function retrySong(song: Song): Promise<void> {
    if (song.degraded && song.format) {
      await resolveSong(
        {
          ...song,
          format: null,
          size: null,
          br: null,
          flac: false,
          degraded: false,
          provider: undefined,
          resolveFailed: false,
          resolveError: undefined,
        },
        'flac'
      );
    } else {
      await resolveSong({ ...song, resolveFailed: false, resolveError: undefined });
    }
  }

  // —— 直链预热 ——
  // 把「当前这一屏最可能被点的前几首」交给后端后台解析，用户真正点播放时直接命中
  // 后端的 urlCache（新鲜期 10 分钟），从 10~17 秒降到几十毫秒。
  // 为什么不预热整屏：直链只活 20~30 分钟，预热太多到用户点开时早已过期，纯属白烧上游。
  const PREFETCH_LIMIT = 6;
  function warmUpSongs(songs: Song[]) {
    // 上游已知故障时不再投递预热：只会白等、白占队列，且后端也会自己暂停。
    if (upstreamDown) return;
    const items = songs
      .filter((s) => !s.format && !s.resolveFailed) // 已解析/已确认无源的都不必预热
      .slice(0, PREFETCH_LIMIT)
      .map((s) => ({
        id: s.id,
        src: s.src || 'netease',
        duration: s.duration ? Math.round(s.duration / 1000) : null,
      }));
    if (items.length) void prefetchSongs(items, true, qualityPref);
  }

  // 并发受限地按需解析一批曲目（用于批量下载），整体时限避免长尾拖死。
  // 默认 20s：歌单较大时（80 首、外网到 Solara 偏慢）需给足预算，否则未及解析的会残留为「待解析」、
  // 在下载时被跳过，造成「下了一部分还剩待解析」的观感。
  async function resolveManyOnDemand(
    items: Song[],
    concurrency: number,
    deadlineMs = 20000
  ): Promise<Song[]> {
    const out: Song[] = [];
    let idx = 0;
    const deadline = Date.now() + deadlineMs;
    async function runner() {
      while (idx < items.length) {
        if (Date.now() > deadline) return;
        const cur = items[idx++];
        const r = await resolveSong(cur, undefined, { bg: true });
        out.push(r);
      }
    }
    const n = Math.min(concurrency, items.length || 1);
    await Promise.all(Array.from({ length: n }, () => runner()));
    return out;
  }

  // —— 详情后台自动解析队列 ——
  // 标签详情加载完成后，把「待解析」曲目自动逐首解析完（低并发，避免触发 Solara Cloudflare 限流），
  // 每解析一首通过 mergeSongResolution 实时更新列表徽标 / 抽屉统计，用户无需逐条点击。
  const AUTO_RESOLVE_CONC = 2; // 单标签并发
  const AUTO_RESOLVE_TOTAL = 3; // 多标签合计并发上限
  function autoResolveTab(tabId: string, songs: Song[]) {
    // 每次触发生成新代次：同一标签重新加载时，上一轮还在排队的旧队列自动作废
    const generation = (autoTokenRef.current.get(tabId) || 0) + 1;
    autoTokenRef.current.set(tabId, generation);

    // 仅自动解析「有网易云 id」的待解析曲目：/api/song/url 按 id 取链，
    // QQ/咪咕歌单里没有 id 的条目（t0/t1…）按名回查在服务端完成，这里不误标为无源。
    const autoCapable = (s: Song) => {
      // 网易云为纯数字 id；JOOX 为加密串（src='joox'），两者都能按自身 id 取链。
      const hasResolvableId = /^\d+$/.test(String(s.id)) || s.src === 'joox';
      const knownSource = !s.fromPlatform || s.fromPlatform === 'netease' || s.fromPlatform === 'joox';
      return hasResolvableId && knownSource;
    };
    const pendingIds = songs
      .filter((s) => !s.format && !s.resolveFailed && s.resolveError !== 'upstream' && autoCapable(s))
      .map((s) => s.id);
    if (!pendingIds.length) {
      // 没有可自动解析的曲目：清掉该标签的运行标记（可能来自上一轮已作废的队列）
      if (autoRunningTabsRef.current.delete(tabId)) {
        setAutoResolvingTabs(new Set(autoRunningTabsRef.current));
      }
      return;
    }
    autoRunningTabsRef.current.add(tabId);
    setAutoResolvingTabs(new Set(autoRunningTabsRef.current));

    let stopped = false;
    const alive = () =>
      !stopped && autoTokenRef.current.get(tabId) === generation && !closedTabsRef.current.has(tabId);
    // 从最新标签状态取歌：用户可能已手动播放 / 重试，或别的路径已写入结果
    const snapshot = new Map(songs.map((s) => [s.id, s]));
    const latestSong = (id: string): Song | undefined => {
      const tab = drawerTabsRef.current.find((t) => t.id === tabId);
      // 刚打开时 ref 可能尚未同步（setTimeout 先于 React effect 的极端情况），退回本次快照
      return tab?.detail?.songs.find((s) => s.id === id) ?? snapshot.get(id);
    };
    const queue = pendingIds.slice();

    async function worker() {
      while (alive()) {
        const id = queue.shift();
        if (!id) return;
        const cur = latestSong(id);
        if (!cur || cur.format || cur.resolveFailed || cur.resolveError === 'upstream' || !autoCapable(cur)) continue;
        // 批量下载正在高并发解析时先让路，避免两股请求叠加压垮上游
        while (batchResolvingRef.current && alive()) {
          await new Promise((r) => setTimeout(r, 300));
        }
        // 多标签合计并发上限（等待期间仍可被关闭/重载取消）
        while (autoActiveRef.current >= AUTO_RESOLVE_TOTAL && alive()) {
          await new Promise((r) => setTimeout(r, 250));
        }
        if (!alive()) return;
        autoActiveRef.current += 1;
        try {
          const r = await resolveSong(cur, undefined, { bg: true });
          // 上游整体故障（503）：继续跑只会整表标红，停止本标签队列；恢复后可用「重新解析」。
          if (!r.format && r.resolveError === 'upstream') stopped = true;
        } finally {
          autoActiveRef.current -= 1;
        }
      }
    }

    void (async () => {
      try {
        await Promise.all(
          Array.from({ length: Math.min(AUTO_RESOLVE_CONC, queue.length) }, () => worker())
        );
      } finally {
        if (autoTokenRef.current.get(tabId) === generation) {
          autoRunningTabsRef.current.delete(tabId);
          setAutoResolvingTabs(new Set(autoRunningTabsRef.current));
        }
      }
    })();
  }

  // —— 搜索结果「单曲」后台自动解析队列 ——
  // 与详情抽屉共用全局并发上限、在飞去重（resolveSong 的 inflightRef）与上游暂停逻辑。
  // 用户一旦打开详情抽屉，搜索结果队列主动让路（抽屉里的歌更可能是接下来要操作的）。
  const SEARCH_AUTO_CONC = 2;
  function autoResolveSearch(songs: Song[]) {
    const generation = ++searchAutoTokenRef.current;
    const autoCapable = (s: Song) => {
      // 网易云为纯数字 id；JOOX 为加密串（src='joox'），两者都能按自身 id 取链。
      const hasResolvableId = /^\d+$/.test(String(s.id)) || s.src === 'joox';
      const knownSource = !s.fromPlatform || s.fromPlatform === 'netease' || s.fromPlatform === 'joox';
      return hasResolvableId && knownSource;
    };
    const pendingIds = songs
      .filter((s) => !s.format && !s.resolveFailed && s.resolveError !== 'upstream' && autoCapable(s))
      .map((s) => s.id);
    if (!pendingIds.length) {
      setSearchAutoResolving(false);
      return;
    }
    setSearchAutoResolving(true);

    let stopped = false;
    const alive = () =>
      !stopped && searchAutoTokenRef.current === generation;
    const snapshot = new Map(songs.map((s) => [s.id, s]));
    // 从最新搜索结果取歌：用户可能已手动播放/重试，或详情解析路径已写入同一首。
    const latestSong = (id: string): Song | undefined =>
      resultsRef.current?.songs.find((s) => s.id === id) ?? snapshot.get(id);
    const queue = pendingIds.slice();

    async function worker() {
      while (alive()) {
        const id = queue.shift();
        if (!id) return;
        const cur = latestSong(id);
        if (!cur || cur.format || cur.resolveFailed || cur.resolveError === 'upstream' || !autoCapable(cur)) continue;
        // 详情抽屉打开时让路：避免搜索结果与抽屉两股后台解析叠加压垮上游。
        while (drawerTabsRef.current.length > 0 && alive()) {
          await new Promise((r) => setTimeout(r, 300));
        }
        // 批量下载正在高并发解析时先让路。
        while (batchResolvingRef.current && alive()) {
          await new Promise((r) => setTimeout(r, 300));
        }
        // 全局并发上限（等待期间仍可被新一轮搜索作废）。
        while (autoActiveRef.current >= AUTO_RESOLVE_TOTAL && alive()) {
          await new Promise((r) => setTimeout(r, 250));
        }
        if (!alive()) return;
        autoActiveRef.current += 1;
        try {
          const r = await resolveSong(cur, undefined, { bg: true });
          if (!r.format && r.resolveError === 'upstream') stopped = true;
        } finally {
          autoActiveRef.current -= 1;
        }
      }
    }

    void (async () => {
      try {
        await Promise.all(
          Array.from({ length: Math.min(SEARCH_AUTO_CONC, queue.length) }, () => worker())
        );
      } finally {
        if (searchAutoTokenRef.current === generation) setSearchAutoResolving(false);
      }
    })();
  }

  async function handlePlaySong(song: Song, startAt = 0) {
    const audio = audioRef.current;
    if (!audio) return;
    let s = song;
    // 未解析且无失败记录 → 点击时才实时取完整 FLAC 直链
    if (!song.format && !song.resolveFailed) {
      // 常驻 toast：解析通常 5~25s，固定 4s 的提示会提前消失，造成「没反应」的错觉。
      const tipId = pushToast('正在解析音源，首次解析可能需要 10 秒以上…', 'default', 0);
      setResolvingId(song.id);
      try {
        s = await resolveSong(song);
      } finally {
        setResolvingId(null);
        dismissToast(tipId);
      }
      if (s.resolveFailed) {
        pushToast('该曲目无可用音源（可能无版权或上游繁忙），可稍后点「重试」', 'error');
        return;
      }
      // 上游故障：曲目本身没问题，只是此刻取不到文件。已在 resolveSong 里提示过，这里直接中止，
      // 不要把空直链塞给 <audio>（否则还会再叠一条「音频加载失败」）。
      if (s.resolveError === 'upstream') return;
    }
    if (currentSong && currentSong.id === s.id) {
      if (audio.paused) audio.play().catch(() => {});
      else audio.pause();
      return;
    }
    const startPos = startAt > 0 ? startAt : 0;
    pendingSeekRef.current = startAt > 0 ? startAt : null;
    currentSongRef.current = s;
    setCurrentSong(s);
    setCurrentTime(startPos);
    setDuration(0);
    audio.src = playUrl(s.platform, s.id, s.src, qualityPref);
    playErrorAtRef.current = 0; // 新的一首，重置失败提示去重窗口
    // 续播（startAt>0）：不在此立即 play，等 loadedmetadata 后 seek 再播；
    // 从头播放：立即 play。
    if (!pendingSeekRef.current) {
      audio.play().catch((err) => {
        const name = err && err.name;
        if (name === 'AbortError') return; // 切歌/暂停引起的正常中断
        // 只有真正的自动播放策略拦截（NotAllowedError）才提示「浏览器拦截」；
        // 其余（NotSupportedError 等）多是资源加载失败，统一归为「音源加载失败」。
        notifyPlayFailure(
          name === 'NotAllowedError'
            ? '播放被浏览器拦截，请再次点击播放。'
            : '音源加载失败，请稍后重试'
        );
      });
    }
    // 记录播放历史：同一首歌去重后置顶，最多保留 100 条；带续播起点 position。
    const hkey = `${s.platform}-${s.id}`;
    setHistory((h) => [
      { key: hkey, song: s, playedAt: Date.now(), position: startPos },
      ...h.filter((x) => x.key !== hkey),
    ].slice(0, 100));
  }

  // 把当前播放进度写回播放记录（仅更新已存在的项，不影响其它记录）
  function saveHistoryProgress(song: Song, position: number, duration: number) {
    const key = `${song.platform}-${song.id}`;
    setHistory((h) => h.map((x) => (x.key === key ? { ...x, position, duration } : x)));
  }

  // 播放进度推进：更新状态，并节流（≤每 4s）写回播放记录，支撑断点续播
  function handleTimeUpdate(e: React.SyntheticEvent<HTMLAudioElement>) {
    const t = e.currentTarget.currentTime;
    const d = e.currentTarget.duration;
    setCurrentTime(t);
    const now = Date.now();
    if (now - lastProgressSaveRef.current >= 4000 && currentSongRef.current) {
      lastProgressSaveRef.current = now;
      saveHistoryProgress(currentSongRef.current, t, d || 0);
    }
  }

  function handleTogglePlay() {
    const audio = audioRef.current;
    if (!audio || !currentSong) return;
    if (audio.paused) audio.play().catch(() => {});
    else audio.pause();
  }

  function handleSeek(seconds: number) {
    const audio = audioRef.current;
    if (!audio) return;
    audio.currentTime = seconds;
    setCurrentTime(seconds);
  }

  // 播放栏缩小 / 还原
  function handleMinimizePlayer() {
    setPlayerMinimized(true);
  }
  function handleRestorePlayer() {
    setPlayerMinimized(false);
  }

  // 关闭播放栏：暂停并清空当前曲目（播放栏随之消失），下次点歌会重新出现。
  // 关闭前把进度写回播放记录，方便以后从播放记录里续播。
  function handleClosePlayer() {
    const audio = audioRef.current;
    if (audio) audio.pause();
    if (currentSongRef.current) {
      const d = duration || audio?.duration || 0;
      saveHistoryProgress(currentSongRef.current, currentTime, d);
    }
    currentSongRef.current = null;
    setCurrentSong(null);
    setIsPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setPlayerMinimized(false);
    playErrorAtRef.current = 0;
    if (audio) {
      audio.removeAttribute('src');
      // 清空源后 load() 可能触发 error 事件；onError 会因 currentSongRef 为空而忽略。
      audio.load();
    }
  }

  // 触发单首下载：生成 /api/download 直链，用隐藏 <a> 点击交给浏览器保存（原生下载，可暂停/重试）。
  function triggerOneDownload(song: Song) {
    const a = document.createElement('a');
    a.href = downloadUrl(song.platform, song.id, song.title || 'audio', song.src, qualityPref);
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  async function handleDownloadSong(song: Song) {
    let s = song;
    // 未解析且无失败记录 → 点击时才实时取完整 FLAC 直链
    if (!song.format && !song.resolveFailed) {
      const tipId = pushToast('正在解析音源，首次解析可能需要 10 秒以上…', 'default', 0);
      setResolvingId(song.id);
      try {
        s = await resolveSong(song);
      } finally {
        setResolvingId(null);
        dismissToast(tipId);
      }
      if (s.resolveFailed) {
        pushToast('该曲目无可用音源（可能无版权或上游繁忙），可稍后点「重试」', 'error');
        return;
      }
      // 上游故障：已在 resolveSong 内提示，直接中止，别再叠一条「无可用音源」误导用户。
      if (s.resolveError === 'upstream') return;
    }
    if (!s.format) {
      pushToast('该曲目无可用音源', 'error');
      return;
    }
    if (downloadMode === 'nas') {
      await nasSaveOne(s);
      return;
    }
    triggerOneDownload(s);
    const key = `${s.platform}-${s.id}-${Date.now()}`;
    setDownloadingIds((prev) => new Set(prev).add(s.id));
    setDownloads((d) => [
      { id: key, title: s.title || '音频', status: '下载中' as const, at: Date.now(), songId: s.id },
      ...d,
    ].slice(0, 200));
    pushToast(`已开始下载：${s.title || '音频'}`);
    setTimeout(() => {
      setDownloadingIds((prev) => {
        const n = new Set(prev);
        n.delete(s.id);
        return n;
      });
      setDownloads((d) => d.map((it) => (it.songId === s.id ? { ...it, status: '已完成' as const } : it)));
    }, 2500);
  }

  // 批量下载：先对未解析曲目按需并发解析（12s 时限），再下载解析成功的；
  // 串行错峰（每 250ms 一首）触发，避免瞬时打爆上游音源、也缓解浏览器批量拦截。
  async function handleDownloadSongs(songs: Song[]) {
    let list = songs;
    // 上游已知故障时不再白跑一轮批量解析（只会被限流、把整批拖到 90s 超时）。
    if (upstreamDown) {
      pushToast('音源解析服务暂时不可用，无法批量解析；已解析过的曲目仍可直接下载', 'error', 6000);
      const ready = songs.filter((s) => !!s.format);
      if (!ready.length) return;
      list = ready;
    }
    const toResolve = list.filter((s) => !s.format && !s.resolveFailed);
    if (toResolve.length) {
      pushToast(`正在解析 ${toResolve.length} 首音源…`);
      // 下载场景给足预算（90s + 20 并发）：单首上限 6s，20 并发可覆盖整张歌单，
      // 把详情阶段因 6s 截止留下的「待解析」全部补完，不再残留被跳过。
      // 期间让后台自动解析队列暂停，避免双倍请求叠加。
      batchResolvingRef.current = true;
      let resolved: Song[];
      try {
        resolved = await resolveManyOnDemand(toResolve, 20, 90000);
      } finally {
        batchResolvingRef.current = false;
      }
      const map = new Map(resolved.map((r) => [r.id, r]));
      list = songs.map((s) => {
        if (s.format) return s;
        const r = map.get(s.id);
        return r && r.format ? r : s;
      });
    }
    const available = list.filter((s) => !!s.format);
    // 经过上面一轮按需解析后，仍没有音源（被时限截断 / 上游确实未收录）的待解析曲目数。
    const unresolved = list.filter((s) => !s.format && toResolve.some((t) => t.id === s.id)).length;
    if (available.length === 0) {
      pushToast('所选曲目暂无可下载音源', 'error');
      return;
    }
    if (unresolved > 0) {
      pushToast(`${unresolved} 首暂未解析到音源（外网偏慢或曲库未收录），将跳过，可稍后重试`, 'error');
    }
    if (downloadMode === 'nas') {
      await nasSaveMany(available);
      return;
    }
    const ids = available.map((s) => s.id);
    const now = Date.now();
    setDownloadingIds((prev) => new Set([...prev, ...ids]));
    setDownloads((d) => [
      ...available.map((s) => ({
        id: `${s.platform}-${s.id}-${now}-${Math.random().toString(36).slice(2, 7)}`,
        title: s.title || '音频',
        status: '下载中' as const,
        at: now,
        songId: s.id,
      })),
      ...d,
    ].slice(0, 200));
    pushToast(`已开始下载 ${available.length} 首（若浏览器询问，请允许批量下载）`, 'ok');
    available.forEach((s, i) => {
      setTimeout(() => triggerOneDownload(s), i * 250);
    });
    setTimeout(() => {
      setDownloadingIds((prev) => {
        const n = new Set(prev);
        ids.forEach((id) => n.delete(id));
        return n;
      });
      setDownloads((d) =>
        d.map((it) => (ids.includes(it.songId as string) ? { ...it, status: '已完成' as const } : it))
      );
    }, 2500);
  }

  // 并发池：以 limit 为并发上限依次消费 items，fn(item, idx) 可异步。
  async function runPool<T>(
    items: T[],
    limit: number,
    fn: (item: T, idx: number) => Promise<void>
  ): Promise<void> {
    let cursor = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        await fn(items[idx], idx);
      }
    });
    await Promise.all(workers);
  }

  // 单首保存到 NAS（服务端落盘到挂载目录）。
  async function nasSaveOne(s: Song) {
    const artist = s.artist || '未知';
    const key = `${s.platform}-${s.id}-${Date.now()}`;
    setDownloadingIds((prev) => new Set(prev).add(s.id));
    setDownloads((d) => [
      { id: key, title: s.title || '音频', status: '下载中' as const, at: Date.now(), songId: s.id },
      ...d,
    ].slice(0, 200));
    pushToast(`正在保存到 NAS：${s.title || '音频'}`);
    const r = await saveSong(s.platform, s.id, s.title || '音频', artist, s.src, qualityPref);
    setDownloadingIds((prev) => {
      const n = new Set(prev);
      n.delete(s.id);
      return n;
    });
    let status: DownloadItem['status'];
    let tone: Toast['tone'];
    let msg: string;
    if (r.status === 'saved') {
      status = '已保存';
      tone = 'ok';
      msg = `已保存到 NAS：${r.file}`;
    } else if (r.status === 'skipped') {
      status = '已存在';
      tone = 'ok';
      msg = `NAS 已存在，跳过：${r.file}`;
    } else {
      status = '保存失败';
      tone = 'error';
      msg = `NAS 保存失败：${r.error || '未知错误'}`;
    }
    setDownloads((d) => d.map((it) => (it.id === key ? { ...it, status } : it)));
    pushToast(msg, tone);
  }

  // 批量保存到 NAS：并发 4 路落盘，结束后汇总结果。
  async function nasSaveMany(songs: Song[]) {
    const now = Date.now();
    const ids = songs.map((s) => s.id);
    const keys = songs.map(
      (s) => `${s.platform}-${s.id}-${now}-${Math.random().toString(36).slice(2, 7)}`
    );
    setDownloadingIds((prev) => new Set([...prev, ...ids]));
    setDownloads((d) => [
      ...songs.map((s, i) => ({
        id: keys[i],
        title: s.title || '音频',
        status: '下载中' as const,
        at: now,
        songId: s.id,
      })),
      ...d,
    ].slice(0, 200));
    pushToast(`正在向 NAS 保存 ${songs.length} 首…`);
    let saved = 0;
    let skipped = 0;
    let failed = 0;
    await runPool(songs, 4, async (s, i) => {
      const r = await saveSong(s.platform, s.id, s.title || '音频', s.artist || '未知', s.src, qualityPref);
      let st: DownloadItem['status'];
      if (r.status === 'saved') {
        st = '已保存';
        saved++;
      } else if (r.status === 'skipped') {
        st = '已存在';
        skipped++;
      } else {
        st = '保存失败';
        failed++;
      }
      setDownloads((d) => d.map((it) => (it.id === keys[i] ? { ...it, status: st } : it)));
    });
    setDownloadingIds((prev) => {
      const n = new Set(prev);
      ids.forEach((id) => n.delete(id));
      return n;
    });
    const parts: string[] = [];
    if (saved) parts.push(`保存 ${saved}`);
    if (skipped) parts.push(`已存在 ${skipped}`);
    if (failed) parts.push(`失败 ${failed}`);
    pushToast(`NAS 保存完成：${parts.join(' / ')}`, failed ? 'error' : 'ok');
  }

  return (
    <>
      <Nav drawerOpen={drawerOpen} />

      <main className={drawerOpen ? 'app-main app-main--pushed' : 'app-main'}>
        {upstreamDown ? (
          <div className="upstream-alert" role="status">
            音源解析服务暂时不可用（上游故障），歌都在曲库里、只是暂时取不到文件。恢复后点任意曲目的「重试」即可。
          </div>
        ) : null}
        <Hero
          query={query}
          onQueryChange={setQuery}
          onSearch={handleSearch}
          loading={loading}
          sources={searchSources}
          selectedSources={selectedSources}
          onToggleSource={handleToggleSource}
          isShareLink={looksLikeUrl(query)}
        />

        <Results
          results={results}
          loading={loading}
          error={error}
          query={query}
          activeTab={activeTab}
          onTabChange={setActiveTab}
          playingId={currentSong?.id ?? null}
          downloadingIds={downloadingIds}
          platformName={platformName}
          onPlaySong={handlePlaySong}
          onDownloadSong={handleDownloadSong}
          onDownloadSongs={handleDownloadSongs}
          onOpenPlaylist={handleOpenPlaylist}
          onOpenArtist={handleOpenArtist}
          onOpenAlbum={handleOpenAlbum}
          resolvingId={resolvingId}
          onRetrySong={retrySong}
          autoResolving={searchAutoResolving}
        />

        <Footer />
      </main>

      <PlayerBar
        song={currentSong}
        isPlaying={isPlaying}
        currentTime={currentTime}
        duration={duration}
        isDownloading={currentSong != null && downloadingIds.has(currentSong.id)}
        drawerOpen={drawerOpen}
        minimized={playerMinimized}
        onTogglePlay={handleTogglePlay}
        onSeek={handleSeek}
        onDownload={() => currentSong && handleDownloadSong(currentSong)}
        onMinimize={handleMinimizePlayer}
        onRestore={handleRestorePlayer}
        onClose={handleClosePlayer}
      />

      <CollectionDrawer
        open={drawerOpen}
        collapsed={drawerCollapsed}
        onToggleCollapse={() => setDrawerCollapsed((c) => !c)}
        tabs={drawerTabs}
        activeTabId={activeTabId}
        playingId={currentSong?.id ?? null}
        downloadingIds={downloadingIds}
        onSelectTab={setActiveTabId}
        onCloseTab={closeTab}
        onCloseAll={closeAllTabs}
        onPlaySong={handlePlaySong}
        onDownloadSong={handleDownloadSong}
        onDownloadSongs={handleDownloadSongs}
        onRetryActive={() => { if (activeTabId) void loadTab(activeTabId); }}
        onRetrySong={retrySong}
        resolvingId={resolvingId}
        autoResolving={autoResolvingTabs.has(activeTabId ?? '')}
      />

      {/* 右侧边缘图标栏：下载记录 / 播放记录 / 设置 */}
      <SideRail
        active={railPanel}
        onToggle={(p) => setRailPanel((cur) => (cur === p ? null : p))}
        downloadCount={downloads.length}
        historyCount={history.length}
      />

      <DownloadsDrawer
        open={railPanel === 'downloads'}
        items={downloads}
        onClose={() => setRailPanel(null)}
        onClear={() => {
          setDownloads([]);
          pushToast('已清空下载记录');
        }}
      />

      <HistoryDrawer
        open={railPanel === 'history'}
        items={history}
        playingId={currentSong?.id ?? null}
        onClose={() => setRailPanel(null)}
        onPlay={handlePlaySong}
        onRemove={(key) => setHistory((h) => h.filter((x) => x.key !== key))}
        onClear={() => {
          setHistory([]);
          pushToast('已清空播放记录');
        }}
      />

      <SettingsDrawer
        open={railPanel === 'settings'}
        onClose={() => setRailPanel(null)}
        resultLimit={resultLimit}
        onResultLimitChange={setResultLimit}
        platforms={platforms}
        downloadCount={downloads.length}
        historyCount={history.length}
        downloadMode={downloadMode}
        onDownloadModeChange={setDownloadMode}
        qualityPref={qualityPref}
        onQualityPrefChange={setQualityPref}
        onHealthOk={clearUpstreamMarks}
        onClearDownloads={() => {
          setDownloads([]);
          pushToast('已清空下载记录');
        }}
        onClearHistory={() => {
          setHistory([]);
          pushToast('已清空播放记录');
        }}
      />

      <div className="toasts" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast--${t.tone}`}>{t.msg}</div>
        ))}
      </div>

      <audio
        ref={audioRef}
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          setDuration(d);
          // 续播：跳到上次进度后再播
          if (pendingSeekRef.current != null) {
            const t = Math.max(0, Math.min(pendingSeekRef.current, (d || 0) - 0.5));
            e.currentTarget.currentTime = t;
            pendingSeekRef.current = null;
            e.currentTarget.play().catch(() => {});
          }
        }}
        onTimeUpdate={handleTimeUpdate}
        onPlay={() => setIsPlaying(true)}
        onPause={() => setIsPlaying(false)}
        onEnded={() => {
          setIsPlaying(false);
          // 播完：进度归零，下次从头
          if (currentSongRef.current) {
            const d = audioRef.current?.duration || 0;
            saveHistoryProgress(currentSongRef.current, 0, d);
          }
        }}
        // 流本身失败（代理 502 / 直链过期 / 音源被上游回收）时给出明确反馈，
        // 否则播放条会一直停着，看起来像「点了没反应」。
        onError={() => {
          // 关闭播放栏时清空 src 再 load() 也会触发 error；当前没有曲目时直接忽略。
          if (!currentSongRef.current) return;
          setIsPlaying(false);
          const code = audioRef.current?.error?.code;
          // MEDIA_ERR_ABORTED(1) 多为切换歌曲时的正常中断，不打扰用户
          if (code === 1) return;
          notifyPlayFailure('音源加载失败，请稍后重试');
        }}
        hidden
      />
    </>
  );
}
