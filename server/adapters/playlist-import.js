// 通用「歌单分享地址」导入框架。
//
// 设计原则（与项目整体一致）：
//   1) 各家平台只负责「从分享地址里取出曲目列表（歌名 + 歌手）」；
//   2) 取出的曲目统一交给 Solara 按名解析为 FLAC（下载永远走 Solara，不碰原平台）。
//
// 平台识别按链接域名，支持扩展到任意平台。当前：
//   - 网易云、汽水、QQ、咪咕：实测可用（QQ/咪咕为直连官方公开歌单接口，免登录）。
//   - 酷狗：公开 web API 已迁移/需签名+登录态，裸接不现实，保留占位。
//
// 解析器约定：返回 { platform, name, owner, cover, count, tracks:[{title,artist,album,duration,cover}] }

import { neteaseAdapter } from './netease.js';
import { parseQishuiShareUrl } from './qishui.js';
import { resolveByName, solaraAdapter, isSolaraLikelyDown, isSolaraHardDown, isSolaraRateLimitedRecent } from './solara.js';
import { resolveSongUrl, normalizePref } from '../resolve-url.js';

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/120.0 Safari/537.36';

// —— 平台识别 ——
export function detectPlatformByUrl(rawUrl) {
  if (!rawUrl) return 'unknown';
  let u = rawUrl.trim();
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  let host = '';
  try {
    host = new URL(u).hostname.toLowerCase();
  } catch {
    return 'unknown';
  }
  if (host.includes('music.163.com')) return 'netease';
  if (host.includes('douyin.com') || host.includes('qishui')) return 'qishui';
  if (host.includes('qq.com')) return 'qq';
  if (host.includes('kugou.com')) return 'kugou';
  if (host.includes('migu.cn') || host.includes('migu.com')) return 'migu';
  if (host.includes('spotify.com')) return 'spotify';
  if (host.includes('music.apple.com') || host.includes('itunes.apple.com')) return 'applemusic';
  if (host.includes('music.youtube.com') || host.includes('youtube.com')) return 'youtubemusic';
  return 'unknown';
}

export function isPlaylistUrl(text) {
  if (!text) return false;
  return /^https?:\/\//i.test(text.trim()) || /\.(com|cn|net|fm)\//i.test(text.trim());
}

async function fetchText(url, headers = {}, timeoutMs = 8000) {
  // 硬超时：fetch 默认无超时，受限网络下单个上游挂起会一直等下去。
  // 关键词歌单搜索会并发打 QQ / 酷狗 / 咪咕，任一挂起都会拖垮整次搜索（触发上层安全网）。
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'application/json, text/html, */*', ...headers },
      redirect: 'follow',
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  } finally {
    clearTimeout(timer);
  }
}

// 处理 QQ 等接口返回的相对协议 / 相对路径图片地址
function normalizeUrl(u) {
  if (!u) return '';
  if (u.startsWith('//')) return 'https:' + u;
  if (u.startsWith('/')) return 'https://y.qq.com' + u;
  return u;
}

// 解码 HTML 数字实体（QQ 歌单名常含 &#NNNNN; 表情）
function decodeEntities(str) {
  if (!str) return '';
  return str
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

// 防止第三方库个别路由偶发挂起拖垮请求
function withTimeout(promise, ms = 15000) {
  let timer;
  const t = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('QQ 接口请求超时')), ms); });
  try { return Promise.race([promise, t]); } finally { clearTimeout(timer); }
}

// 咪咕歌单接口所需的渠道标识（公开接口，免登录）。
const MIGU_CHANNEL = '0146953';

// 咪咕接口：自带「重试 + 超时 + JSON 解析」，避免瞬时网络抖动导致解析失败。
async function fetchMiguJson(url, qs, { timeout = 12000, retries = 3 } = {}) {
  const u = new URL(url);
  for (const [k, v] of Object.entries(qs)) u.searchParams.set(k, v);
  let lastErr = null;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      const res = await fetch(u, {
        headers: { 'User-Agent': UA, channel: MIGU_CHANNEL, Accept: 'application/json' },
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const txt = await res.text();
      return JSON.parse(txt);
    } catch (e) {
      lastErr = e;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 400 * attempt));
        continue;
      }
    }
  }
  throw new Error(
    '咪咕接口请求失败：' + (lastErr ? lastErr.message : '无响应') + '（可能网络波动或网关拦截，可稍后重试）'
  );
}

// —— 网易云：分享地址形如 music.163.com/playlist?id=NNN 或 /#/playlist?id=NNN ——
function extractNeteaseId(url) {
  const m = url.match(/[?&]id=(\d+)/i) || url.match(/\/playlist\/(\d+)/i);
  return m ? m[1] : null;
}

