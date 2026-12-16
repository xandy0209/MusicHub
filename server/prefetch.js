// —— 直链预热队列 ——
// 目的：把「点击播放要等 10~17 秒」这笔账，提前在用户浏览列表的空档里付掉。
//
// 为什么只能预热一小段、且必须低并发：
// 1. 直链带签名，寿命约 20~30 分钟（urlCache 新鲜期 10 分钟就是围绕它设的）。
//    预热点太多没意义 —— 等用户点到第 30 首，前面几首的链接早已过期。
// 2. 上游 types=url 单次 11~17 秒且间歇 429/503，实测 6 路并发已到极限
//    （12 路反而更差）。预热只占 2 路，给用户点击留出余量。
// 3. 用户请求永远优先：点击时会 dropPrefetch() 把该曲从队列摘掉，
//    避免「用户等着，后台还在替它重试」这种自相矛盾。
import { hasFreshUrl, isSolaraLikelyDown } from './adapters/solara.js';
import { hasFreshMp3Url } from './adapters/mp3.js';
import { resolveSongUrl, normalizePref } from './resolve-url.js';

const CONC = Math.max(1, Number(process.env.PREFETCH_CONC || 2));
const MAX_QUEUE = Math.max(0, Number(process.env.PREFETCH_MAX || 30));
// 连续失败到这个数就认定上游在限流/降级：清空队列并静默 60s，别继续加压。
const FAIL_LIMIT = 3;
const PAUSE_MS = 60 * 1000;
// 预热用与用户路径一致的超时，但不重试（重试留给用户点击，避免预热放大上游压力）。
const PREFETCH_TIMEOUT_MS = 20000;

const queue = [];            // [{ id, src, duration }]
const queuedKeys = new Set(); // `${src}:${id}` 去重 + 快速摘除
let active = 0;
let pausedUntil = 0;
let failStreak = 0;
const stats = { added: 0, done: 0, hit: 0, miss: 0, skipped: 0, dropped: 0 };

function keyOf(it) {
  const src = it.src && it.src !== 'netease' ? String(it.src) : 'netease';
  return `${src}:${String(it.id)}`;
}

function normalize(raw, pref) {
  if (!raw || raw.id == null || raw.id === '') return null;
  const src = raw.src && raw.src !== 'netease' ? String(raw.src) : 'netease';
  const duration = typeof raw.duration === 'number' && raw.duration > 0 ? raw.duration : null;
  return { id: String(raw.id), src, duration, pref: normalizePref(pref) };
}

/**
 * 加入预热队列。
 * @param items [{ id, src, duration }] duration 为秒（用于截断片段识别）
 * @param opts.reset 新的一屏结果到来时清掉尚未开始的旧任务（在飞的保留）
 * @param opts.pref  音质偏好 flac|mp3 —— 预热必须与用户随后点击用同一档，否则预热了也白预
 */
export function enqueuePrefetch(items, opts = {}) {
  if (opts.reset) {
    queue.length = 0;
    queuedKeys.clear();
  }
  if (!MAX_QUEUE) return { added: 0, pending: 0, ready: [] };
  const pref = normalizePref(opts.pref);

  const ready = []; // 本来就在新鲜期内的，直接告诉前端可以立即秒播
  let added = 0;
  for (const raw of Array.isArray(items) ? items : []) {
    const it = normalize(raw, pref);
    if (!it) continue;
    const k = keyOf(it);
    if (queuedKeys.has(k)) continue;
    // 两个 provider 的缓存都要看：标准音质档命中 mp3 缓存，无损档命中 solara 缓存。
    if (hasFreshUrl(it.id, it.src) || hasFreshMp3Url(it.id)) {
      // 已在缓存新鲜期内：不必预热，记为「就绪」让前端立刻点亮徽标
      ready.push({ id: it.id, src: it.src });
      stats.skipped += 1;
      continue;
    }
    if (queuedKeys.size >= MAX_QUEUE) break;
    queuedKeys.add(k);
    queue.push(it);
    added += 1;
  }
  stats.added += added;
  pump();
  return { added, pending: queue.length, ready };
}

/** 用户主动点播时把它从预热队列摘下（若还在排队）。 */
export function dropPrefetch(id, src) {
  const k = keyOf({ id, src });
  if (!queuedKeys.has(k)) return false;
  queuedKeys.delete(k);
  for (let i = queue.length - 1; i >= 0; i -= 1) {
    if (keyOf(queue[i]) === k) queue.splice(i, 1);
  }
  stats.dropped += 1;
  return true;
}

function pump() {
  if (Date.now() < pausedUntil) return;
  while (active < CONC && queue.length) {
    // 无损档才受 Solara 熔断影响；标准音质走另一条上游，不受它影响。
    const head = queue[0];
    if (head.pref !== 'mp3' && isSolaraLikelyDown()) return; // 熔断中，等自愈后再继续
    const it = queue.shift();
    queuedKeys.delete(keyOf(it));
    active += 1;
    void runOne(it);
  }
}

async function runOne(it) {
  try {
    const { info } = await resolveSongUrl(it.id, it.src, {
      pref: it.pref,
      duration: it.duration,
      timeoutMs: PREFETCH_TIMEOUT_MS,
      retries: 0,
      byUser: false, // 明确标记为预热，便于被用户请求复用而非抢占
    });
    if (info && info.url) {
      stats.hit += 1;
      failStreak = 0;
    } else {
      stats.miss += 1;
      failStreak += 1;
    }
  } catch {
    stats.miss += 1;
    failStreak += 1;
  } finally {
    active -= 1;
    stats.done += 1;
    if (failStreak >= FAIL_LIMIT) {
      queue.length = 0;
      queuedKeys.clear();
      pausedUntil = Date.now() + PAUSE_MS;
      failStreak = 0;
    }
    pump();
  }
}

export function prefetchStats() {
  const paused = Date.now() < pausedUntil;
  return {
    enabled: MAX_QUEUE > 0,
    concurrency: CONC,
    maxQueue: MAX_QUEUE,
    active,
    pending: queue.length,
    paused,
    pausedForMs: paused ? pausedUntil - Date.now() : 0,
    ...stats,
  };
}
