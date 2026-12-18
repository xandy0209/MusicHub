// Solara 跳板适配器
// ───────────────────────────────────────────────────────────────────────────
// 用 Solara 使用的免费曲库聚合 API（music-api.gdstudio.xyz）作为“跳板”，
// 实现「全网单曲搜索 + 完整直链（免登录）」，并复用网易云适配器补全
// 歌单 / 歌手 / 专辑搜索与歌单详情（其曲目统一走 Solara 的 netease 完整直链）。
//
// 实测能力边界（2026-09-27）：
//   types=search  : 支持 source=netease / joox / bilibili
//                  返回 id / name / artist[] / album / pic_id / url_id / source
//   types=url     : source=netease 返回完整音轨（br 可达 900+ kbps，非 30s 试听）；
//                  joox/bilibili 对 netease id 返回空 —— 故直链统一用 netease 源
//   types=pic     : source=netease&id=<pic_id> 返回封面 URL
//   ❌ 不支持 types=playlist / artist / album —— 这三类委托给 netease 适配器
//
// 设计取舍：Solara 单曲搜索跨 3 源做广度，去重时优先 netease；对 joox/bilibili
// 独有曲目尽力回查 netease id，使其播放/下载也能命中完整直链。

import fs from 'node:fs';
import path from 'node:path';
import { neteaseAdapter } from './netease.js';
import { mp3Resolve } from './mp3.js';
import { getSourcesConfig, CONFIG_PATH } from '../sources-config.js';

// 对齐 Solara 2.0：接口基址可配置（环境变量 SOLARA_API_BASE / config/sources.json 的 solara.base），
// 可指向自建/反代节点（其 /proxy 同样接受 ?types=... 参数），默认仍用公共 GD 音乐台。
// 每次取用时读取配置：改配置文件即热生效，不用重启。
export function solaraBase() {
  const cfg = getSourcesConfig();
  const fromCfg = (cfg && cfg.solara && cfg.solara.base) || '';
  return (process.env.SOLARA_API_BASE || fromCfg || 'https://music-api.gdstudio.xyz/api.php').replace(/\/+$/, '');
}
export function solaraEnabled() {
  const cfg = getSourcesConfig();
  return !(cfg && cfg.solara && cfg.solara.enabled === false);
}

// —— Solara 跳板可用性缓存（熔断） ──────────────────────────────────────
// 该跳板是第三方公共服务，稳定性不可控（偶发超时 / 被墙 / 限流）。跳板不可用时
// 直接跳过 Solara、走网易云直连兜底（MP3），避免每次播放/解析都白等超时。
//
// ⚠️ 熔断必须「容忍偶发抖动」：NAS 侧链路较慢（实测单次搜索 3~5s，取直链同量级），
// 单次超时并不罕见。若「一次失败即熔断 5 分钟」，就会出现「某首歌超时 → 之后 5 分钟
// 全部降级 MP3 且顶部弹降级横幅」的假故障（2026-10-07 实测）。故改为：
//   · 连续失败达 SOLARA_FAIL_THRESHOLD 次才熔断（单次抖动不熔断）；
//   · 任一次成功立即清零（快速恢复）；
//   · 熔断窗口仅 60s，过期自动重试，不再长时间锁死。
let solaraFailCount = 0;
let solaraFailStamp = 0;
// 上游 2026-12 起明显变慢（实测单次取链 11~17s），且会间歇吐 503。
// 请求级失败不再自动熔断，只有深探活确认不可达才短路；窗口仍保持较短。
const SOLARA_FAIL_THRESHOLD = 5;   // 深探活判定时使用的阈值标记
const SOLARA_DOWN_TTL = 15 * 1000; // 熔断后仅 15s 即自动重试，快速自愈

// —— 「上游硬故障」识别（区别于「这首歌确实没音源」） ——
// 必须分开的两个事实：
//   · 200 但 url 为空  → 这首歌确实没有可播直链（版权/需登录），是真实结论；
//   · HTTP 5xx / 网络不可达 / 非 JSON → 上游服务挂了，与这首歌无关。
// 二者若都按「暂无音源」呈现，用户会以为整屏歌都没版权（2026-12-16 实测：
// 上游 Cloudflare 521，20 首里 15 首被判「暂无音源」，实际一首都不该这么算）。
// 判定用「快失败」而非单次失败：上游变慢时超时（10s+）不触发；
// 只有 5s 内就 5xx/断连，才是真的挂了。达阈值即熔断，任一次成功立即清零。
const HARD_FAIL_FAST_MS = 5000;
// 阈值取 2：用户点击一次会带 retries:1（共 2 次尝试），两次都「快失败」即判定上游挂了。
// 若取 3，则第一次点击仍会先误报一条「暂无音源」——正是要消除的那个错。
// 误判代价可控：熔断仅 15s，到期自动半探活，任一次成功立即清零。
const HARD_FAIL_THRESHOLD = 2;
let hardFailCount = 0;
function noteHardFailure() {
  hardFailCount += 1;
  // 已熔断期间继续失败 → 刷新时间戳，避免每 15s 反复去打一个明知挂掉的上游。
  if (hardFailCount >= HARD_FAIL_THRESHOLD) solaraFailStamp = Date.now();
}
// 供接口层判断「本次失败该报 503 还是 404」。
export function isSolaraHardDown() {
  return hardFailCount >= HARD_FAIL_THRESHOLD;
}

// —— 直链短缓存 ——
// Solara 返回的 URL 本身带时效（约 20~30 分钟），缓存新鲜期放宽到 20 分钟
// （跳板有 IP 限流，少请求一次是一次；过期由播放代理的失效重取兜底）。
// 作用：① 同一首歌反复播放/下载不再重打慢接口；② 上游突然 503 时，
// 刚解析过的歌仍可用缓存直链播放，而不是整站瞬间「暂无音源」。
const URL_CACHE_TTL = 20 * 60 * 1000;
const URL_CACHE_STALE = 30 * 60 * 1000; // 上游故障时最多容忍 30 分钟的旧链接
const urlCache = new Map(); // key: `${source}:${id}` → { info, at }
// 同曲解析去重：key 相同则复用同一个 Promise（预热队列与用户点击常撞同一首）。
const inflightSongs = new Map(); // key: `${source}:${id}` → { promise, byUser }