async function parseNetease(url) {
  const id = extractNeteaseId(url);
  if (!id) throw new Error('无法从链接中识别网易云歌单 ID。');
  const detail = await neteaseAdapter.playlistDetail(id);
  return {
    platform: 'netease',
    name: detail.name || '网易云歌单',
    owner: detail.owner || '—',
    cover: detail.cover || '',
    count: detail.count || (detail.songs || []).length,
    // ⚠️ 必须保留网易云歌曲 id + platform：resolveFlacTracks 靠它按 id 直接取链。
    // 这里曾漏传 id，导致歌单导入全部退化成「按歌名回查」（搜索 + 取链两步、慢且易错配），
    // 30 首歌在 20s 截止内大量失败被标成「暂无音源」（实际按 id 直取大多有源）。
    tracks: (detail.songs || []).map((s) => ({
      id: s.id != null ? String(s.id) : undefined,
      platform: s.platform || 'netease',
      title: s.title,
      artist: s.artist,
      album: s.album,
      duration: s.duration,
      cover: s.cover,
    })),
  };
}

// —— 汽水：复用 qishui.js 的分享页解析 ——
async function parseQishui(url) {
  return parseQishuiShareUrl(url);
}

// —— QQ 音乐：分享地址形如 y.qq.com/n/ryqq/playlist/NNN.html 或 c.y.qq.com/.../playlist.html?disstid=NNN ——
function extractQQId(url) {
  const m =
    url.match(/playlist\/(\d+)/i) ||
    url.match(/disstid=(\d+)/i) ||
    url.match(/id=(\d+)/i);
  return m ? m[1] : null;
}

// QQ 音乐：直连官方公开歌单详情接口（c.y.qq.com/qzone/fcg_ucc_getcdinfo_byids_cp.fcg）。
// 该接口免登录、返回 JSONP；我们用自带「重试 + 超时 + 解析」处理，避免依赖第三方库
// 在 fetch 失败时抛未捕获异常拖垮整个进程。仅用于「取出歌单曲目（歌名+歌手）」，
// 下载仍统一走 Solara 按名解析为 FLAC。
async function parseQQ(url) {
  const id = extractQQId(url);
  if (!id) throw new Error('无法从链接中识别 QQ 歌单 ID。');
  const api =
    'http://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg' +
    '?type=1&utf8=1&disstid=' + encodeURIComponent(id) + '&loginUin=0';
  let txt = null;
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);
      const res = await fetch(api, {
        headers: {
          'User-Agent': UA,
          Referer: 'https://y.qq.com/n/yqq/playlist',
          Accept: 'application/json',
        },
        redirect: 'follow',
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      txt = await res.text();
      break;
    } catch (e) {
      lastErr = e;
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 500 * attempt));
        continue;
      }
    }
  }
  if (!txt) {
    throw new Error(
      'QQ 歌单接口请求失败：' +
        (lastErr ? lastErr.message : '无响应') +
        '（可能网络波动或网关拦截，可稍后重试）'
    );
  }
  // QQ 返回 JSONP：jsonCallback({...})；剥离外层包裹后再解析。
  let jsonStr = txt.trim();
  const cb = jsonStr.match(/^[\w$]+\(([\s\S]*)\)\s*;?\s*$/);
  if (cb) jsonStr = cb[1];
  let data;
  try {
    data = JSON.parse(jsonStr);
  } catch {
    throw new Error('QQ 歌单接口返回无法解析（可能不是有效的歌单链接）。');
  }
  const cd = data && data.cdlist && data.cdlist[0];
  if (!cd) {
    throw new Error('QQ 歌单接口未返回数据（可能该歌单为私密 / 已下架，或链接无效）。');
  }
  const list = cd.songlist || [];
  return {
    platform: 'qq',
    name: decodeEntities(cd.dissname || cd.title || 'QQ 歌单'),
    owner: cd.nickname || '—',
    cover: normalizeUrl(cd.logo || cd.headurl || ''),
    count: Number(cd.songnum || list.length),
    tracks: list.map((s) => ({
      title: s.songname || s.title || '',
      artist: (s.singer || [])
        .map((a) => (typeof a === 'string' ? a : a.name))
        .filter(Boolean)
        .join('/'),
      album: s.albumname || '',
      duration: (s.interval || 0) * 1000,
      cover: '',
    })),
  };
}

// —— 酷狗：分享地址形如 kugou.com/songlist/NNN.html ——
function extractKugouId(url) {
  const m = url.match(/songlist\/(\d+)/i) || url.match(/id=(\d+)/i);
  return m ? m[1] : null;
}

async function parseKugou(url) {
  const id = extractKugouId(url);
  if (!id) throw new Error('无法从链接中识别酷狗歌单 ID。');
  // 酷狗歌单信息接口（需签名/Referer，当前环境可能被反爬挡）。
  const api =
    'https://www.kugou.com/songlist/index.php?r=playlist&id=' +
    encodeURIComponent(id) +
    '&json=1';
  const txt = await fetchText(api, { Referer: 'https://www.kugou.com/' });
  // 返回可能是 JSON 或 HTML；优先解析 JSON。
  let data;
  try {
    data = JSON.parse(txt);
  } catch {
    throw new Error('酷狗歌单接口未返回 JSON（可能网络受限或需登录态）。');
  }
  const info = (data && data.data && data.data.info) || (data && data.info) || [];
  if (!Array.isArray(info) || !info.length) {
    throw new Error('酷狗歌单未解析到曲目（可能网络受限或需登录态）。');
  }
  return {
    platform: 'kugou',
    name: (data.data && data.data.specialname) || '酷狗歌单',
    owner: (data.data && data.data.nickname) || '—',
    cover: (data.data && data.data.imgurl) || '',
    count: info.length,
    tracks: info.map((s) => {
      // 酷狗歌单条目 filename 常为 “歌手 - 歌名”
      const fn = s.filename || '';
      const parts = fn.split(' - ');
      return {
        title: parts.length > 1 ? parts[1] : fn,
        artist: parts.length > 1 ? parts[0] : '',
        album: s.remark || '',
        duration: (s.duration || 0) * 1000,
        cover: '',
      };
    }),
  };
}

