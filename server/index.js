import express from 'express';
import cors from 'cors';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { existsSync, createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { promises as dnsPromises } from 'node:dns';
import { adapters, adapterMap, listPlatforms, listSearchSources } from './adapters/index.js';
import { solaraAdapter, resolveFlac, searchJoox, probe as probeSolara, probeJoox, markSolaraUnreachable, isSolaraLikelyDown, isSolaraHardDown, solaraBase, solaraEnabled } from './adapters/solara.js';
import { neteaseAdapter, probe as probeNetease, probeDetail as probeNeteaseDetail } from './adapters/netease.js';
import { playlistImport, isPlaylistUrl, searchPlaylists, searchPlaylistsDetailed, synthesizePlaylistUrl, getArtistSongs, getAlbumSongs, probeQQ, probeMigu } from './adapters/playlist-import.js';
import { enqueuePrefetch, dropPrefetch, prefetchStats } from './prefetch.js';
import { resolveSongUrl, resolveRawUrl, normalizePref, invalidateResolvedUrl } from './resolve-url.js';
import { mp3Status, resetMp3State } from './adapters/mp3.js';
import { sourcesConfigState, saveSourcesConfig, sourceConfigWritable } from './sources-config.js';

// 全局兜底：各平台适配器都会对外网做 fetch，第三方库/上游偶发异常
// （如未捕获的 unhandledRejection）不应拖垮整个后端。仅记录、不让进程退出。
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason && (reason.stack || reason.message || reason));
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err && (err.stack || err.message || err));
});

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 8787;

// 健康检查：默认只返回静态平台状态（轻量、不发外部请求，供容器 HEALTHCHECK 使用）。
// 加 ?deep=1 时执行「真实探活」：DNS 解析 + 公网连通 + netease/solara 实际搜索请求，
// 用于在 NAS 上定位「搜不到歌」究竟卡在 DNS / 容器网络 / 上游风控哪一层。
// 注意：平台的 connected 字段只代表「依赖是否就绪」，并不代表网络可达；只有 deep 探活才发真实请求。
const DNS_TARGETS = [
  ['music.163.com', '网易云 API'],
  ['music-api.gdstudio.xyz', '曲库跳板（Solara / 汽水）'],
  ['qishui.douyin.com', '汽水分享页'],
  ['c.y.qq.com', 'QQ 音乐'],
  ['pd.musicapp.migu.cn', '咪咕音乐'],
];

async function probeDns(host, timeoutMs = 5000) {
  const t0 = Date.now();
  try {
    const r = await Promise.race([
      dnsPromises.lookup(host),
      new Promise((_, rej) =>
        setTimeout(() => rej(Object.assign(new Error('DNS 查询超时'), { code: 'ETIMEOUT' })), timeoutMs),
      ),
    ]);
    return { ok: true, address: r.address, ms: Date.now() - t0 };
  } catch (e) {
    return { ok: false, error: e.code || e.message, ms: Date.now() - t0 };
  }
}

async function probeHttp(url, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const t0 = Date.now();
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0' } });
    return { ok: true, status: r.status, ms: Date.now() - t0 };
  } catch (e) {
    const code =
      (e && e.cause && e.cause.code) || (e && e.code) || (e.name === 'AbortError' ? `ETIMEOUT(>${timeoutMs}ms)` : '');
    return { ok: false, error: `${code ? code + ': ' : ''}${(e && e.message) || String(e)}`, ms: Date.now() - t0 };
  } finally {
    clearTimeout(timer);
  }
}