// —— 搜索短缓存（对齐 Solara 2.0 的智能缓存策略）——
// 上游 2.0 明确做了「只缓存有效搜索结果、空结果/错误不缓存、故障时可回源旧值」。
// 本项目同样处理：30 分钟内同关键词直接命中（曲库榜单变化很慢，没必要反复搜）；
// 上游 503/521 时最多回退 6 小时内的旧结果。
// 注意：只缓存 types=search，直链有独立缓存（时效更短）。
const SEARCH_CACHE_TTL = 30 * 60 * 1000;
const SEARCH_CACHE_STALE = 6 * 60 * 60 * 1000;
const searchCache = new Map(); // key: 归一化查询串 → { data, at }
// key 归一化：大小写 / 全半角 / 首尾与多余空白差异都视为同一查询，提高缓存命中。
function searchCacheKey(params) {
  const u = new URLSearchParams();
  Object.keys(params)
    .sort()
    .forEach((k) => {
      if (params[k] != null && params[k] !== '') {
        let v = String(params[k]);
        if (k === 'name') v = v.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
        u.set(k, v);
      }
    });
  return u.toString();
}

// —— 缓存持久化 ——
// 搜索/直链缓存落盘到配置文件同目录（docker 里 ./config 是挂载卷），重启/更新镜像后仍可用，
// 进一步减少向跳板要数据的次数。只持久化仍在有效期内的条目；写盘失败静默忽略（缓存只是优化）。
const CACHE_FILE =
  process.env.SOLARA_CACHE_FILE || path.join(path.dirname(CONFIG_PATH), 'solara-cache.json');
const PERSIST_DEBOUNCE_MS = 4000;
let persistTimer = null;