// —— 咪咕：分享地址形如 music.migu.cn/v3/music/playlist/NNN ——
function extractMiguId(url) {
  const m =
    url.match(/\/playlist\/(\d+)/i) ||
    url.match(/playListId=(\d+)/i) ||
    url.match(/id=(\d+)/i);
  return m ? m[1] : null;
}

// 咪咕歌单详情：直连官方公开接口 queryMusicListSongs.do（免登录）。
// ⚠️ 该接口**忽略 pageSize 且单页硬上限为 50**（实测 pageSize=100 也只回 50），
// 必须按 pageNo 翻页取全，否则会出现「歌单 172 首、却只列出 50 首」的数量不符。
// 接口只返回曲目列表（songName / singer / album / albumImgs），不含歌单名称，
// 歌单名以兜底名呈现；下载仍统一走 Solara 按名解析为 FLAC。
// 咪咕时长字段为字符串 "MM:SS" 或 "HH:MM:SS"，需按冒号解析为毫秒。
const MIGU_SONGS_API =
  'https://app.c.nf.migu.cn/MIGUM3.0/v1.0/user/queryMusicListSongs.do';
const MIGU_PAGE_SIZE = 50; // 接口单页硬上限（传更大也无效）

function parseColonDuration(str) {
  if (!str || typeof str !== 'string') return 0;
  const parts = str.split(':').map((x) => Number(x) || 0);
  let sec = 0;
  if (parts.length === 3) sec = parts[0] * 3600 + parts[1] * 60 + parts[2];
  else if (parts.length === 2) sec = parts[0] * 60 + parts[1];
  else sec = parts[0];
  return sec * 1000;
}

async function parseMigu(url) {
  const id = extractMiguId(url);
  if (!id) throw new Error('无法从链接中识别咪咕歌单 ID。');

  const fetchPage = (pageNo) =>
    fetchMiguJson(MIGU_SONGS_API, {
      musicListId: id,
      pageNo: String(pageNo),
      pageSize: String(MIGU_PAGE_SIZE),
    });

  const first = await fetchPage(1);
  let list = (first && first.list) || [];
  if (!list.length) {
    throw new Error('咪咕歌单未解析到曲目（可能该歌单不存在或已下架）。');
  }
  // totalCount 为歌单真实曲目总数；据此算出总页数并补齐（第 1 页已顺手拿到封面等元数据）。
  const total = Number((first && first.totalCount) || list.length) || list.length;
  const cap = Math.min(total, PLAYLIST_TRACK_LIMIT); // 与全局曲目上限一致，避免超大歌单拖垮详情
  const pageCount = Math.ceil(cap / MIGU_PAGE_SIZE);
  if (pageCount > 1) {
    // 剩余页并发拉取；单页失败只跳过该页，不因个别抖动让整单失败。
    const rest = await Promise.all(
      Array.from({ length: pageCount - 1 }, (_, k) =>
        fetchPage(k + 2).catch(() => null)
      )
    );
    for (const r of rest) {
      if (r && Array.isArray(r.list) && r.list.length) list = list.concat(r.list);
    }
  }
  list = list.slice(0, cap);
  // 用首曲封面作为歌单封面兜底（接口本身不返回歌单封面）。
  const cover =
    (list[0].albumImgs && list[0].albumImgs[0] && list[0].albumImgs[0].img) || '';
  return {
    platform: 'migu',
    name: '咪咕歌单',
    owner: '—',
    cover,
    count: total,
    tracks: list.map((s) => ({
      title: s.songName || '',
      artist: (s.singer || '').split('|').filter(Boolean).join('/'),
      album: s.album || '',
      duration: parseColonDuration(s.length),
      cover: '',
    })),
  };
}