// 深度自检进行中时复用同一个 Promise：连点「开始自检」或同时多端触发时，
// 不会重复打上游（跳板对同一 IP 每秒约 5 次就要限流，重复探测会把自检自己打成 429）。
let deepHealthInflight = null;
// 成功结果短暂复用：刚测完 8 秒内再点「开始自检」直接回放上次结果，
// 避免把跳板那点限流额度（实测约 4 次/6 秒窗口）耗在重复探测上——
// 一次完整自检要打 3 个请求（Solara 搜索 + 取直链 + JOOX 搜索），连点两次必被 429。
// 只缓存成功结果：失败时用户点重测会立即真实重跑。
const DEEP_HEALTH_CACHE_MS = 8000;
let deepHealthCache = null; // { at, deep }
async function runDeepHealth() {
  // Solara 与 JOOX 共用同一个跳板域名（music-api.gdstudio.xyz），串行探测：
  // 同时发起两条到同一 Cloudflare 站点的 TLS 连接不仅没必要，还更容易撞上握手抖动 /
  // 上游 429 限流；串行多花约 1~3 秒，换来更稳的结论。
  const jumpProbes = (async () => {
    const s = await probeSolara();
    const j = await probeJoox(); // JOOX 独立曲库：真实单曲搜索（真 FLAC 取链仍走 Solara 的 source=joox）
    return { solara: s, joox: j };
  })();

  const [dns, internet, netease, neteaseDetail, jump, qq, migu] = await Promise.all([
    Promise.all(DNS_TARGETS.map(async ([host, label]) => ({ host, label, ...(await probeDns(host)) }))),
    probeHttp('https://www.baidu.com'),
    probeNetease(),
    probeNeteaseDetail(), // 歌单详情专用探活：整张歌单元数据（返回体大，可能比搜索慢一个数量级）
    jumpProbes,
    probeQQ(), // QQ 音乐：真实歌单搜索（本系统仅作歌单来源）
    probeMigu(), // 咪咕音乐：真实歌单搜索（本系统仅作歌单来源）
  ]);
  const { solara, joox } = jump;

  // 上游限流（429 / 1015）说明「服务可达、只是请求太密」，不是故障；文案上要区分，
  // 避免用户看到「不可用」误以为整站挂了（实际上等几秒再点就好）。
  const isRateLimited = (p) => /429|1015|限流/.test((p && p.error) || '');

  const verdict = [];
  for (const d of dns) if (!d.ok) verdict.push(`DNS 解析失败：${d.host} → ${d.error}`);
  if (!internet.ok) verdict.push(`容器无法访问公网 → www.baidu.com: ${internet.error}`);
  if (!netease.ok) verdict.push(`网易云搜索不可用 → ${netease.error}`);
  // 搜索可用但详情超时 → 典型「小请求快、大请求慢」的受限网络特征，直接点明，避免与搜索问题混淆。
  if (netease.ok && !neteaseDetail.ok) {
    verdict.push(
      `网易云搜索正常，但歌单详情慢/超时（${neteaseDetail.ms}ms，上限 ${neteaseDetail.timeoutMs}ms）→ ${neteaseDetail.error}。` +
        `多为容器到 music.163.com 带宽/链路受限，可调大 NC_DETAIL_TIMEOUT_MS 重试。`
    );
  }
  if (!solara.ok) {
    verdict.push(
      isRateLimited(solara)
        ? `Solara 曲库跳板被上游暂时限流（非故障，稍后重试即可）→ ${solara.error}`
        : `Solara 曲库跳板不可用（搜索 + 取直链探活）→ ${solara.error}`
    );
    // 仅真正不可达才熔断；单纯限流不应让后续播放全部降级，等让路窗口过去即可恢复。
    if (!isRateLimited(solara)) markSolaraUnreachable();
  }
  if (!joox.ok) {
    verdict.push(
      isRateLimited(joox)
        ? `JOOX 曲库搜索被上游暂时限流（非故障，稍后重试即可）→ ${joox.error}`
        : `JOOX 曲库搜索不可用 → ${joox.error}`
    );
  }
  if (!qq.ok) verdict.push(`QQ 音乐歌单搜索不可用 → ${qq.error}`);
  if (!migu.ok) verdict.push(`咪咕音乐歌单搜索不可用 → ${migu.error}`);

  const deep = {
    allOk: verdict.length === 0,
    verdict: verdict.length ? verdict : ['全部正常：域名可解析、公网可达、上游搜索能返回结果。'],
    dns,
    internet,
    adapters: { netease, neteaseDetail, solara, joox, qq, migu },
  };
  if (deep.allOk) deepHealthCache = { at: Date.now(), deep };
  return deep;
}

app.get('/api/health', async (req, res) => {
  const base = { ok: true, platforms: listPlatforms() };
  if (!req.query.deep) return res.json(base);
  if (deepHealthCache && Date.now() - deepHealthCache.at < DEEP_HEALTH_CACHE_MS) {
    return res.json({ ...base, deep: deepHealthCache.deep });
  }
  if (!deepHealthInflight) {
    deepHealthInflight = runDeepHealth().finally(() => {
      deepHealthInflight = null;
    });
  }
  try {
    const deep = await deepHealthInflight;
    res.json({ ...base, deep });
  } catch (e) {
    res.status(500).json({
      ...base,
      deep: {
        allOk: false,
        verdict: [`自检执行异常：${(e && e.message) || e}`],
        dns: [],
        internet: { ok: false, error: String((e && e.message) || e) },
        adapters: {},
      },
    });
  }
});

// 平台列表（含接入状态）
app.get('/api/platforms', (_req, res) => {
  res.json(listPlatforms());
});

// —— 音源配置（可配置、热生效）——
// 免费音源（Solara / 320K 备用源）会换域名、会改字段，全部抽到 config/sources.json，
// 设置面板可直接改并保存；改完立即生效（不用重启、不用重新构建镜像）。
app.get('/api/sources/config', (_req, res) => {
  const st = sourcesConfigState();
  res.json({
    ...st,
    writable: sourceConfigWritable(),
    status: {
      solara: { enabled: solaraEnabled(), base: solaraBase(), likelyDown: isSolaraLikelyDown() || isSolaraHardDown() },
      mp3: mp3Status(),
    },
  });
});

app.put('/api/sources/config', (req, res) => {
  // 兼容两种 body：直接是配置对象，或 { config: {...} }
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const input = body.config !== undefined ? body.config : body;
  try {
    saveSourcesConfig(input);
    // 换源/改地址后重置熔断与直链缓存，避免旧状态继续影响新配置。
    resetMp3State();
    const st = sourcesConfigState();
    res.json({
      ok: true,
      ...st,
      writable: sourceConfigWritable(),
      status: {
        solara: { enabled: solaraEnabled(), base: solaraBase(), likelyDown: isSolaraLikelyDown() || isSolaraHardDown() },
        mp3: mp3Status(),
      },
    });
  } catch (e) {
    res.status(400).json({ error: e.message || '配置不合法' });
  }
});