function persistCacheNow() {
  try {
    const now = Date.now();
    const search = [];
    for (const [k, v] of searchCache) {
      if (v && v.data && now - v.at < SEARCH_CACHE_STALE) search.push([k, v]);
    }
    const url = [];
    for (const [k, v] of urlCache) {
      if (v && v.info && now - v.at < URL_CACHE_STALE) url.push([k, v]);
    }
    const payload = JSON.stringify({
      v: 1,
      savedAt: now,
      // 只取最近的一部分，避免文件无限膨胀
      search: search.slice(-200),
      url: url.slice(-2000),
    });
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    const tmp = `${CACHE_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, CACHE_FILE);
  } catch {
    /* 写盘失败不影响服务 */
  }
}

function schedulePersist() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistCacheNow();
  }, PERSIST_DEBOUNCE_MS);
  if (persistTimer.unref) persistTimer.unref();
}

function loadPersistedCache() {
  try {
    if (!fs.existsSync(CACHE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    const now = Date.now();
    for (const pair of Array.isArray(raw.search) ? raw.search : []) {
      const [k, v] = pair || [];
      if (k && v && v.data && typeof v.at === 'number' && now - v.at < SEARCH_CACHE_STALE) {
        searchCache.set(k, v);
      }
    }
    for (const pair of Array.isArray(raw.url) ? raw.url : []) {
      const [k, v] = pair || [];
      if (k && v && v.info && typeof v.at === 'number' && now - v.at < URL_CACHE_STALE) {
        urlCache.set(k, v);
      }
    }
  } catch {
    /* 文件缺失/损坏：从空缓存开始 */
  }
}
loadPersistedCache();
// 进程退出前把还没来得及落盘的缓存刷一次（同步写，避免丢失最后一次结果）
process.once('exit', () => {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
    persistCacheNow();
  }
});

export function isSolaraLikelyDown() {
  return solaraFailStamp > 0 && Date.now() - solaraFailStamp < SOLARA_DOWN_TTL;
}
function noteSolaraSuccess() {
  solaraFailCount = 0;
  solaraFailStamp = 0;
  hardFailCount = 0;
}
function noteSolaraFailure() {
  // 只累计用于诊断，**不再自动打开全局熔断**。
  // 原因（2026-12-16 实测）：上游变慢后，一次歌单解析的前 5 个请求就可能
  // 全部超过 15s → 触发熔断 → 后面 160 多首在毫秒内被判「无源」，
  // 形成「一首都没解析出来」的假故障。请求级失败应由各自超时/重试处理，
  // 只有深探活明确判定不可达（markSolaraUnreachable）才值得全局短路。
  solaraFailCount += 1;
  // 记下「暂时取不到」的时刻：与真 miss 区分，避免无损优先档误降级成 MP3。
  // 限流/超时/断连/5xx/非 JSON 都经过这里；真 miss（合法 JSON 但 url 空）不会调用本函数。
  solaraTransientAt = Date.now();
}
// 外部显式判定的「确不可用」（如深探活失败）：立即熔断。
export function markSolaraUnreachable() {
  solaraFailCount = SOLARA_FAIL_THRESHOLD;
  solaraFailStamp = Date.now();
}

// —— 请求工具（带超时，不重试） ───────────────────────────────────────────
// 注：Solara 上游限流时，重试只会把「单次阻塞」翻倍放大（最坏 15s×2=30s/请求），
// 对可用性毫无帮助。故改为「单次短超时、不重试」，快速失败交由上层降级/兜底。
function solaraUrl(params) {
  const u = new URL(solaraBase());
  for (const [k, v] of Object.entries(params)) {
    if (v != null && v !== '') u.searchParams.set(k, String(v));
  }
  return u.toString();
}

// Cloudflare 限流特征：HTTP 200 + 纯文本「error code: 1015」。
// 这是「请求太密」而非上游故障/这首歌没源，不能计成硬故障（否则触发全局熔断）。
const SOLARA_RATE_LIMIT_RE = /^\s*error code:\s*1015\b/i;
// 命中限流后让并发请求先让路一小段再重试（实测限流窗口很短，让路后很快恢复）。
let solaraRateLimitedUntil = 0;
// 最近一次命中限流的时间：供批量解析判断「本批的 miss 不可信」——限流导致的 miss
// 不能当成「这首歌没音源」，应留作待解析（稍后重试/点击即可拿到）。
let solaraRateLimitedAt = 0;
export function isSolaraRateLimitedRecent(ms = 30000) {
  return solaraRateLimitedAt > 0 && Date.now() - solaraRateLimitedAt < ms;
}

// —— 「暂时取不到」标记（限流 / 超时 / 上游抖动 / 非 JSON） ——
// 与「这首歌确实没源」严格区分：200+合法 JSON 但 url 为空才是真 miss（不调用
// noteSolaraFailure）；而限流/超时/断连/5xx/非 JSON 都走 noteSolaraFailure，
// 这些情况只能说明「此刻拿不到」，不能推断「这首歌没有无损」。
// 供统一取链层（resolve-url.js）判定：无损优先档遇到暂时取不到时不要降级成 MP3，
// 而是留作待解析，交给后台低并发队列稍后单发重试（实测隔几秒单发就能拿到 FLAC）。
let solaraTransientAt = 0;
export function isSolaraTransientRecent(ms = 20000) {
  return solaraTransientAt > 0 && Date.now() - solaraTransientAt < ms;
}

// —— 统一出口限速（滑动窗口 + 优先级队列）——
// 实测 music-api.gdstudio.xyz 对同一 IP 约「4 次请求 / 6 秒窗口」放行，超出返回
// 429 / `error code: 1015` 并封锁约 6 秒。与其「撞了再退避」，不如所有出口请求
// （搜索、取链、探活、批量导入、预热）都先来取一个名额：
//   · 任意 SOLARA_RATE_WINDOW_MS 内最多发出 SOLARA_RATE_MAX 个请求（默认 3/6s，留余量）；
//   · 用户点击（priority 0）插队，后台预热/批量/自检（priority 1）让路；
//   · 一旦仍被限流，全局冷却 SOLARA_RATE_WINDOW_MS，所有请求一起等它过去。
const SOLARA_RATE_MAX = Math.max(1, Number(process.env.SOLARA_RATE_MAX || 3));
const SOLARA_RATE_WINDOW_MS = Math.max(1000, Number(process.env.SOLARA_RATE_WINDOW_MS || 6000));
const solaraSentAt = []; // 最近已放行的请求时间戳（升序）
const solaraWaitQueue = []; // { priority, seq, resolve }
let solaraWaitSeq = 0;
let solaraSlotTimer = null;

function pruneSolaraSent(now) {
  const cutoff = now - SOLARA_RATE_WINDOW_MS;
  while (solaraSentAt.length && solaraSentAt[0] <= cutoff) solaraSentAt.shift();
}

function pumpSolaraSlots() {
  if (solaraSlotTimer) {
    clearTimeout(solaraSlotTimer);
    solaraSlotTimer = null;
  }
  const now = Date.now();
  pruneSolaraSent(now);
  // 被上游 429 后的全局冷却：所有请求一起等到冷却结束再放行
  const cooldown = solaraRateLimitedUntil - now;
  if (cooldown > 0) {
    solaraSlotTimer = setTimeout(pumpSolaraSlots, cooldown + 20);
    return;
  }
  while (solaraWaitQueue.length && solaraSentAt.length < SOLARA_RATE_MAX) {
    // 优先级数值小者优先（0=用户），同级先来先走
    let best = 0;
    for (let i = 1; i < solaraWaitQueue.length; i++) {
      const a = solaraWaitQueue[i];
      const b = solaraWaitQueue[best];
      if (a.priority < b.priority || (a.priority === b.priority && a.seq < b.seq)) best = i;
    }
    const item = solaraWaitQueue.splice(best, 1)[0];
    solaraSentAt.push(Date.now());
    item.resolve();
  }
  if (solaraWaitQueue.length) {
    const waitMs = solaraSentAt.length
      ? solaraSentAt[0] + SOLARA_RATE_WINDOW_MS - Date.now() + 20
      : 20;
    solaraSlotTimer = setTimeout(pumpSolaraSlots, Math.max(20, waitMs));
  }
}

export function acquireSolaraSlot(priority = 0) {
  const now = Date.now();
  pruneSolaraSent(now);
  // 快路径：无排队、不在冷却、当前窗口还有名额
  if (
    solaraWaitQueue.length === 0 &&
    solaraRateLimitedUntil <= now &&
    solaraSentAt.length < SOLARA_RATE_MAX
  ) {
    solaraSentAt.push(now);
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    solaraWaitQueue.push({ priority: Number(priority) || 0, seq: solaraWaitSeq++, resolve });
    pumpSolaraSlots();
  });
}

export function solaraQueueStats() {
  return {
    max: SOLARA_RATE_MAX,
    windowMs: SOLARA_RATE_WINDOW_MS,
    inWindow: solaraSentAt.length,
    waiting: solaraWaitQueue.length,
    cooldownMs: Math.max(0, solaraRateLimitedUntil - Date.now()),
  };
}

export function isSolaraRateLimited() {
  return solaraRateLimitedUntil > Date.now();
}

// 供同域的其他适配器（如汽水走同一跳板按名回查）在收到 429 时统一触发全局冷却，
// 并让排队中的请求一起等待窗口结束。
export function markSolaraRateLimited(ms = SOLARA_RATE_WINDOW_MS) {
  const wait = Number(ms);
  solaraRateLimitedUntil = Date.now() + (Number.isFinite(wait) && wait > 0 ? wait : SOLARA_RATE_WINDOW_MS);
  solaraRateLimitedAt = Date.now();
}

async function solaraGet(params, timeoutMs = 6000, opts = {}) {
  const isSearch = params.types === 'search';
  const key = isSearch ? searchCacheKey(params) : null;
  const cached = key ? searchCache.get(key) : null;
  const cacheAge = cached ? Date.now() - cached.at : Infinity;
  // 新鲜缓存直接返回，省掉一次 11~17s 的上游请求。
  if (cached && cacheAge < SEARCH_CACHE_TTL) return cached.data;

  // 统一出口限速：取名额（用户点击 0 / 后台 1）。命中过限流时这里会自动等冷却结束。
  await acquireSolaraSlot(opts.priority ?? 0);

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;
  try {
    const r = await fetch(solaraUrl(params), {
      // 与 Solara 2.0 的代理保持一致：Meting UA，部分节点对浏览器 UA 更敏感。
      headers: { 'User-Agent': 'Meting/1.5.0', Accept: 'application/json' },
      signal: ctrl.signal,
    });
    const text = await r.text();
    // Cloudflare 限流：200 + 纯文本。只记诊断，不累计硬故障，并设短让路窗口。
    if (r.status === 429 || SOLARA_RATE_LIMIT_RE.test(text)) {
      noteSolaraFailure();
      // 命中限流：全局冷却一个完整窗口（实测封锁约 6s），让所有排队请求一起等
      solaraRateLimitedUntil = Date.now() + SOLARA_RATE_WINDOW_MS;
      solaraRateLimitedAt = Date.now();
      if (cached && cacheAge < SEARCH_CACHE_STALE) return cached.data;
      return null;
    }
    if (!r.ok) {
      noteSolaraFailure();
      // 5xx 且「快失败」= 上游真挂了（如 Cloudflare 521），不是这首歌没版权。
      if (r.status >= 500 && elapsed() < HARD_FAIL_FAST_MS) noteHardFailure();
      if (cached && cacheAge < SEARCH_CACHE_STALE) return cached.data;
      return null;
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      noteSolaraFailure(); // 返回非 JSON（被拦截/上游崩）→ 记一次失败
      if (elapsed() < HARD_FAIL_FAST_MS) noteHardFailure();
      if (cached && cacheAge < SEARCH_CACHE_STALE) return cached.data;
      return null;
    }
    noteSolaraSuccess();
    // 只缓存「有效搜索结果」：空数组/错误对象不写缓存（与上游 2.0 一致），
    // 否则一次 API 繁忙就会把空结果锁 5 分钟。
    if (isSearch && Array.isArray(data) && data.length > 0) {
      searchCache.set(key, { data, at: Date.now() });
      if (searchCache.size > 500) {
        const oldest = searchCache.keys().next().value;
        if (oldest) searchCache.delete(oldest);
      }
      schedulePersist();
    }
    return data;
  } catch {
    noteSolaraFailure(); // 超时或网络错 → 记一次失败
    // 断连/DNS/TLS 失败通常发生在 1~3s 内；而「自己超时」已耗尽 timeoutMs（>5s），
    // 属于「上游慢」而非「上游挂」，不应触发熔断（否则整屏被误判无源）。
    if (elapsed() < HARD_FAIL_FAST_MS) noteHardFailure();
    if (cached && cacheAge < SEARCH_CACHE_STALE) return cached.data;
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// —— 归一化 / 去重 ─────────────────────────────────────────────────────────
const PUNCT_RE = /[\s\-_·・.,，。、!！?？'""''()（）\[\]【】&+/\\|~～:：;；*@$%^=<>《》]+/;
function norm(s) {
  if (!s) return '';
  // 注意：归一化必须是「字符串.split(正则)」，不能写成「正则.split(字符串)」
  return String(s).toLowerCase().normalize('NFKC').split(PUNCT_RE).join('');
}
function uniqKey(name, artist) {
  const a = Array.isArray(artist) ? artist : String(artist || '').split('/');
  return norm(name) + '|' + a.map((x) => norm(x)).filter(Boolean).sort().join(',');
}

// 提取“核心歌名”：先去掉括号及其内容（如 (Live)/(伴奏)）、再去掉尾部常见版本词
// （live/acoustic/remix/伴奏/现场…），最后 norm。例：如果你是我的传说(Live) → 如果你是我的传说
// 这一步专门解决“按名回查时，曲库版本标记差异导致全匹配失败”的问题。
function coreTitle(s) {
  let x = String(s || '');
  x = x.replace(/[\(\[（【][^\)\]）】]*[\)\]）】]/g, ' '); // 去掉所有括号内容
  x = x.replace(
    /\b(live|acoustic|demo|remix|clean|radio|album|single|ost|instrumental|伴奏|现场|原唱|翻唱|原版|版)\b/gi,
    ' '
  );
  return norm(x);
}

// 歌名相似度打分：3=完全相等；2=互为前缀（处理 (Live) 等后缀差异）；1=子串包含；0=不相关
function nameScore(qn, cn) {
  if (!qn || !cn) return 0;
  if (qn === cn) return 3;
  if (qn.length >= 4 && cn.length >= 4) {
    if (cn.startsWith(qn) || qn.startsWith(cn)) return 2;
    if (cn.includes(qn) || qn.includes(cn)) return 1;
  }
  return 0;
}

async function playlistDetail(id) {
  const d = await neteaseAdapter.playlistDetail(id);
  // 歌单内曲目统一解析为 Solara 的 FLAC 直链（只保留可获取 FLAC 的）。
  // 只同步解析最前面几首：跳板有 IP 限流，上百首一次性取链必然 429；
  // 其余交给前端后台队列（走统一限速队列）逐首解析。
  const songs = await resolveFlac((d.songs || []).slice(0, 6), 6);
  return {
    ...d,
    platform: 'solara',
    count: d.count,
    songs,
  };
}

// 直链：统一用 netease 源（可靠完整音轨，免登录）
// timeoutMs：单曲直链（用户点击播放/下载，可多等一会儿）传较大值如 9000；
//            批量解析（歌单/歌手/专辑，受整体 deadline 约束）用默认 6000，避免拖慢整批。
// opts.duration：曲目真实时长（秒）。用于「短片段识别」——Solara 偶尔返回仅 30~45s 的
//            截断片段（低码率 MP3 或短 FLAC），却谎报为完整音源，播放到一半就断。
//            用 size÷时长 反推码率，低于该格式下限（FLAC 300kbps / MP3 100kbps）即判定
//            为截断，丢弃（返回 null）而非当整曲交给用户。
// opts.retries ：当拿到空直链 / 短片段时自动重试次数。Solara 上游时变（不同节点/账号池随机
//            命中），重试命中好节点的概率不低。单曲按需路径传 2；批量路径传 0（由上层整体
//            deadline + 两阶段重试兜底，避免单首重试放大拖慢整批）。
async function songUrl(id, src, timeoutMs = 6000, opts = {}) {
  const source = src && src !== 'netease' ? src : 'netease';
  const duration = typeof opts.duration === 'number' && opts.duration > 0 ? opts.duration : null;
  const retries = typeof opts.retries === 'number' && opts.retries > 0 ? opts.retries : 0;
  // 是否为「用户主动触发」（点击播放/下载）。预热/后台自动解析传 false。
  // 区别：预热可以复用进行中的请求、也可以被用户请求抢占；用户请求绝不能因预热失败而失败。
  const byUser = opts.byUser !== false;
  // 出口队列优先级：用户点击 0（插队），后台预热/批量/自动解析 1（让路）
  const priority = typeof opts.priority === 'number' ? opts.priority : byUser ? 0 : 1;
  // 1) 新鲜缓存直接命中（且跳过慢请求）。放在熔断判断之前：
  //    即使熔断窗口内，已有直链的歌也应能继续播放。
  const cacheKey = `${source}:${id}`;
  const cached = urlCache.get(cacheKey);
  const cacheAge = cached ? Date.now() - cached.at : Infinity;
  if (cached && cacheAge < URL_CACHE_TTL) return cached.info;
  // 2) 熔断窗口内：不打扰上游，但可用「稍旧」的缓存兜底。
  if (isSolaraLikelyDown()) {
    if (cached && cacheAge < URL_CACHE_STALE) return cached.info;
    return null;
  }
  // 同曲去重：预热队列与用户点击经常撞上同一首，复用一个 Promise 可省掉一次
  // 十几秒的上游往返。预热绝不重复发起；用户请求等待后若仍失败，再自己按更强的
  // 超时/重试参数走一遍（不能让预热的弱参数决定用户的结果）。
  const pending = inflightSongs.get(cacheKey);
  if (pending) {
    if (!byUser) return pending.promise;
    const shared = await pending.promise.catch(() => null);
    if (shared) return shared;
  }
  const entry = { byUser };
  entry.promise = (async () => {
    // 截断片段识别阈值（bps）：size÷时长 反推码率低于此即判定为截断片段（而非整曲）。
    // 取值远低于任何可信完整音源（Solara 最低也是 128kbps MP3，FLAC 普遍 ≥ 250kbps），
    // 故 70kbps 既能稳抓「45s 截断片段」（实测约 24~64kbps），又不会误伤正常歌曲
    // （即便曲目真实时长被高估 80%，128kbps 整曲仍远高于此）。
    const TRUNC_BITRATE_BPS = 70000;
    const attempt = async () => {
      const d = await solaraGet({ types: 'url', source, id: String(id) }, timeoutMs, { priority });
      if (d && d.url) {
        const url = d.url;
        const size = d.size || null;
        // 该 API 的 br 字段不稳定（FLAC 有时标成 1），故格式以 URL 后缀优先判定
        const lower = url.toLowerCase();
        let format = 'MP3';
        if (lower.includes('.flac')) format = 'FLAC';
        else if (lower.includes('.mp3')) format = 'MP3';
        else if (typeof d.br === 'number' && d.br >= 700) format = 'FLAC';
        // br 换算：上游字段不稳定——网易云多为 bit/s（918000→918），JOOX 返回归一化
        // 值（999），还有相当一部分把 FLAC 直接标成 1（见上方注释）。故：>1000 按
        // bit/s 除以 1000；1~1000 视为已是 kbps 直接用；≤1 的无意义值置 null（不显示数字）。
        let br = null;
        if (typeof d.br === 'number' && d.br > 1) {
          br = d.br > 1000 ? Math.round(d.br / 1000) : Math.round(d.br);
        }
        // 短片段识别：size÷时长 反推码率低于阈值 → 截断片段，丢弃（判为无完整直链），
        // 避免把 30~45s 试听当整曲交给用户。size 缺失时无法判定，按可信处理。
        if (size && duration) {
          const implied = (size * 8) / duration; // bps
          if (implied < TRUNC_BITRATE_BPS) return null;
        }
        const info = { url, size, br, format };
        urlCache.set(cacheKey, { info, at: Date.now() });
        // 简单容量控制，避免长期运行无限增长（5000 条约数百 KB）。
        if (urlCache.size > 5000) {
          const oldest = urlCache.keys().next().value;
          if (oldest) urlCache.delete(oldest);
        }
        schedulePersist();
        return info;
      }
      return null;
    };
    for (let i = 0; i <= retries; i++) {
      const r = await attempt();
      if (r) return r; // 拿到完整直链即返回
      // 退避：上游 503/限流时给节点切换一点时间，而不是立刻再撞一次。
      if (i < retries) await new Promise((res) => setTimeout(res, 600 * (i + 1) + Math.floor(Math.random() * 300)));
    }
    // 3) 全部失败：若之前解析过这首歌，用旧链接兜底（URL 通常 20~30 分钟有效）。
    if (cached && cacheAge < URL_CACHE_STALE) return cached.info;
    return null;
  })();
  inflightSongs.set(cacheKey, entry);
  try {
    return await entry.promise;
  } finally {
    if (inflightSongs.get(cacheKey) === entry) inflightSongs.delete(cacheKey);
  }
}

// 供预热队列判断：该曲是否已在新鲜期内命中缓存（命中就无需再解析）。
export function hasFreshUrl(id, src) {
  const source = src && src !== 'netease' ? src : 'netease';
  const c = urlCache.get(`${source}:${id}`);
  return !!(c && Date.now() - c.at < URL_CACHE_TTL);
}

// 按曲清除直链缓存：播放代理检测到直链失效（签名过期/被上游回收）时调用，
// 使下一次 songUrl() 绕过 10 分钟缓存、重新向上游取一条带新签名的直链。
export function invalidateUrl(id, src) {
  const source = src && src !== 'netease' ? src : 'netease';
  const key = `${source}:${id}`;
  urlCache.delete(key);
  // 若同曲有在飞请求，一并摘除，避免重取时又复用到旧 Promise。
  inflightSongs.delete(key);
  schedulePersist();
}

// —— 并发控制 ──────────────────────────────────────────────────────────
async function mapWithConcurrency(items, worker, concurrency = 8) {
  const results = new Array(items.length);
  let idx = 0;
  async function runner() {
    while (idx < items.length) {
      const cur = idx++;
      results[cur] = await worker(items[cur], cur);
    }
  }
  const n = Math.min(concurrency, items.length || 1);
  await Promise.all(Array.from({ length: n }, () => runner()));
  return results;
}

// 把一批单曲（可能来自网易云 / Solara 多源发现）统一解析为 Solara 的 netease
// 完整直链（免登录）。【FLAC 优先：直链本就按曲库最高音质返回（无损给 FLAC、
// 标准版给 MP3），故“无 FLAC 自动降级为下一级 MP3”由直链自然满足】。
// 附上 size / format / br，并标记 flac（是否无损）与 resolved（是否拿到直链）。
export async function resolveFlac(songs, limit = 40) {
  const seen = new Set();
  const unique = [];
  for (const s of songs) {
    const key = uniqKey(s.title, s.artist);
    if (!key) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(s);
  }
  const capped = unique.slice(0, limit);
  // 整体截止：上游限流时避免长尾拖死整次搜索。超时的歌直接返回 null
  // （format 为空，前端显示「暂无音源」并可点击重试），不再无限等待。
  const deadline = Date.now() + 22000;
  const resolved = await mapWithConcurrency(capped, async (s) => {
    if (Date.now() > deadline) return null;
    try {
      let info = await songUrl(String(s.id), s.src || 'netease', 15000, {
        duration: s.duration ? s.duration / 1000 : null,
        priority: 1, // 批量解析让路给用户点击
      });
      // 带 (Live)/(翻唱版)/(伴奏) 等版本后缀的歌，用 netease id 在 Solara 取直链常失败；
      // 回退到「核心歌名 + 歌手」回查（复用 coreTitle/nameScore 分级匹配），
      // 让「如果你是我的传说(Live)」这类也能解析出直链，而非被过滤掉。
      if (!info || !info.url) {
        if (Date.now() > deadline) return null;
        const alt = await resolveByName(coreTitle(s.title || ''), s.artist);
        if (alt && alt.id) info = await songUrl(String(alt.id), 'netease', 15000, { priority: 1 });
      }
      if (!info || !info.url) return null;
      return {
        ...s,
        platform: 'solara',
        src: 'netease',
        size: info.size,
        format: info.format,
        br: info.br,
        flac: info.format === 'FLAC',
        resolved: true,
        fromPlatform: s.platform || 'netease',
      };
    } catch {
      return null;
    }
  }, 16);
  return resolved.filter(Boolean);
}

// 按“歌名 + 歌手”在 Solara 的 netease 源里回查并解析音频直链，
// 用于汽水歌单等【没有平台曲目 id】的场景（只能靠名回查）。
// 同样：FLAC 优先，无 FLAC 自动接受 MP3 降级；返回实际 format / flac 标记。
//
// 名称匹配采用【分级相似度】而非全等：先对曲库候选做核心歌名匹配
// （去掉 (Live)/(伴奏) 等版本后缀），从而让「如果你是我的传说(Live)」也能命中
// 「如果你是我的传说」。歌手需同时命中，避免同名错配。
export async function resolveByName(name, artist, pref = 'flac') {
  const qn = norm(name);
  const qc = coreTitle(name); // 去版本后缀的核心歌名
  const qa = String(artist || '').split('/').map(norm).filter(Boolean);
  // 候选来源顺序很关键：先走「网易云搜索」拿候选 id（约 1~3s，稳定），
  // 再交给 songUrl 向 Solara 取完整直链。
  // 旧实现先问 Solara 的 types=search，而该接口 2026-12 起单次要 11~15s，
  // 加上取链又是一次 11~15s，两步串行必然超过歌单 20s 截止 → 整表「暂无音源」。
  // 注意：这里只借用网易云的「搜索元数据」，播放直链仍只从 Solara 取，不会产生 30s 试听。
  let data = [];
  try {
    const ne = await neteaseAdapter.search(name, 'song', 30);
    const list = (ne && ne.songs) || [];
    if (list.length) {
      data = list.map((x) => ({
        id: x.id,
        name: x.title,
        artist: Array.isArray(x.artist) ? x.artist : String(x.artist || '').split('/'),
      }));
    }
  } catch {
    /* 网易云搜索失败时再用 Solara 搜索兜底 */
  }

  // 兜底：网易云搜索也没结果时，才向 Solara 要候选（慢，但聊胜于无）。
  if (!data.length && !isSolaraLikelyDown()) {
    const d = await solaraGet(
      { types: 'search', source: 'netease', name, count: '10', pages: '1' },
      15000,
      { priority: 1 },
    );
    if (Array.isArray(d)) data = d;
  }
  if (!data.length) return null;

  let best = null;
  let bestScore = 0; // 越高越优
  for (const c of data) {
    const cn = norm(c.name || '');
    const cc = coreTitle(c.name || '');
    // 完整名相似度 与 核心名相似度 取较高者（核心名匹配可解决版本后缀差异）
    const score = Math.max(nameScore(qn, cn), nameScore(qc, cc));
    if (score <= 0) continue;
    const ca = (Array.isArray(c.artist) ? c.artist : []).map(norm).filter(Boolean);
    const artistOk =
      qa.length === 0 ||
      ca.length === 0 ||
      qa.some((x) => ca.includes(x)) ||
      ca.some((x) => qa.some((y) => y.length >= 3 && (x.includes(y) || y.includes(x))));
    if (!artistOk) continue; // 歌手须同时命中，避免同名错配
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
    if (bestScore === 3) break; // 已是精确匹配，无需继续
  }
  if (!best) return null;
  // 按音质偏好取链：mp3 优先时走 320K 备用源（约 1 秒），否则走 Solara（FLAC，慢）。
  let info;
  if (String(pref).toLowerCase() === 'mp3') {
    const r = await mp3Resolve(String(best.id), { timeoutMs: 8000 });
    info = r.status === 'ok' ? r.info : null;
  } else {
    info = await songUrl(String(best.id), 'netease', 15000, { priority: 1 });
  }
  if (!info || !info.url) return null;
  return {
    id: String(best.id),
    size: info.size,
    format: info.format || 'MP3',
    br: info.br,
    flac: info.format === 'FLAC',
    provider: info.provider,
  };
}

// —— JOOX 独立曲库单曲搜索 ——
// 实测（2026-12-17）：GD 音乐台 source=joox 是一套独立曲库，返回加密 id（如
// "oPaAcMbxalZd4Njdmu5k6g=="）；用「该 id + source=joox」取链可拿到真 FLAC
// （Node fetch 直连，fLaC 头 / audio/x-flac / br=999 / 30~55MB）。这是目前唯一
// 不依赖网易云曲库的可用无损源，能覆盖网易云搜不到的歌。
// 关键：绝不能拿 JOOX 的 id 去 netease 源取链（反之亦然），故 src 必须一路透传 'joox'。
// 复用 solaraGet：共享搜索缓存（key 含 source，与 netease 隔离）与 1015 限流退避。
export async function searchJoox(keywords, limit = 30) {
  const count = Math.min(Math.max(parseInt(String(limit), 10) || 30, 1), 30); // 上游单页上限 30
  const data = await solaraGet(
    { types: 'search', source: 'joox', name: String(keywords || ''), count: String(count), pages: '1' },
    15000
  );
  if (!Array.isArray(data)) return [];
  return data
    .filter((x) => x && x.id)
    .map((x) => {
      const artist = Array.isArray(x.artist) ? x.artist.join('/') : String(x.artist || '');
      const picId = x.pic_id || x.id;
      return {
        id: String(x.id),
        // 统一走 Solara 跳板取链；src 才是真正的源（joox），播放代理据此选 source。
        platform: 'solara',
        src: 'joox',
        fromPlatform: 'joox', // 来源角标显示 JOOX（SongRow 的 SRC_LABEL）
        title: x.name || '',
        artist,
        album: x.album || '',
        duration: 0, // GD 搜索接口不返回时长，留 0（跳过短片段识别）
        cover: picId ? `https://image.joox.com/JOOXcover/0/${picId}/300` : '',
        size: null,
        format: null,
        br: null,
      };
    });
}