// —— 关键词歌单搜索（跨平台聚合） ——
// 设计：各平台只负责「按关键词返回歌单元数据（封面/名称/创建者/曲目数）」，
// 各自带真实 platform 字段；点开歌单后再统一走 parseXxx + resolveByName 出 FLAC。
// 网易云 / QQ / 咪咕：接口实测可用，抛错被 catch 吞掉，优雅降级（不影响其它平台结果）。
// 酷狗：公开接口需签名+登录态，裸接不现实，返回 [] 降级。
function dedupePlaylistById(list) {
  const seen = new Set();
  const out = [];
  for (const x of list) {
    if (!x || !x.id) continue;
    const key = `${x.platform}:${x.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(x);
  }
  return out;
}

async function neteaseSearchPlaylists(keywords, limit = 30) {
  const r = await neteaseAdapter.search(keywords, 'playlist');
  return (r.playlists || []).map((p) => ({ ...p, platform: 'netease' }));
}

async function qqSearchPlaylists(keywords, limit = 30) {
  // QQ 歌单搜索：client_music_search_songlist（返回 JSONP 包裹），实测可用、无需登录。
  const url =
    'https://c.y.qq.com/soso/fcgi-bin/client_music_search_songlist?remoteplace=txt.yqq.playlist' +
    '&page_no=0&num_per_page=' + limit + '&query=' + encodeURIComponent(keywords);
  // 失败必须向上抛：此前 catch 后静默返回 []，前端看起来像「QQ 搜不到歌单」，
  // 实际是 TLS/网络失败，无法区分。现在由 searchPlaylistsDetailed 汇总为逐源状态。
  const txt = await fetchText(url, { Referer: 'https://y.qq.com/' }, 6000);
  // 剥掉 JSONP 外壳：MusicJsonCallback({...})
  const m = txt.match(/^\s*MusicJsonCallback\(([\s\S]*)\)\s*;?\s*$/);
  const jsonStr = m ? m[1] : txt;
  let data;
  try { data = JSON.parse(jsonStr); } catch { throw new Error('返回数据格式异常'); }
  const list = (data && data.data && data.data.list) || [];
  return list
    .map((d) => ({
      id: String(d.disstid || d.dissid || d.id || ''),
      platform: 'qq',
      name: decodeEntities(d.dissname || d.name || ''),
      cover: normalizeUrl(d.imgurl || d.cover || ''),
      owner: (d.creator && (d.creator.name || d.creator.nickname)) || '',
      count: Number(d.songnum || d.song_count || 0),
      description: '',
    }))
    .filter((p) => p.id);
}

async function kgSearchPlaylists(keywords, limit = 30) {
  const url =
    'https://msearch.kugou.com/api/search?keyword=' + encodeURIComponent(keywords) +
    '&page=1&pagesize=' + limit + '&type=3&area_code=1&plat=2';
  const txt = await fetchText(url, {
    Referer: 'https://www.kugou.com/',
    Accept: 'application/json',
  }, 5000);
  let data;
  try { data = JSON.parse(txt); } catch { return []; }
  const list = (data && data.data && data.data.lists) || [];
  return list
    .map((d) => ({
      id: String(d.listid || d.id || ''),
      platform: 'kugou',
      name: d.specialname || d.name || '',
      cover: d.imgurl ? (d.imgurl.startsWith('http') ? d.imgurl : 'https:' + d.imgurl) : '',
      owner: d.nickname || '',
      count: Number(d.songcount || 0),
      description: '',
    }))
    .filter((p) => p.id);
}

async function miguSearchPlaylists(keywords, limit = 30) {
  // 咪咕歌单搜索：search_all.do + searchSwitch 仅开 songlist（无需签名，带 channel 即可）。
  // 失败向上抛（同 QQ），由上层汇总为逐源状态而不是静默当作「没搜到」。
  const data = await fetchMiguJson(
    'https://pd.musicapp.migu.cn/MIGUM3.0/v1.0/content/search_all.do',
    {
      text: keywords,
      pageNo: '1',
      pageSize: String(limit),
      searchSwitch: '{"song":0,"album":0,"singer":0,"songlist":1,"mv":0,"lyric":0}',
    },
    // 关键词歌单搜索属次要信息，收紧为 5s/不重试（默认 12s×3 最坏可达 36s+，会拖垮整次搜索）
    { timeout: 5000, retries: 1 }
  );
  const sl = (data && data.songListResultData) || {};
  const list = sl.result || [];
  return list
    .map((d) => ({
      id: String(d.id || ''),
      platform: 'migu',
      name: d.name || '',
      cover: d.musicListPicUrl || '',
      owner: '',
      count: Number(d.musicNum || 0),
      description: '',
    }))
    .filter((p) => p.id);
}

// —— 连接自检探活（QQ 音乐 / 咪咕音乐）——
// 二者在本系统里只作为「歌单来源」（单曲直链统一走 Solara），故探活直接复用它俩
// 真实使用的歌单搜索接口：能返回 ≥1 条歌单才算通，0 条说明接口变更 / 被风控。
export async function probeQQ() {
  const t0 = Date.now();
  try {
    const list = await qqSearchPlaylists('周杰伦', 1);
    const ms = Date.now() - t0;
    if (list.length > 0) return { ok: true, ms, sample: list.length, error: null };
    return { ok: false, ms, sample: 0, error: '请求已到达上游但返回 0 条歌单（可能接口变更 / 被风控）' };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, error: friendlySearchError(e) };
  }
}

export async function probeMigu() {
  const t0 = Date.now();
  try {
    const list = await miguSearchPlaylists('周杰伦', 1);
    const ms = Date.now() - t0;
    if (list.length > 0) return { ok: true, ms, sample: list.length, error: null };
    return { ok: false, ms, sample: 0, error: '请求已到达上游但返回 0 条歌单（可能接口变更 / 被风控）' };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, error: friendlySearchError(e) };
  }
}

// 把底层网络/超时错误转成用户能看懂的简短原因（避免只显示 "fetch failed"）。
function friendlySearchError(e) {
  const msg = String((e && e.message) || e || '');
  const cause = e && e.cause && (e.cause.code || e.cause.message);
  const all = `${msg} ${cause || ''}`;
  if (/abort|timeout|timed out/i.test(all)) return '请求超时';
  if (/ssl|tls|econnreset|econnrefused|socket|fetch failed|network/i.test(all)) return '网络连接失败';
  if (/HTTP \d+/.test(msg)) return msg;
  return msg ? msg.slice(0, 60) : '请求失败';
}

// sources：可选，指定只搜哪些平台的歌单（如 ['qq','migu']）。
// 缺省（null/undefined）仍跑全部，保持向后兼容（如分享链接导入等其它调用方）。
// 注意：网易云的歌单由 index.js 的 netease 直连搜索统一负责，这里只在 sources 显式包含
// 'netease' 时才重复补一次（去重由上层 dedupeById 兜底），避免与单曲搜索重复触发。
// 返回 { items, status }：status 为逐源结果（ok / count / error），供 /api/search 告知
// 「某个已勾选的源其实失败了」，而不是让它静默表现为 0 条结果。
export async function searchPlaylistsDetailed(keywords, limit = 60, sources = null) {
  const defs = [];
  if (!sources || sources.includes('netease')) defs.push({ id: 'netease', fn: neteaseSearchPlaylists });
  if (!sources || sources.includes('qq')) defs.push({ id: 'qq', fn: qqSearchPlaylists });
  if (!sources || sources.includes('kugou')) defs.push({ id: 'kugou', fn: kgSearchPlaylists });
  if (!sources || sources.includes('migu')) defs.push({ id: 'migu', fn: miguSearchPlaylists });
  if (!defs.length) return { items: [], status: [] };
  const settled = await Promise.allSettled(defs.map((d) => d.fn(keywords, limit)));
  const out = [];
  const status = [];
  settled.forEach((s, i) => {
    const id = defs[i].id;
    if (s.status === 'fulfilled' && Array.isArray(s.value)) {
      out.push(...s.value);
      status.push({ id, ok: true, count: s.value.length });
    } else {
      const err = s.status === 'rejected' ? friendlySearchError(s.reason) : '返回数据异常';
      console.error(`[search] 歌单源 ${id} 失败:`, err, s.status === 'rejected' ? s.reason : '');
      status.push({ id, ok: false, count: 0, error: err });
    }
  });
  return { items: dedupePlaylistById(out), status };
}

export async function searchPlaylists(keywords, limit = 60, sources = null) {
  const { items } = await searchPlaylistsDetailed(keywords, limit, sources);
  return items;
}

// 由「平台 + 歌单 id」合成对应的分享地址，便于复用 importPlaylist 的解析链路。
export function synthesizePlaylistUrl(platform, id) {
  switch (String(platform)) {
    case 'netease': return `https://music.163.com/playlist?id=${id}`;
    case 'qq': return `https://y.qq.com/n/ryqq/playlist/${id}.html`;
    case 'kugou': return `https://www.kugou.com/songlist/${id}.html`;
    case 'migu': return `https://music.migu.cn/v3/music/playlist/${id}`;
    case 'qishui': return String(id);
    default: return String(id);
  }
}