// 可选「搜索源」列表：前端在搜索前据此渲染多选（可复选）。
// 仅包含真正支持关键词搜索、且能返回可播放 / 可导入结果的源：
//   - 网易云：单曲 / 歌单 / 歌手 / 专辑 全覆盖（直连 cloudsearch，快且稳）；
//   - JOOX：单曲（独立曲库，真 FLAC，经 Solara 跳板的 source=joox 取链）；
//   - QQ / 咪咕：歌单关键词搜索（仅作「歌单来源」），单曲直链统一走 Solara。
// 汽水无关键词搜索能力、酷狗公开接口不稳、哔哩哔哩召回无法解析为可播放直链，故不列入。
// 这是「搜索源多选」功能的唯一权威来源，前后端共用同一份 id，避免漂移。
// 搜索源由适配器的能力标记派生（见 adapters/index.js 的 PLATFORM_ROLES.searchable）：
// 只含真正可关键词搜索的源；Solara（直链解析）与汽水（歌单链接导入）不在其中。
const SEARCH_SOURCES = listSearchSources();
const SEARCH_SOURCE_IDS = SEARCH_SOURCES.map((s) => s.id);

// 聚合搜索短缓存（对齐 Solara 2.0 的智能缓存）：
// - 2 分钟内同关键词/同源/同数量直接命中；
// - 上游整体失败时，可回退 15 分钟内的旧结果并在响应里标 stale；
// - 只缓存「有内容且未降级」的结果，避免把空结果/错误锁死。
const SEARCH_RESULT_TTL = 2 * 60 * 1000;
const SEARCH_RESULT_STALE = 15 * 60 * 1000;
const searchResultCache = new Map(); // key → { data, at }

app.get('/api/search-sources', (_req, res) => {
  res.json(SEARCH_SOURCES);
});