// 真实探活公共实现：直接打一次 types=search（绕开 5 分钟搜索缓存，保证探测到的是
// 真实网络/上游状态，而不是缓存里的旧结果）。
// ⚠️ 超时必须与「实际取链」口径一致：/api/song/url 取链给 22 秒且带重试，上游正常时
// 单次搜索/取链就要 11~17 秒。若自检只等 8 秒，上游「慢」会被误报成「不可用」，
// 而用户点歌却能成功——这正是「自检报错但能解析直链」的原因。故统一放宽到 20 秒。
const PROBE_TIMEOUT_MS = 20000;
// —— 探活重试 ——
// 实测（2026-12-18）：本机 curl / node:https 访问跳板稳定 0.4~1.5s，但 Node 内置
// fetch（undici）会偶发 UND_ERR_CONNECT_TIMEOUT（约 10.5s，undici 默认连接超时），
// 紧接着再试又立即成功。这类「单次握手抖动」不是上游故障，却会被单次探活直接写成
// 「JOOX 曲库搜索不可用」——出现自检一条红、其余全绿、过一会儿重测又全绿的现象。
// 故：瞬时失败（网络/连接错、429/1015 限流、5xx、非 JSON）自动重试一次（限流先等让路
// 窗口 —— 实测该跳板约「4 次/窗口」，命中后封锁约 6 秒，故等 8 秒再试；自己 20s 超时
// 说明上游确实慢，不重试，避免把自检拖到 40s。
const PROBE_MAX_ATTEMPTS = 2;
const PROBE_RETRY_DELAY_MS = 900;
const PROBE_RATE_LIMIT_DELAY_MS = 8000;