// —— 解析器路由表 ——
const PARSERS = {
  netease: parseNetease,
  qishui: parseQishui,
  qq: parseQQ,
  kugou: parseKugou,
  migu: parseMigu,
};

async function resolveFlacTracks(tracks, fromPlatform, limit = 80, deadlineMs = 20000, pref = 'flac') {
  const pool = tracks.slice(0, limit);
  const out = new Array(pool.length);
  const prefNorm = normalizePref(pref);
  // 整体截止：详情解析是重活（80 首逐首取直链，本地可达 20s+）。在受限网络 / 外网反代
  // 场景下极易超过网关超时 → 前端请求失败 → 抽屉整片空白。这里设整体 deadline，
  // 到点即停，未及解析的曲目保留为「待解析」条目（前端点击播放 / 下载时再按需解析），
  // 截止 + 尾部在飞请求，总时长约 22s（上游 2026-12 起单次取链 11~17s，
  // 原 6s 窗口会导致「整表全灰」；但也不能超过 NAS 反代的 ~25s 阈值，
  // 否则歌单抽屉会空白。未及解析的曲目仍可点播放按需解析。
  const deadline = Date.now() + deadlineMs;
  // 记录「真正尝试过解析」的曲目，用于区分「待解析」（被 deadline 截断）
  // 与「已尝试但确认无源」（上游限流 / 曲库未收录）。
  const attempted = new Set();

  // 单首解析：返回 {id,size,format,br,flac,provider}（或 null）。
  // 说明（2026-12-17）：这里不再先做「网易云批量直链预筛」。预筛依据网易云官方接口，
  // 会把 VIP / 需登录曲目判成「无直链」并改走 resolveByName 按名回查（先搜索再取链，
  // 慢且容易错配），但实测这些曲目用 id 直接交给统一取链层，Solara / 320K 备用源大多能取到。
  // 现在：有网易云 id 就按 id 走统一取链层，取不到再按名回查兜底。
  async function resolveOne(t) {
    try {
      if (t.id && t.platform === 'netease') {
        // 走统一取链层（按偏好 Solara FLAC / 标准音质 MP3；Solara 挂了自动降级）。
        // deferTransient：无损优先档若只是「暂时取不到」（限流/超时），不让统一层
        // 直接降级 MP3 —— 那正是"明明有 FLAC 却显示 MP3"的根因。此处返回 null 留作
        // 待解析，由前端后台队列单发低并发重试（单发不易触发限流，实测能拿到 FLAC）。
        const res = await resolveSongUrl(String(t.id), 'netease', {
          pref: prefNorm,
          duration: t.duration ? t.duration / 1000 : null,
          timeoutMs: prefNorm === 'mp3' ? 8000 : 15000,
          deferTransient: true,
        });
        const info = res.info;
        if (info && info.url) {
          return {
            id: String(t.id),
            size: info.size ?? null,
            format: info.format || 'MP3',
            br: info.br ?? null,
            flac: info.format === 'FLAC',
            provider: info.provider,
            degraded: !!res.degraded,
          };
        }
        // 无损优先，但统一层判定为「暂时取不到 / 上游故障」而非「真没源」：
        // 不再按名回查（限流期内按名回查只会更慢、更易再次撞限流），直接留作待解析。
        if (res.verdict === 'pending' || res.verdict === 'down') return null;
        // 标准音质优先：备用源 miss 不代表这首歌没音源（Solara 可能还有 FLAC），
        // 不再做按名回查（慢且同样只走 mp3），留作「待解析」，用户点击时再按完整链路
        // （mp3 → Solara 兜底）按需解析。
        if (prefNorm === 'mp3') return null;
        // 无损优先且确认是 miss（真没源）：按「歌名 + 歌手」回查一次兜底，
        // 绝不返回预筛里的网易云直连 MP3 —— 那对无版权歌曲只是 30 秒试听片段。
        const alt = await resolveByName(t.title, t.artist, 'flac');
        if (alt && alt.id) return alt;
      }
      // 无 id（如汽水歌单只有歌名）：按「歌名 + 歌手」回查。
      const r = await resolveByName(t.title, t.artist, prefNorm);
      if (r && r.id) return r;
    } catch {
      /* 交给上层重试 */
    }
    return null;
  }

  function hit(t, r) {
    return {
      id: r.id,
      platform: 'solara',
      src: 'netease',
      title: t.title,
      artist: t.artist,
      album: t.album,
      duration: t.duration,
      cover: t.cover,
      size: r.size,
      format: r.format || 'MP3',
      br: r.br,
      flac: !!r.flac,
      provider: r.provider,
      // 期望无损却只拿到 MP3（Solara 无该曲 FLAC，或 Solara 挂了自动降级到标准音质）→ 标记降级。
      degraded: r.degraded || (r.format === 'MP3' && prefNorm === 'flac') ? true : undefined,
      resolved: true,
      fromPlatform,
    };
  }

  // 无损优先档：本批若命中过限流，降级 MP3 的结果不可信——很可能本该是 FLAC，
  // 只是被限流误判成"没无损"（2026-12-17 实测：5 首 MP3 其实全都有 FLAC）。
  // 这种情况不固化为最终结果，留作待解析交给前端后台队列单发低并发重试。
  // 用户自选「标准音质(mp3)」档不受影响——MP3 就是用户要的档位，不是降级。
  function untrustworthyDowngrade(r) {
    return !!(r && prefNorm === 'flac' && r.format === 'MP3' && isSolaraRateLimitedRecent());
  }

  // 解析阶段（第一阶段并发 + 第二阶段补漏）与「硬截止」赛跑：
  // 即便到点时仍有请求在飞，也立即收手返回，保证详情总时长有明确上界，
  // 不会因个别慢请求（网易云接口硬超时 10s）把外网反代拖超时。
  const parseStage = (async () => {
    // 第一阶段：适度并发批量解析。
    // 并发过高会被上游（Solara 跳板）限流，反而导致「整表全灰」，
    // 因此这里用 6 路；漏掉的部分交给第二阶段补。
    let idx = 0;
    // 实测（2026-12-16）：12 路并发时 Solara 只能成 6 首，且大量请求拖到超时；
    // 6 路并发时单首成功率明显更高。
    // 实测（2026-12-17）：Solara 上游 Cloudflare 会对突发请求限流（返回 error code: 1015）；
    // 限流识别与让路重试已在 solara.js 内处理（不计硬故障、短让路窗口），并发维持 6 路。
    // 标准音质（mp3 备用源）单次仅 ~0.7s 且实测 12 路并发不限流，故放宽到 8 路。
    const CONC = prefNorm === 'mp3' ? 8 : 6;
    async function runner() {
      while (idx < pool.length) {
        if (Date.now() > deadline) return; // 到点停止，剩余留作「待解析」
        const cur = idx++;
        const r = await resolveOne(pool[cur]);
        attempted.add(pool[cur]); // 标记「已完成尝试」，用于区分待解析 / 确认无源
        // 限流期降级出来的 MP3 不固化：留作待解析（out 保持空 → 收尾按 pending 处理），
        // 让后台队列稍后单发重取 FLAC。
        if (r && !untrustworthyDowngrade(r)) out[cur] = hit(pool[cur], r);
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONC, pool.length || 1) }, () => runner()));

    // 第二阶段：对第一阶段未命中的曲目，低并发（2 路）+ 退避重试一次。
    // 上游偶发抖动/限流时，这一步能把「整表全灰」救回成「个别失败」。
    const failed = [];
    // 只重试「已完成尝试但未命中」的（真正失败）；未及尝试的不在此列。
    for (let i = 0; i < pool.length; i++) if (!out[i] && attempted.has(pool[i])) failed.push(i);
    if (failed.length && Date.now() < deadline) {
      let fi = 0;
      async function retryRunner() {
        while (fi < failed.length) {
          if (Date.now() > deadline) return;
          const cur = failed[fi++];
          await new Promise((r) => setTimeout(r, 150 + Math.floor(Math.random() * 200)));
          const r = await resolveOne(pool[cur]);
          attempted.add(pool[cur]);
          if (r && !untrustworthyDowngrade(r)) out[cur] = hit(pool[cur], r);
        }
      }
      await Promise.all(Array.from({ length: Math.min(2, failed.length) }, () => retryRunner()));
    }
  })();

  // 硬截止：给在飞请求一点收尾余量（+1.5s），到点无论解析进度如何都返回。
  await Promise.race([
    parseStage,
    new Promise((resolve) => setTimeout(resolve, deadlineMs + 1500)),
  ]);

  // 仍未解析：保留条目避免列表无声变空，并区分三种情况——
  //   · pending（未及解析，被 deadline 截断）：前端可点击按需解析；
  //   · 已尝试但确认无源（上游限流 / 曲库确实未收录）：提示可「重新解析」；
  //   · 上游整体故障：整表都没解析出来是服务挂了，绝不能标成「暂无音源」——
  //     否则 160 首歌会一起变成「无版权」，用户会误以为曲库全废（2026-12-16 实测）。
  const upstreamDown = isSolaraLikelyDown() || isSolaraHardDown();
  // 本批如果碰到过 Solara 的 Cloudflare 限流（error code: 1015），miss 结果不可信：
  // 实测被限流的歌等十几秒后单发就能拿到 FLAC，不能标成「暂无音源」，留作待解析。
  const rateLimited = isSolaraRateLimitedRecent(30000);
  for (let i = 0; i < pool.length; i++) {
    if (out[i]) continue;
    const t = pool[i];
    // 标准音质优先时，批量阶段 mp3 源 miss 不判定为「无音源」（Solara 可能有），
    // 统一留作待解析，点击时再按完整链路（mp3 → Solara）兜底；避免把可播曲目显示成「暂无音源」。
    const pending = !attempted.has(t) || prefNorm === 'mp3' || rateLimited;
    out[i] = {
      id: String(t.id || `t${i}`),
      platform: 'solara',
      src: 'netease',
      title: t.title,
      artist: t.artist,
      album: t.album,
      duration: t.duration,
      cover: t.cover,
      size: null,
      format: null,
      br: null,
      flac: false,
      resolved: false,
      pending: pending || upstreamDown,
      // 已尝试但无完整音源（限流 / 未收录 / 仅截断片段）：标记 resolveFailed，
      // 前端据此渲染「暂无音源」并提供单首「重新解析」入口；待解析(pending)未确认，不标记。
      // 上游整体故障时**一律不标记**：此时没解析出来与这首歌无关，标了就是误导。
      resolveFailed: !pending && !upstreamDown,
      resolveError: upstreamDown ? 'upstream' : undefined,
      reason: upstreamDown
        ? '音源服务暂时不可用（上游故障），曲目本身没问题，恢复后点「重试」'
        : pending
        ? '待解析（点击播放 / 下载时再取音源）'
        : '上游音源暂时不可用（限流 / 未收录 / 仅截断片段），可点「重新解析」',
      fromPlatform,
    };
  }

  return out.filter(Boolean);
}