// 自动全网聚合搜索（关键词）—— 不再需要前端选择平台。
// 流程：后端自动跨平台发现：单曲交给 Solara 解析为 FLAC；歌手 / 专辑委托网易云；
// 歌单走「关键词歌单搜索」跨平台聚合（网易云可用，QQ/酷狗/咪咕 受网络限制时降级）。
// 另：输入若是歌单分享地址，自动转去「分享地址导入」。
function dedupeById(list) {
  const seen = new Set();
  const out = [];
  for (const x of list) {
    const key = `${x.platform}:${x.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(x);
  }
  return out;
}

app.get('/api/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.status(400).json({ error: '缺少搜索关键词 q' });

  // 若输入是歌单分享地址，自动转去「分享地址导入」
  if (isPlaylistUrl(q)) {
    return importPlaylistRoute(req, res);
  }

  // 防御性总超时：各上游均已设独立硬超时（netease 10s / Solara 6s / 歌单源 5~6s）
  // 且全部并行，正常搜索约 10s 内返回；此安全网仅防上游极端卡死导致前端无限 loading。
  const safetyTimer = setTimeout(() => {
    if (!res.headersSent) {
      res.status(200).json({ songs: [], playlists: [], artists: [], albums: [], degraded: true, reason: 'timeout' });
    }
  }, 15000);

  const type = String(req.query.type || 'all');
  // 搜索结果数量：前端可选 5/10/15/20/25/30/50/100/200，默认 10（上游 Solara 单页上限 30，靠多源+翻页突破）。
  const limit = Math.min(200, Math.max(5, parseInt(String(req.query.limit || ''), 10) || 10));

  // 搜索源多选：sources 为逗号分隔的平台 id（如 netease,qq,joox）；缺省或非法 → 全部源。
  // 这是前端「搜索前选择音乐源」的落地：只召回来被勾选的源，未勾选的完全不打接口。
  const sourcesParam = String(req.query.sources || '').trim();
  const chosen = sourcesParam
    ? Array.from(new Set(sourcesParam.split(',').map((s) => s.trim()).filter((s) => SEARCH_SOURCE_IDS.includes(s))))
    : SEARCH_SOURCE_IDS.slice();
  const sources = chosen.length ? chosen : SEARCH_SOURCE_IDS.slice(); // 空数组兜底为全部

  const doResolve = String(req.query.resolve || '0') === '1';
  const searchKey = `${type}|${q}|${limit}|${sources.slice().sort().join(',')}`;
  const cached = doResolve ? null : searchResultCache.get(searchKey);
  const cachedAge = cached ? Date.now() - cached.at : Infinity;
  if (cached && cachedAge < SEARCH_RESULT_TTL) {
    clearTimeout(safetyTimer);
    return res.json({ ...cached.data, cached: true });
  }

  const needSongs = type === 'all' || type === 'song';
  const needPlaylists = type === 'all' || type === 'playlist';

  // —— 并行召回各选中源 ——
  // 网易云：单曲 / 歌单 / 歌手 / 专辑 四类全覆盖（直接调 cloudsearch，快且稳）。
  // Joox / 哔哩哔哩：仅单曲，经 Solara 按源搜索（这两个源在 Solara 里与 netease 分离，需单独召回）。
  // 歌单：QQ / 咪咕 / 酷狗 由 searchPlaylists 按源聚合（网易云歌单已含在上面的 netease 直连里）。
  // 所有上游并行、互不等待；各自带独立硬超时，整体受下方 15s 安全网兜底。
  const tasks = [];
  if (sources.includes('netease')) {
    tasks.push(
      (async () => {
        try {
          const data = await neteaseAdapter.search(q, type, Math.max(limit, 100));
          return { kind: 'ne', data, error: null };
        } catch (e) {
          console.error('[search] 网易云 失败:', e.message);
          return { kind: 'ne', data: { songs: [], playlists: [], artists: [], albums: [] }, error: e.message };
        }
      })()
    );
  }
  // JOOX：独立曲库单曲搜索，真 FLAC。曲目带 src='joox'，取链时由 Solara 的
  // source=joox 通道解析（绝不能混用网易云 id）。上游限流/超时由 solaraGet 统一退避。
  if (needSongs && sources.includes('joox')) {
    tasks.push(
      (async () => {
        try {
          const songs = await searchJoox(q, limit);
          return { kind: 'joox', data: songs, error: null };
        } catch (e) {
          console.error('[search] JOOX 失败:', e.message);
          return { kind: 'joox', data: [], error: e.message };
        }
      })()
    );
  }
  if (needPlaylists) {
    const plSources = ['qq', 'migu'].filter((s) => sources.includes(s));
    if (plSources.length) {
      tasks.push(
        (async () => {
          try {
            // 网易云歌单已含在上面的 netease 直连里，这里只补 QQ/咪咕/酷狗，避免重复拉取。
            // 用 Detailed 版本拿到逐源状态（失败原因），不再静默当成 0 条。
            const detail = await searchPlaylistsDetailed(q, limit, plSources);
            return { kind: 'playlists', data: detail.items, status: detail.status, error: null };
          } catch (e) {
            console.error('[search] 歌单搜索失败:', e.message);
            return { kind: 'playlists', data: [], status: [], error: e.message };
          }
        })()
      );
    } else {
      tasks.push(Promise.resolve({ kind: 'playlists', data: [], error: null }));
    }
  }

  const settled = await Promise.all(tasks);
  const aggregated = { songs: [], playlists: [], artists: [], albums: [] };
  const upstreamErrors = [];
  // 逐源状态：告知前端「哪个已勾选的源这次失败了」，避免静默表现为「这个源搜不到」。
  const sourceStatus = [];
  const sourceMeta = (id) => SEARCH_SOURCES.find((s) => s.id === id) || { id, name: id, types: [] };
  for (const r of settled) {
    if (r.kind === 'ne') {
      aggregated.songs.push(...(r.data.songs || []));
      aggregated.playlists.push(...(r.data.playlists || []));
      aggregated.artists.push(...(r.data.artists || []));
      aggregated.albums.push(...(r.data.albums || []));
      const m = sourceMeta('netease');
      sourceStatus.push({
        id: 'netease',
        name: m.name,
        types: m.types,
        ok: !r.error,
        count:
          (r.data.songs || []).length +
          (r.data.playlists || []).length +
          (r.data.artists || []).length +
          (r.data.albums || []).length,
        ...(r.error ? { error: String(r.error).slice(0, 80) } : {}),
      });
      if (r.error) upstreamErrors.push('网易云: ' + r.error);
    } else if (r.kind === 'joox' || r.kind === 'bilibili') {
      aggregated.songs.push(...(r.data || []));
      const srcId = r.kind === 'joox' ? 'joox' : 'bilibili';
      const m = sourceMeta(srcId);
      sourceStatus.push({
        id: srcId,
        name: m.name,
        types: m.types,
        ok: !r.error,
        count: (r.data || []).length,
        ...(r.error ? { error: String(r.error).slice(0, 80) } : {}),
      });
      if (r.error) upstreamErrors.push((r.kind === 'joox' ? 'JOOX' : '哔哩哔哩') + ': ' + r.error);
    } else if (r.kind === 'playlists') {
      aggregated.playlists.push(...(r.data || []));
      for (const st of r.status || []) {
        const m = sourceMeta(st.id);
        sourceStatus.push({
          id: st.id,
          name: m.name,
          types: m.types,
          ok: !!st.ok,
          count: st.count || 0,
          ...(st.error ? { error: String(st.error).slice(0, 80) } : {}),
        });
      }
      if (r.error) upstreamErrors.push('歌单搜索: ' + r.error);
    }
  }
  if (sourceStatus.length) aggregated.sourceStatus = sourceStatus;

  // 上游降级提示：所有源都失败/为空时，附上真实错误原因返回给前端，
  // 避免与「真的没搜到结果」混淆（此前此类失败被静默吞掉）。
  if (aggregated.songs.length === 0 && upstreamErrors.length) {
    aggregated.degraded = true;
    aggregated.reason = upstreamErrors.join('；');
  }

  // 单曲解析策略：默认「前端按需解析」（resolve=0）——搜索阶段只聚合去重即返回，
  // FLAC 直链在用户点击播放/下载时再经 /api/song/url 实时获取，把首屏从 ~19s 压到 ~4s。
  // 传 resolve=1 才在搜索阶段内联解析（保留旧行为，便于调试或兼容旧调用方）。
  if (doResolve && aggregated.songs.length) {
    aggregated.songs = await resolveFlac(aggregated.songs, limit);
  } else {
    // 仅按「平台:id」去重并截断到用户选择的数量（不再逐首取直链）
    const seen = new Set();
    aggregated.songs = aggregated.songs
      .filter((s) => {
        const key = `${s.platform}:${s.id}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, limit);
  }
  aggregated.playlists = dedupeById(aggregated.playlists);
  // 暴露曲库跳板可用性，便于前端展示「已降级为网易云直连（MP3）」提示。
  aggregated.solaraDown = isSolaraLikelyDown();

  // 上游整体故障时，优先返回 15 分钟内的旧结果（比空列表/降级更可用）。
  if (aggregated.degraded && cached && cachedAge < SEARCH_RESULT_STALE) {
    clearTimeout(safetyTimer);
    if (!res.headersSent) return res.json({ ...cached.data, cached: true, stale: true });
  }

  // 只缓存「有内容且未降级、且没有源失败」的结果；空结果/上游错误/单源失败不写缓存，
  // 以免把一次临时失败（如 QQ 网络抖动）锁进 2 分钟缓存里。
  const hasContent =
    aggregated.songs.length + aggregated.playlists.length + aggregated.artists.length + aggregated.albums.length > 0;
  const hasSourceFailure = sourceStatus.some((s) => !s.ok);
  if (!doResolve && !aggregated.degraded && hasContent && !hasSourceFailure) {
    searchResultCache.set(searchKey, { data: aggregated, at: Date.now() });
    if (searchResultCache.size > 200) {
      const oldest = searchResultCache.keys().next().value;
      if (oldest) searchResultCache.delete(oldest);
    }
  }

  clearTimeout(safetyTimer);
  if (res.headersSent) return; // 已被超时安全网返回，主逻辑结果丢弃
  res.json(aggregated);
});