async function runProbeAttempts(attempt) {
  let last = null;
  let attempts = 0;
  for (let i = 0; i < PROBE_MAX_ATTEMPTS; i++) {
    attempts = i + 1;
    last = await attempt();
    if (last.ok) break;
    if (!last.retryable || i >= PROBE_MAX_ATTEMPTS - 1) break;
    await new Promise((res) =>
      setTimeout(res, last.rateLimited ? PROBE_RATE_LIMIT_DELAY_MS : PROBE_RETRY_DELAY_MS)
    );
  }
  // retryable / rateLimited 仅内部使用，不透出到接口返回
  const { retryable: _r, rateLimited: _l, ...result } = last || {};
  if (!result.ok && attempts > 1) {
    result.error = `连续 ${attempts} 次尝试均失败：${result.error}`;
  }
  if (attempts > 1) result.attempts = attempts;
  return result;
}

// 把 fetch 抛出的错误统一成可读文案（并区分「自己超时」与「底层连接错误」）
function describeProbeError(e) {
  // AbortError 在 Node 里 code 是数字 20（DOMException ABORT_ERR），
  // 直接拼进文案会变成让人看不懂的「20: This operation was aborted」。
  const aborted = !!(e && (e.name === 'AbortError' || e.code === 20));
  const code = aborted
    ? `ETIMEOUT(>${PROBE_TIMEOUT_MS}ms)`
    : (e && e.cause && e.cause.code) || (e && e.code) || '';
  const msg = aborted ? '请求超时（上游慢 / 网络不可达）' : (e && e.message) || String(e);
  // 自己超时（上游慢）不重试；其余网络/连接类错误（含 UND_ERR_CONNECT_TIMEOUT）可重试
  return { text: `${code ? code + ': ' : ''}${msg}`, retryable: !aborted };
}
async function probeSearch(source, keyword) {
  // 探活用的查询参数固定为 count=30，既能和常规 searchJoox(关键词, 30) 共用搜索缓存，
  // 也能让「短时间内重复点自检」直接命中缓存（不耗上游限流额度）。
  const params = { types: 'search', source, name: keyword, count: '30', pages: '1' };
  const cacheKey = searchCacheKey(params);
  const cached = searchCache.get(cacheKey);
  if (cached && Array.isArray(cached.data) && cached.data.length > 0 && Date.now() - cached.at < SEARCH_CACHE_TTL) {
    const first = cached.data[0] || {};
    return {
      ok: true,
      ms: 0,
      status: 200,
      sample: cached.data.length,
      firstId: first.url_id || first.id || null,
      cached: true,
      error: null,
    };
  }
  const startedAt = Date.now();
  const attempt = async () => {
    const t0 = Date.now();
    // 走统一出口限速队列（探活属于后台优先级的第 1 档，让路给用户点击播放/下载）
    await acquireSolaraSlot(1);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
    try {
      const r = await fetch(
        solaraUrl(params),
        { headers: { 'User-Agent': 'Meting/1.5.0', Accept: 'application/json' }, signal: ctrl.signal }
      );
      const text = await r.text();
      if (r.status === 429 || SOLARA_RATE_LIMIT_RE.test(text)) {
        const rateMsg =
          r.status === 429 ? '上游限流（HTTP 429）' : '上游限流（error code: 1015）';
        // 与 solaraGet 共享让路窗口：避免并发/紧接着的常规请求继续撞限流
        solaraRateLimitedUntil = Date.now() + PROBE_RATE_LIMIT_DELAY_MS;
        solaraRateLimitedAt = Date.now();
        return { ok: false, ms: Date.now() - t0, status: r.status, error: rateMsg, retryable: true, rateLimited: true };
      }
      if (!r.ok) {
        return {
          ok: false,
          ms: Date.now() - t0,
          status: r.status,
          error: `上游返回 HTTP ${r.status}`,
          retryable: true,
        };
      }
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        return {
          ok: false,
          ms: Date.now() - t0,
          status: r.status,
          error: '返回非 JSON（可能被拦截 / 上游异常）',
          retryable: true,
        };
      }
      const n = Array.isArray(data) ? data.length : 0;
      if (n > 0) {
        searchCache.set(cacheKey, { data, at: Date.now() });
        if (searchCache.size > 500) {
          const oldest = searchCache.keys().next().value;
          if (oldest) searchCache.delete(oldest);
        }
        schedulePersist();
        const first = data[0] || {};
        const firstId = first.url_id || first.id || null;
        return { ok: true, ms: Date.now() - t0, status: r.status, sample: n, firstId, error: null };
      }
      return {
        ok: false,
        ms: Date.now() - t0,
        status: r.status,
        sample: 0,
        error: '请求已到达上游但返回 0 条结果（可能曲库受限 / 接口变更）',
        retryable: false,
      };
    } catch (e) {
      const info = describeProbeError(e);
      return { ok: false, ms: Date.now() - t0, error: info.text, retryable: info.retryable };
    } finally {
      clearTimeout(timer);
    }
  };
  const result = await runProbeAttempts(attempt);
  result.ms = Date.now() - startedAt; // 含重试等待的总耗时
  return result;
}