async function importPlaylist(rawUrl, pref = 'flac') {
  let u = rawUrl.trim();
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  const platform = detectPlatformByUrl(u);
  if (platform === 'unknown') {
    throw new Error('无法识别该链接所属平台（目前支持网易云、汽水、QQ、酷狗、咪咕等）。');
  }
  const parser = PARSERS[platform];
  if (!parser) throw new Error(`暂不支持解析 ${platform} 平台的歌单。`);
  const parsed = await parser(u);
  // 歌单曲目通常几十到数百首，详情阶段仍受 6s 截止约束（避免外网反代超时），
  // 超过截止未解析的曲目标记为「待解析」，点击播放 / 下载时再按需补解析，
  // 故这里把上限放宽到 500，让整张歌单都可见、可下载，而不被静默截断
  // （待解析条目不产生额外请求，详情耗时与数量无关）。
  const songs = await resolveFlacTracks(parsed.tracks, parsed.platform, PLAYLIST_TRACK_LIMIT, 20000, pref);
  const resolvedCount = songs.filter((s) => s.resolved).length;
  const flacCount = songs.filter((s) => s.flac).length;
  const mp3Count = songs.filter((s) => s.format && !s.flac).length;
  const pendingCount = songs.filter((s) => s.pending).length;
  const noSrcCount = songs.filter((s) => !s.format && !s.pending).length;
  return {
    id: u,
    platform: parsed.platform,
    name: parsed.name || '歌单',
    cover: parsed.cover || '',
    owner: parsed.owner || '—',
    count: parsed.count || parsed.tracks.length,
    resolvedCount,
    flacCount,
    mp3Count,
    pendingCount,
    noSrcCount,
    totalCount: parsed.tracks.length,
    songs,
  };
}