// 歌单分享地址导入：识别平台 → 解析曲目 → 统一交 Solara 解析 FLAC。
async function importPlaylistRoute(req, res) {
  const url = String(req.query.q || req.query.url || '').trim();
  if (!url) return res.status(400).json({ error: '缺少歌单地址' });
  try {
    const detail = await playlistImport.importPlaylist(url, normalizePref(req.query.pref));
    res.json(detail);
  } catch (e) {
    res.status(502).json({
      error: e.message,
      hint: '目前网易云、汽水、QQ 的歌单链接可直接解析；酷狗/咪咕 可能因网络反爬或需登录态暂不可用，可稍后配置代理或登录态再试。',
    });
  }
}

// 歌单分享地址导入（独立端点，便于前端显式调用）
app.get('/api/playlist/import', importPlaylistRoute);

// 单曲直链信息
// 注：这是「用户点击播放/下载」的按需解析入口，无外层 deadline，可给跳板更宽裕的超时
// （9s）以适配 NAS 慢链路，尽量拿到 FLAC；批量解析走各自的短超时 + 整体 deadline。
app.get('/api/song/url', async (req, res) => {
  const { platform, id, src, dur, pref } = req.query;
  const adapter = adapterMap[String(platform)];
  if (!adapter || !adapter.connected) return res.status(404).json({ error: '平台未接入' });
  // bg=1：前端后台自动解析/批量下载触发，走后台优先级（1）并少重试，
  // 不抢占用户点击播放/下载的名额；用户点击走用户优先级（0）可插队。
  const isBg = req.query.bg === '1' || req.query.bg === 'true';
  // 用户点击优先：若这首歌还在预热队列里排队，先摘掉，避免「用户等、后台还在替它重试」。
  dropPrefetch(String(id), src ? String(src) : undefined);
  // dur：曲目真实时长（秒），用于短片段识别；pref：flac=无损优先 / mp3=标准音质优先。
  const durNum = dur && !Number.isNaN(Number(dur)) ? Number(dur) : null;
  try {
    const { info, provider, degraded, verdict } = await resolveSongUrl(
      String(id),
      src ? String(src) : undefined,
      // deferTransient：无损优先档遇到限流/超时时留作「待解析」而非降级 MP3。
      // 播放/下载代理走 resolveRawUrl，不传此开关，仍会降级 MP3 兜底（见下方 /api/play）。
      {
        pref,
        duration: durNum,
        timeoutMs: 22000,
        retries: isBg ? 0 : 1,
        byUser: !isBg,
        deferTransient: true,
      }
    );
    if (!info || !info.url) {
      // verdict 由 resolve-url.js 判定：
      //   down    = 上游故障 → 503，绝不能报成「暂无音源」（整屏无版权假象）；
      //   pending = 无损暂时取不到（限流/超时），不是没无损 → 200 + pending 标记，前端留作待解析；
      //   miss    = 这首歌确实没有直链 → 404。
      if (verdict === 'down') {
        return res.status(503).json({
          error: '音源解析服务暂时不可用，请稍后重试',
          code: 'UPSTREAM_UNAVAILABLE',
        });
      }
      if (verdict === 'pending') {
        return res.json({ pending: true, url: null, format: null, size: null, br: null });
      }
      return res.status(404).json({ error: '未获取到直链（可能无版权或需登录）' });
    }
    // provider / degraded 告诉前端这条链是哪来的、有没有从无损降到 MP3。
    res.json({ ...info, provider: info.provider || provider, degraded: !!degraded });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// 直链预热：前端把「当前这一屏最可能被点的若干首」交给后端，后台按低并发依次解析，
// 写入 urlCache（新鲜期 10 分钟）。用户随后点击时 /api/song/url 直接命中缓存，
// 从 10~17 秒降到几十毫秒。返回体里 ready 是本来就在新鲜期内的曲目，前端可据此立刻点亮徽标。
app.post('/api/prefetch', (req, res) => {
  const { items, reset, pref } = req.body || {};
  if (!Array.isArray(items)) return res.status(400).json({ error: '缺少 items' });
  // 上限 50 条（队列实际只保留最近 8 首，见 prefetch.js）：预热是「帮用户抢时间」的优化，
  // 不能变成批量解析入口去压上游。透传 pref：预热必须与用户随后点击用同一音质档。
  const r = enqueuePrefetch(items.slice(0, 50), { reset: !!reset, pref });
  return res.json({ ...r, stats: prefetchStats() });
});

app.get('/api/prefetch/stats', (_req, res) => res.json(prefetchStats()));

// 歌单详情：由「平台 + id」合成分享地址，复用统一解析链路（解析曲目 → Solara 出 FLAC）。
app.get('/api/playlist/detail', async (req, res) => {
  const { platform, id } = req.query;
  if (!platform || !id) return res.status(400).json({ error: '缺少 platform 或 id' });
  const url = synthesizePlaylistUrl(String(platform), String(id));
  try {
    const detail = await playlistImport.importPlaylist(url, normalizePref(req.query.pref));
    res.json(detail);
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// 歌手详情：返回该歌手的曲目（按 pref 解析：flac=无损优先 / mp3=标准音质优先）
app.get('/api/artist/detail', async (req, res) => {
  const { platform, id, name, pref } = req.query;
  if (!platform || !id) return res.status(400).json({ error: '缺少 platform 或 id' });
  try {
    const detail = await getArtistSongs(String(platform), String(id), String(name || ''), normalizePref(pref));
    res.json(detail);
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// 专辑详情：返回该专辑的曲目（按 pref 解析：flac=无损优先 / mp3=标准音质优先）
app.get('/api/album/detail', async (req, res) => {
  const { platform, id, name, pref } = req.query;
  if (!platform || !id) return res.status(400).json({ error: '缺少 platform 或 id' });
  try {
    const detail = await getAlbumSongs(String(platform), String(id), String(name || ''), normalizePref(pref));
    res.json(detail);
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// 播放代理（流式）
app.get('/api/play', async (req, res) => {
  await pipeMedia(req, res, false);
});

// 下载代理（附附件头）
app.get('/api/download', async (req, res) => {
  await pipeMedia(req, res, true);
});

// 保存到服务器目录（部署在 NAS 时直接落盘到挂载目录）：把音频流写入 SAVE_DIR，
// 文件名取「歌名 - 歌手.ext」，重名则跳过，返回 saved/skipped/error。
const SAVE_DIR = process.env.SAVE_DIR || '/data/music';

app.get('/api/save', async (req, res) => {
  const { platform, id, src, title, artist, pref } = req.query;
  const adapter = adapterMap[String(platform)];
  if (!adapter || !adapter.connected) {
    return res.status(404).json({ status: 'error', error: '平台未接入' });
  }
  let url;
  let verdict = 'miss';
  try {
    // 与播放/下载一致：netease 自身直链仅为试听片段，统一走统一取链层（按偏好 FLAC / MP3 降级）。
    if (platform === 'netease') {
      const r = await resolveSongUrl(String(id), src ? String(src) : 'netease', { pref, timeoutMs: 20000, retries: 1 });
      url = r.info ? r.info.url : null;
      verdict = r.verdict;
    } else {
      url = await adapter.rawUrl(String(id), src ? String(src) : undefined);
    }
  } catch {
    url = null;
  }
  if (!url) {
    if (verdict === 'down') {
      return res.status(503).json({ status: 'error', error: '音源解析服务暂时不可用', code: 'UPSTREAM_UNAVAILABLE' });
    }
    return res.status(404).json({ status: 'error', error: '未获取到直链' });
  }

  try {
    const safe = (s) => String(s || '未知').replace(/[\\/:*?"<>|]/g, '_').slice(0, 80);
    let ext = '';
    try {
      const um = new URL(url).pathname.match(/\.([a-z0-9]+)$/i);
      if (um) ext = '.' + um[1].toLowerCase();
    } catch {}
    if (!ext) ext = '.flac';
    const base = `${safe(title)} - ${safe(artist)}`;
    const filePath = join(SAVE_DIR, base + ext);
    // 文件名已去除所有路径分隔符，仍做一道越界兜底
    if (!filePath.startsWith(join(SAVE_DIR, '/'))) {
      return res.status(400).json({ status: 'error', error: '非法文件名' });
    }
    if (existsSync(filePath)) {
      return res.json({ status: 'skipped', file: base + ext });
    }
    await mkdir(SAVE_DIR, { recursive: true });
    const upstream = await fetch(url, {
      headers: {
        Referer: 'https://music.163.com/',
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
      },
    });
    if (!upstream.ok && upstream.status !== 206) {
      return res.status(502).json({ status: 'error', error: `上游返回 ${upstream.status}` });
    }
    if (!upstream.body) {
      return res.status(502).json({ status: 'error', error: '上游无响应体' });
    }
    await new Promise((resolve, reject) => {
      const ws = createWriteStream(filePath);
      const rs = Readable.fromWeb(upstream.body);
      rs.on('error', reject);
      ws.on('error', reject);
      ws.on('finish', resolve);
      rs.pipe(ws);
    });
    return res.json({ status: 'saved', file: base + ext });
  } catch (e) {
    return res.status(500).json({ status: 'error', error: e.message || '保存失败' });
  }
});

// —— 封面图代理 ——
// 背景：部分宽带运营商会劫持/封禁 *.music.126.net 等 CDN（HTTP 302 到运营商封禁页、
// HTTPS 直接 reset）。浏览器 <img> 是直连，必然失败导致「搜索出来一张图都没有」；
// 而 Node 端 fetch 能正常取到图。因此在服务端代取一次并回源给前端。
const COVER_CACHE_MAX = 300;
const coverCache = new Map(); // url → { buf, type, at }
const COVER_TTL = 6 * 60 * 60 * 1000;

// 仅允许图片 CDN 主机，避免被当成任意 URL 的开放代理（SSRF）。
const COVER_HOST_ALLOW = [
  /(^|\.)music\.126\.net$/i,
  /(^|\.)126\.net$/i,
  /(^|\.)127\.net$/i,
  /(^|\.)y\.qq\.com$/i,
  /(^|\.)gtimg\.com$/i,
  /(^|\.)qq\.com$/i,
  /(^|\.)doubanio\.com$/i,
  /(^|\.)hdslb\.com$/i,
  /(^|\.)biliimg\.com$/i,
  /(^|\.)joox\.com$/i,
  /(^|\.)kugou\.com$/i,
  /(^|\.)kuwo\.cn$/i,
];
function isAllowedCoverUrl(u) {
  try {
    const p = new URL(u);
    if (p.protocol !== 'http:' && p.protocol !== 'https:') return false;
    return COVER_HOST_ALLOW.some((re) => re.test(p.hostname));
  } catch {
    return false;
  }
}

// 1x1 透明 PNG：取图失败时返回它，让 <img> 不显示「破图」图标，
// 而是透出各封面元素自带的 background 底色（视觉上等同占位块）。
const BLANK_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYGD4DwABBAEAX+XlwwAAAABJRU5ErkJggg==',
  'base64'
);

function sendBlankCover(res) {
  res.set('Content-Type', 'image/png');
  res.set('Cache-Control', 'public, max-age=300');
  return res.status(200).end(BLANK_PNG);
}

app.get('/api/cover', async (req, res) => {
  const rawParam = String(req.query.url || '');
  if (!rawParam) return sendBlankCover(res);
  const raw = rawParam.startsWith('//') ? 'http:' + rawParam : rawParam;
  if (!isAllowedCoverUrl(raw)) return sendBlankCover(res);

  // 网易云图片原图常达数百 KB～2MB，列表页 60 行会拖到十几秒才出图。
  // 其 CDN 支持 ?param=WxH 直接返回缩略图（约 5~10KB），故统一改取小图。
  // sz 由前端按展示尺寸传入（缺省 120），仅对 126.net 生效。
  let url = raw;
  try {
    const p = new URL(raw);
    if (/(^|\.)music\.126\.net$/i.test(p.hostname) && !p.searchParams.has('param')) {
      const sz = Math.min(400, Math.max(48, Number(req.query.sz) || 120));
      p.searchParams.set('param', `${sz}y${sz}`);
      url = p.toString();
    }
  } catch { /* 保持原 url */ }

  const hit = coverCache.get(url);
  if (hit && Date.now() - hit.at < COVER_TTL) {
    res.set('Content-Type', hit.type);
    res.set('Cache-Control', 'public, max-age=86400');
    return res.status(200).end(hit.buf);
  }

  try {
    const up = await fetch(url, {
      headers: {
        // 不带浏览器 UA/Referer：网易 CDN 对「像浏览器」的请求反而更严，裸请求最稳。
        Accept: 'image/avif,image/webp,image/*,*/*;q=0.8',
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!up.ok && up.status !== 206) return sendBlankCover(res);
    const type = up.headers.get('content-type') || '';
    if (!/^image\//i.test(type)) return sendBlankCover(res); // 被劫持成 html 时走兜底
    const buf = Buffer.from(await up.arrayBuffer());
    if (buf.length < 64) return sendBlankCover(res);

    if (coverCache.size >= COVER_CACHE_MAX) {
      // 简单 FIFO 淘汰，够用即可
      const oldest = coverCache.keys().next().value;
      if (oldest) coverCache.delete(oldest);
    }
    coverCache.set(url, { buf, type, at: Date.now() });

    res.set('Content-Type', type);
    res.set('Cache-Control', 'public, max-age=86400');
    return res.status(200).end(buf);
  } catch {
    // 回源失败时，若有旧缓存就继续用（封面不追求时效）
    if (hit) {
      res.set('Content-Type', hit.type);
      res.set('Cache-Control', 'public, max-age=3600');
      return res.status(200).end(hit.buf);
    }
    return sendBlankCover(res);
  }
});

async function pipeMedia(req, res, asAttachment) {
  const { platform, id, src, pref } = req.query;
  const idStr = String(id);
  const srcStr = src ? String(src) : undefined;
  const title = String(req.query.title || 'audio');
  const adapter = adapterMap[String(platform)];
  if (!adapter || !adapter.connected) return res.status(404).json({ error: '平台未接入' });

  // 取链函数：首次取链与「直链失效后重取」共用同一套口径。
  const acquireUrl = async () => {
    // 关键：netease 自身直链仅为试听片段，一律改走统一取链层（Solara FLAC / 标准音质 MP3 按偏好与降级）。
    // 与 /api/song/url 共用同一套 pref 语义，保证「前端解析到的档位」=「播放实际用的档位」。
    if (platform === 'netease') {
      const r = await resolveSongUrl(idStr, srcStr || 'netease', { pref, timeoutMs: 20000, retries: 1 });
      return { url: r.info ? r.info.url : null, verdict: r.verdict };
    }
    return { url: await adapter.rawUrl(idStr, srcStr), verdict: 'miss' };
  };

  let url = null;
  let verdict = 'miss';
  try {
    const first = await acquireUrl();
    url = first.url;
    verdict = first.verdict;
  } catch {
    url = null;
  }
  if (!url) {
    // 同样区分「上游故障」与「确实无源」，避免前端把整片播放失败当成没版权。
    if (platform === 'netease' && verdict === 'down') {
      return res.status(503).json({ error: '音源解析服务暂时不可用', code: 'UPSTREAM_UNAVAILABLE' });
    }
    return res.status(404).json({ error: '未获取到直链' });
  }

  try {
    // 支持 HTTP Range：浏览器拖动进度 / 断点续播会带 Range 头，透传给上游；
    // 上游返回 206 时回传 206 + Content-Range + 剩余长度，否则降级全量 200（兼容旧行为）。
    const range = req.headers.range;
    const fwdHeaders = {
      Referer: 'https://music.163.com/',
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
    };
    if (range) fwdHeaders['Range'] = range;

    // 直链失效（签名过期/被上游回收）时上游回 403/404/410，取流失败时也可能回 502。
    // 不能直接把 502 丢给播放器——缓存里还是那条废链，用户重点播放也拿不到新签名。
    // 所以检测到这些状态时清缓存、重取一次直链并重试一次（仅一次，避免死循环）。
    const DEAD_LINK_STATUS = [403, 404, 410, 502];
    let upstream = await fetch(url, { headers: fwdHeaders });
    if (DEAD_LINK_STATUS.includes(upstream.status)) {
      try { await upstream.body?.cancel(); } catch { /* ignore */ }
      invalidateResolvedUrl(idStr, srcStr);
      try {
        const again = await acquireUrl();
        verdict = again.verdict;
        if (again.url && again.url !== url) {
          url = again.url;
          upstream = await fetch(url, { headers: fwdHeaders });
        }
      } catch { /* 重取失败：保留首次响应，按下方 502 处理 */ }
    }
    if (!upstream.ok && upstream.status !== 206) {
      return res.status(502).json({ error: `上游返回 ${upstream.status}` });
    }
    if (!upstream.body) {
      return res.status(502).json({ error: '上游无响应体' });
    }
    // 上游（网易）对 .flac 也常返回 audio/mpeg，部分浏览器会据此误判解码器，
    // 故按 URL 后缀纠正为真实 MIME；无法判定时沿用上游。
    let contentType = upstream.headers.get('content-type') || 'audio/mpeg';
    try {
      const ext = (new URL(url).pathname.match(/\.([a-z0-9]+)$/i) || [])[1];
      if (ext && /^(flac|mp3|m4a|aac|ogg|wav)$/i.test(ext)) {
        const e = ext.toLowerCase();
        contentType = e === 'flac' ? 'audio/flac' : e === 'm4a' ? 'audio/mp4' : `audio/${e}`;
      }
    } catch { /* 保持上游值 */ }
    res.set('Content-Type', contentType);
    res.set('Accept-Ranges', 'bytes');
    if (upstream.status === 206) {
      res.status(206);
      const cr = upstream.headers.get('content-range');
      if (cr) res.set('Content-Range', cr);
      const len = upstream.headers.get('content-length');
      if (len) res.set('Content-Length', len);
    } else {
      const len = upstream.headers.get('content-length');
      if (len) res.set('Content-Length', len);
    }
    if (asAttachment) {
      const safe = title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 80);
      // 扩展名按上游 URL 后缀或内容类型判定（FLAC/MP3 等），而非写死。
      let ext = '';
      try {
        const um = new URL(url).pathname.match(/\.([a-z0-9]+)$/i);
        if (um) ext = '.' + um[1].toLowerCase();
      } catch { /* ignore */ }
      if (!ext) {
        if (/flac/i.test(contentType)) ext = '.flac';
        else if (/mpeg|mp3/i.test(contentType)) ext = '.mp3';
        else ext = '.mp3';
      }
      // RFC 5987：filename* 用 UTF-8 编码，浏览器才能正确显示中文名；
      // filename 提供 ASCII 兜底。
      const ascii = (safe + ext).replace(/[^\x20-\x7e]/g, '_');
      const encoded = encodeURIComponent(safe + ext);
      res.set('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`);
    }
    const nodeStream = Readable.fromWeb(upstream.body);
    nodeStream.pipe(res);
    nodeStream.on('error', () => res.destroy());
  } catch (e) {
    if (!res.headersSent) res.status(502).json({ error: '代理失败：' + e.message });
  }
}

// —— 生产形态：同端口托管前端静态产物 ——
// 部署 / Docker 时 client/dist 已存在，则直接由本服务同时提供 SPA 与 /api；
// 本地 dev（无 dist）时此分支不生效，仍走 Vite dev server + 代理，互不影响。
const __dirname = dirname(fileURLToPath(import.meta.url));
const clientDist = join(__dirname, '..', 'client', 'dist');
if (existsSync(clientDist)) {
  app.use(express.static(clientDist));
  // SPA 兜底：非 /api 的请求统一返回 index.html（支撑前端客户端路由）
  app.get(/^(?!\/api\/).*/, (_req, res) => {
    res.sendFile(join(clientDist, 'index.html'));
  });
}

app.listen(PORT, () => {
  console.log(`聚合音乐后端已启动: http://localhost:${PORT}`);
  console.log('平台接入状态:', listPlatforms().map((p) => `${p.name}=${p.connected ? '已接入' : '未接入'}`).join('  '));
});