// 取直链探活：与「实际播放/下载解析」走同一个 types=url 接口。
// 自检只看搜索是不够的：搜索接口可用、取直链接口被限流/503 时，自检全绿但播放会报
// 「音源解析服务暂时不可用（上游故障）」。这里用搜索拿到的真实曲目 id 再取一次直链，
// 让自检结论与实际取链能力一致。
async function probeUrl(source, id) {
  const startedAt = Date.now();
  const attempt = async () => {
    const t0 = Date.now();
    // 走统一出口限速队列；排队等待不计入本次请求的 20s 超时
    await acquireSolaraSlot(1);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
    try {
      const r = await fetch(
        solaraUrl({ types: 'url', source, id: String(id) }),
        { headers: { 'User-Agent': 'Meting/1.5.0', Accept: 'application/json' }, signal: ctrl.signal }
      );
      const text = await r.text();
      if (r.status === 429 || SOLARA_RATE_LIMIT_RE.test(text)) {
        const rateMsg =
          r.status === 429
            ? '取直链被上游限流（HTTP 429）'
            : '取直链被上游限流（error code: 1015）';
        solaraRateLimitedUntil = Date.now() + PROBE_RATE_LIMIT_DELAY_MS;
        solaraRateLimitedAt = Date.now();
        return { ok: false, ms: Date.now() - t0, status: r.status, error: rateMsg, retryable: true, rateLimited: true };
      }
      if (!r.ok) {
        return {
          ok: false,
          ms: Date.now() - t0,
          status: r.status,
          error: `取直链返回 HTTP ${r.status}`,
          retryable: true,
        };
      }
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        return {
          ok: false,
          ms: Date.now() - t0,
          status: r.status,
          error: '取直链返回非 JSON（可能被拦截 / 上游异常）',
          retryable: true,
        };
      }
      if (data && typeof data.url === 'string' && data.url.length > 0) {
        return { ok: true, ms: Date.now() - t0, status: r.status, link: true, sample: 1, error: null };
      }
      return {
        ok: false,
        ms: Date.now() - t0,
        status: r.status,
        error: '取直链返回空 URL（曲库未收录 / 上游临时异常）',
        retryable: true, // 上游偶发空 URL（节点/账号池随机），重试一次常能拿到
      };
    } catch (e) {
      const info = describeProbeError(e);
      return { ok: false, ms: Date.now() - t0, error: info.text, retryable: info.retryable };
    } finally {
      clearTimeout(timer);
    }
  };
  const result = await runProbeAttempts(attempt);
  result.ms = Date.now() - startedAt;
  return result;
}