// 数量上限：控制单次解析耗时（歌手热门曲目可达上百首）
const ARTIST_TRACK_LIMIT = 100;
const ALBUM_TRACK_LIMIT = 100;
// 歌单：放宽到 500，超出部分在详情阶段标记为「待解析」、下载时按需补解析，
// 避免大歌单被静默截断（详情整体仍有 6s 截止保护，不会拖爆外网反代；
// 待解析条目只占列表位置，不产生额外上游请求，故放宽不增加详情耗时）。
const PLAYLIST_TRACK_LIMIT = 500;

// —— 歌手 / 专辑详情：拉取该歌手/专辑的曲目，再统一解析为 FLAC ——
// 平台路由：目前歌手/专辑由网易云提供（搜索即网易云来源），其余平台暂返回空。
async function rawArtistSongs(platform, id) {
  // Solara 本身没有歌手/专辑曲目接口（见 solara.js 顶部注释：这两类委托 netease 适配器完成），
  // 其搜索结果里的歌手 id 就是网易云 id，只是被 remapPlatform 贴上了 'solara' 标签。
  // 若这里只认 'netease'，则点击歌手时 platform=solara 会直接落到 return [] —— 列表恒为空。
  // 因此 netease / solara 一律走网易云直连取曲目。
  return neteaseAdapter.artistSongs(id);
}
async function rawAlbumSongs(platform, id) {
  // 同 rawArtistSongs：专辑曲目也委托 netease，id 即网易云专辑 id。
  return neteaseAdapter.albumSongs(id);
}

