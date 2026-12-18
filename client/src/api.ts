import type {
  Platform,
  SearchResults,
  CollectionDetail,
  QualityPref,
} from './types';

const BASE = '/api';

export interface ApiError extends Error {
  status?: number;
  code?: string;
}

async function get<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) {
    let msg = `请求失败（${res.status}）`;
    let code: string | undefined;
    try {
      const body = await res.json();
      if (body?.error) msg = body.error;
      if (body?.code) code = body.code;
    } catch { /* ignore */ }
    // 保留状态码与业务 code：调用方据此区分「上游故障(503)」与「确实无音源(404)」。
    const err = new Error(msg) as ApiError;
    err.status = res.status;
    err.code = code;
    throw err;
  }
  return res.json() as Promise<T>;
}

export function fetchPlatforms(): Promise<Platform[]> {
  return get<Platform[]>(`${BASE}/platforms`);
}

export function search(q: string, type = 'all', limit?: number, sources?: string[]): Promise<SearchResults> {
  const params = new URLSearchParams({ q, type });
  // 不再传 platforms：后端自动跨平台聚合搜索，并把单曲统一解析为 FLAC。
  if (limit) params.set('limit', String(limit));
  // 搜索源多选：只召回来被勾选的源（如 netease,qq,joox），缺省=全部。
  if (sources && sources.length) params.set('sources', sources.join(','));
  return get<SearchResults>(`${BASE}/search?${params.toString()}`);
}

// 可选「搜索源」列表：前端据此渲染搜索前的多选 chips。
export interface SearchSource {
  id: string;
  name: string;
  /** 该源实际参与关键词搜索的分类（song/playlist/artist/album），用于 chips 能力标注 */
  types?: string[];
  role?: string;
}
export function fetchSearchSources(): Promise<SearchSource[]> {
  return get<SearchSource[]>(`${BASE}/search-sources`);
}

export function fetchPlaylistDetail(
  platform: string,
  id: string,
  pref?: QualityPref
): Promise<CollectionDetail> {
  const p = new URLSearchParams({ platform, id });
  if (pref) p.set('pref', pref);
  return get<CollectionDetail>(`${BASE}/playlist/detail?${p.toString()}`);
}

// 歌手详情：返回该歌手的曲目（统一解析为 FLAC 后展示）。
export function fetchArtistSongs(
  platform: string,
  id: string,
  name = '',
  pref?: QualityPref
): Promise<CollectionDetail> {
  const params = new URLSearchParams({ platform, id });
  if (name) params.set('name', name);
  if (pref) params.set('pref', pref);
  return get<CollectionDetail>(`${BASE}/artist/detail?${params.toString()}`);
}

// 专辑详情：返回该专辑的曲目（统一解析为 FLAC 后展示）。
export function fetchAlbumSongs(
  platform: string,
  id: string,
  name = '',
  pref?: QualityPref
): Promise<CollectionDetail> {
  const params = new URLSearchParams({ platform, id });
  if (name) params.set('name', name);
  if (pref) params.set('pref', pref);
  return get<CollectionDetail>(`${BASE}/album/detail?${params.toString()}`);
}

// 歌单分享地址导入：识别平台 → 解析曲目 → 统一解析 FLAC。
export function importPlaylist(url: string, pref?: QualityPref): Promise<CollectionDetail> {
  const p = new URLSearchParams({ url });
  if (pref) p.set('pref', pref);
  return get<CollectionDetail>(`${BASE}/playlist/import?${p.toString()}`);
}

// 播放：直接返回可流式播放的地址（后端代理）。
export function playUrl(platform: string, id: string, src?: string, pref?: QualityPref): string {
  const p = new URLSearchParams({ platform, id });
  if (src) p.set('src', src);
  if (pref) p.set('pref', pref);
  return `${BASE}/play?${p.toString()}`;
}

// 封面图：统一走后端 /api/cover 代理。
// 原因：网易/QQ 等图片 CDN 会被部分运营商劫持（302 到封禁页）或直接 reset，
// 浏览器 <img> 直连必然拿不到图；后端 Node 侧却能正常取回，故由后端代取。
export function coverUrl(cover?: string | null): string {
  const u = (cover || '').trim();
  if (!u) return '';
  // 已是本地/后端地址或 data uri 的，原样返回
  if (u.startsWith('/') || u.startsWith('data:') || u.startsWith('blob:')) return u;
  return `${BASE}/cover?url=${encodeURIComponent(u)}`;
}


// 按需解析单曲直链信息：把 id 经 Solara 跳板解析为完整 FLAC 直链。
// 用于「搜索只聚合、点击时再取链」的按需解析模式。
// src 为原始音源（netease / joox / bilibili），必须透传，否则 Joox/哔哩哔哩 等源的
// 曲目会被错误按 netease 取链而导致无音源。
export interface SongUrlInfo {
  url: string;
  size: number | null;
  br: number | null;
  format: string | null;
  provider?: string;
  degraded?: boolean;
  /** 无损暂时取不到（限流/超时），不是没源：前端保持"待解析"，稍后重试即可拿到真 FLAC */
  pending?: boolean;
}
export function resolveSongUrl(
  id: string,
  src = 'netease',
  duration: number | null = null,
  pref?: QualityPref,
  opts?: { bg?: boolean }
): Promise<SongUrlInfo> {
  const p = new URLSearchParams({ platform: 'solara', id: String(id) });
  p.set('src', src);
  // dur：曲目真实时长（秒），用于后端短片段识别；不传则由后端按无时长处理。
  if (duration) p.set('dur', String(Math.round(duration)));
  // pref：flac=无损优先 / mp3=标准音质优先（320K，约 1 秒出链）
  if (pref) p.set('pref', pref);
  // bg=1：后台自动解析/批量下载，走后端低优先级队列（用户点击可插队）
  if (opts?.bg) p.set('bg', '1');
  return get<SongUrlInfo>(`${BASE}/song/url?${p.toString()}`);
}