// 真实探活：搜索拿到真实曲目后，再实际取一次直链（搜索 + 取链两段各 20s 超时）。
// 通过后顺手清除历史熔断标记（noteSolaraSuccess），避免自检全绿但前端仍停留在旧故障态。
export async function probe() {
  const search = await probeSearch('netease', '周杰伦');
  if (!search.ok) return { ...search, stage: 'search' };
  const firstId = search.firstId;
  if (!firstId) {
    return { ...search, ok: false, stage: 'search', error: '搜索返回结果缺少曲目 id，无法探测直链' };
  }
  const link = await probeUrl('netease', firstId);
  const totalMs = search.ms + link.ms;
  if (!link.ok) {
    return {
      ok: false,
      ms: totalMs,
      status: link.status,
      sample: search.sample,
      ...(search.cached ? { cached: true } : {}),
      stage: 'url',
      error: `搜索正常（${search.sample} 条${search.cached ? '，缓存' : ''}），但取直链失败：${link.error}`,
    };
  }
  noteSolaraSuccess();
  return {
    ok: true,
    ms: totalMs,
    status: link.status,
    sample: search.sample,
    link: true,
    cached: !!search.cached,
    stage: 'url',
    error: null,
  };
}

// JOOX 独立曲库真实探活：走同一个跳板的 source=joox 搜索。
export async function probeJoox() {
  return probeSearch('joox', '周杰伦');
}

export const solaraAdapter = {
  id: 'solara',
  name: 'Solara 曲库跳板',
  connected: true, // 外部公共服务，无需本地依赖
  async search() {
    // 单曲 / 歌单 / 歌手 / 专辑 的召回全部由后端并行的「网易云直连」(neRes) 覆盖，
    // 此处不再委托 netease 重复搜索：此前 type=all 会让 cloudsearch 被重复调用约 8 次
    // （Solara 委托 4 类 + 外层直连 4 类，两侧结果高度冗余），慢网络下叠加阻塞，
    // 直接把整次搜索拖过安全网 → timeout。保留空实现以兼容调用方（上层按平台合并）。
    return { songs: [], playlists: [], artists: [], albums: [] };
  },
  songUrl,
  playlistDetail,
  async rawUrl(id, src, timeoutMs = 20000) {
    // 超时口径必须与 /api/song/url 一致：上游 types=url 正常需 11~17s，
    // 旧的 6s 会让播放/下载代理必然 404（表现为「点了播放没反应」）。
    // 命中 urlCache 时立即返回，不受此超时影响。
    const u = await songUrl(id, src, timeoutMs);
    return u?.url || null;
  },
};

export default solaraAdapter;