export async function getArtistSongs(platform, id, fallbackName = '', pref = 'flac') {
  const raw = await rawArtistSongs(platform, id);
  // 热门曲目常达上百首，全部解析会让用户等几十秒；这里取前 ARTIST_TRACK_LIMIT 首，
  // 并让 count 与实际解析数量一致（否则会出现「共 100 首」但列表只有 80 条）。
  const pool = raw.slice(0, ARTIST_TRACK_LIMIT);
  const songs = await resolveFlacTracks(pool, platform, ARTIST_TRACK_LIMIT, 20000, pref);
  return summarize(fallbackName, songs, raw.length, '热门');
}

// 汇总统计：FLAC / MP3 / 暂无音源 分开呈现（此前只算 FLAC，会低估可用曲目）
function summarize(name, songs, totalRaw, prefix = '共') {
  const flacCount = songs.filter((s) => s.flac).length;
  const mp3Count = songs.filter((s) => s.format && !s.flac).length;
  const pendingCount = songs.filter((s) => s.pending).length;
  const noSrcCount = songs.filter((s) => !s.format && !s.pending).length;
  const upstreamDown = songs.some((s) => s.resolveError === 'upstream');
  const tail = upstreamDown
    ? `· 音源服务暂时不可用，${songs.length - flacCount - mp3Count} 首待恢复后重试`
    : `· 待解析 ${pendingCount} · 暂无音源 ${noSrcCount}`;
  return {
    name: name || '',
    cover: '',
    subtitle: `${prefix} ${songs.length} 首 · FLAC ${flacCount} · MP3 ${mp3Count} ${tail}`,
    count: songs.length,
    resolvedCount: songs.filter((s) => s.resolved).length,
    flacCount,
    mp3Count,
    pendingCount,
    noSrcCount,
    totalCount: totalRaw,
    songs,
  };
}

export async function getAlbumSongs(platform, id, fallbackName = '', pref = 'flac') {
  const raw = await rawAlbumSongs(platform, id);
  const pool = raw.slice(0, ALBUM_TRACK_LIMIT);
  const songs = await resolveFlacTracks(pool, platform, ALBUM_TRACK_LIMIT, 20000, pref);
  return summarize(fallbackName, songs, raw.length, '共');
}

export const playlistImport = {
  detectPlatformByUrl, isPlaylistUrl, importPlaylist, searchPlaylists, synthesizePlaylistUrl,
  getArtistSongs, getAlbumSongs,
};
export default playlistImport;