// 直链预热：把「当前这一屏最可能被点的几首」交给后端后台解析。
// 后端按低并发依次取链并写入其 urlCache（新鲜期 10 分钟），用户随后点击即命中缓存，
// 从 10~17 秒降到几十毫秒。失败、超时都不影响主流程，故这里静默吞掉错误。
export interface PrefetchItem {
  id: string;
  src?: string;
  duration?: number | null;
}
export async function prefetchSongs(items: PrefetchItem[], reset = false, pref?: QualityPref): Promise<void> {
  if (!items.length) return;
  try {
    await fetch(`${BASE}/prefetch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // pref 必须与用户随后点击用的音质档一致，否则缓存键对不上（预热白做）。
      body: JSON.stringify({ items, reset, pref }),
    });
  } catch {
    /* 预热属于优化，失败无需打扰用户 */
  }
}

// 下载：返回带附件头的代理地址，交给浏览器保存。
export function downloadUrl(platform: string, id: string, title: string, src?: string, pref?: QualityPref): string {
  const p = new URLSearchParams({ platform, id, title });
  if (src) p.set('src', src);
  if (pref) p.set('pref', pref);
  return `${BASE}/download?${p.toString()}`;
}

// 保存到 NAS：返回服务端落盘代理地址（仅当后端挂载了目录时有效）。
export function saveUrl(platform: string, id: string, title: string, artist: string, src?: string, pref?: QualityPref): string {
  const p = new URLSearchParams({ platform, id, title, artist });
  if (src) p.set('src', src);
  if (pref) p.set('pref', pref);
  return `${BASE}/save?${p.toString()}`;
}

export interface SaveResult {
  status: 'saved' | 'skipped' | 'error';
  file?: string;
  error?: string;
}

// 调用 /api/save 把音频流直接写入服务器挂载目录，返回保存结果。
export async function saveSong(
  platform: string,
  id: string,
  title: string,
  artist: string,
  src?: string,
  pref?: QualityPref
): Promise<SaveResult> {
  try {
    const res = await fetch(saveUrl(platform, id, title, artist, src, pref));
    if (!res.ok) {
      let msg = `保存失败（${res.status}）`;
      try {
        const j = (await res.json()) as { error?: string };
        if (j.error) msg = j.error;
      } catch {
        /* ignore */
      }
      return { status: 'error', error: msg };
    }
    return (await res.json()) as SaveResult;
  } catch (e) {
    return { status: 'error', error: e instanceof Error ? e.message : '网络错误' };
  }
}

export interface DeepHealthDns {
  host: string;
  label: string;
  ok: boolean;
  address?: string;
  error?: string;
  ms: number;
}
export interface DeepHealthProbe {
  ok: boolean;
  ms: number;
  status?: number;
  sample?: number;
  total?: number | null;
  // 歌单详情探活专有：tracks=返回曲目数、trackIds=歌单曲目总数、timeoutMs=该接口的超时上限
  tracks?: number;
  trackIds?: number;
  timeoutMs?: number;
  // Solara 探活：link=true 表示已真实取到直链；stage=search/url 表示失败发生在哪个阶段
  link?: boolean;
  cached?: boolean;
  stage?: 'search' | 'url';
  error?: string | null;
}
export interface DeepHealth {
  ok: boolean;
  deep: {
    allOk: boolean;
    verdict: string[];
    dns: DeepHealthDns[];
    internet: DeepHealthProbe;
    adapters: {
      netease: DeepHealthProbe;
      neteaseDetail?: DeepHealthProbe;
      solara: DeepHealthProbe;
      joox?: DeepHealthProbe;
      qq?: DeepHealthProbe;
      migu?: DeepHealthProbe;
    };
  };
}

// 连接自检：调用后端真实探活（DNS 解析 / 公网连通 / 上游搜索），
// 用于定位「搜不到歌」究竟是容器网络、DNS 还是上游风控导致。
export function deepHealth(): Promise<DeepHealth> {
  return get<DeepHealth>(`${BASE}/health?deep=1`);
}

// —— 音源配置（可配置、热生效）——
export interface SourceProviderStatus {
  id: string;
  name: string;
  url: string;
  method?: string;
  enabled: boolean;
  down: boolean;
  failCount?: number;
}
export interface SourcesConfigState {
  path: string;
  exists?: boolean;
  error?: string | null;
  usingDefaults?: boolean;
  writable?: boolean;
  config: Record<string, unknown>;
  status?: {
    solara?: { enabled: boolean; base: string; likelyDown: boolean };
    mp3?: { enabled: boolean; timeoutMs?: number; providers: SourceProviderStatus[] };
  };
}
export function fetchSourcesConfig(): Promise<SourcesConfigState> {
  return get<SourcesConfigState>(`${BASE}/sources/config`);
}
// 保存音源配置：后端校验通过后写入配置文件并立即生效；不合法会返回 400 + 中文原因。
export async function saveSourcesConfig(config: unknown): Promise<SourcesConfigState> {
  const res = await fetch(`${BASE}/sources/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ config }),
  });
  let body: (SourcesConfigState & { error?: string }) | null = null;
  try {
    body = await res.json();
  } catch { /* ignore */ }
  if (!res.ok) throw new Error(body?.error || `保存失败（${res.status}）`);
  return body as SourcesConfigState;
}

// 工具：毫秒 → m:ss
export function formatDuration(ms: number): string {
  if (!ms || ms < 0) return '—';
  const total = Math.round(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

// 工具：字节 → MB/GB
export function formatSize(bytes: number | null): string {
  if (bytes == null) return '—';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
