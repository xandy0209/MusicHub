// —— 带「音质偏好」的统一取链入口 ——
// 两个 provider：
//   solara → FLAC（无损），慢（11~17s），第三方跳板，会整站挂
//   mp3    → 320K MP3，快（约 1s），另一条第三方接口
//
// 偏好语义（由前端 /api/song/url?pref= 传入）：
//   pref=flac（默认）: solara 优先；solara 取不到就自动降级 mp3，并在结果里标 degraded=true
//   pref=mp3         : mp3 优先；mp3 取不到再试 solara，结果里标 degraded=false（用户自选的档）
//
// 返回值区分三种失败，供接口层决定 HTTP 状态码：
//   ok   → 拿到直链
//   miss → 上游明确说这首歌没有（该报 404「暂无音源」）
//   down → 上游服务故障（该报 503「服务暂不可用」，绝不能算成没版权）
import { solaraAdapter, isSolaraLikelyDown, isSolaraHardDown, solaraEnabled, isSolaraTransientRecent, invalidateUrl as invalidateSolaraUrl } from './adapters/solara.js';
import { mp3Resolve, invalidateMp3Url } from './adapters/mp3.js';
import { getSourcesConfig } from './sources-config.js';

export function normalizePref(p) {
  return String(p || '').toLowerCase() === 'mp3' ? 'mp3' : 'flac';
}

function orderOf(pref) {
  // 配置里把某个源关掉（config/sources.json 对应 enabled=false）时直接跳过它。
  const base = pref === 'mp3' ? ['mp3', 'solara'] : ['solara', 'mp3'];
  return base.filter((p) => (p === 'solara' ? solaraEnabled() : mp3Enabled()));
}
function mp3Enabled() {
  const c = getSourcesConfig();
  return !(c && c.mp3 && c.mp3.enabled === false);
}

async function trySolara(id, src, opts) {
  try {
    const info = await solaraAdapter.songUrl(String(id), src, opts.timeoutMs, {
      duration: opts.duration,
      retries: opts.retries,
      byUser: opts.byUser,
    });
    if (info && info.url) return { info: { ...info, provider: 'solara' }, status: 'ok' };
    // solara 的 songUrl 把「上游故障」「暂时取不到」「这首歌没源」都折叠成 null，
    // 只能借健康/近因标记还原真实性质——否则就会出两类错判：
    //   ① 上游挂了却报成「暂无音源」（整屏无版权假象）；
    //   ② 限流/超时只是「此刻拿不到」，却被当成「这首歌没无损」→ 直接降级 MP3。
    // 判定优先级：整体故障 down > 近期暂时失败 transient > 确认没源 miss。
    if (isSolaraLikelyDown() || isSolaraHardDown()) return { info: null, status: 'down' };
    if (isSolaraTransientRecent()) return { info: null, status: 'transient' };
    return { info: null, status: 'miss' };
  } catch {
    return { info: null, status: 'down' };
  }
}

async function tryMp3(id, opts) {
  try {
    const r = await mp3Resolve(String(id), {
      duration: opts.duration,
      timeoutMs: Math.min(opts.timeoutMs || 8000, 10000),
    });
    return r.info && r.info.url ? { info: r.info, status: 'ok' } : { info: null, status: r.status };
  } catch {
    return { info: null, status: 'down' };
  }
}

/**
 * 按偏好顺序取链。
 * @param opts.deferTransient 无损优先档遇到「暂时取不到」（限流/超时）时，不降级 MP3，
 *        而是返回 verdict='pending' 留作待解析。由单曲按需解析与歌单批量解析传入；
 *        播放/下载代理不传（保持 MP3 兜底，保证用户点了就能听）。
 * @returns {{ info: object|null, provider: string|null, degraded: boolean,
 *            failures: Record<string,'ok'|'miss'|'down'|'transient'>,
 *            verdict: 'ok'|'miss'|'down'|'pending' }}
 */
export async function resolveSongUrl(id, src, opts = {}) {
  const pref = normalizePref(opts.pref);
  const deferTransient = opts.deferTransient === true;
  const o = {
    duration: typeof opts.duration === 'number' && opts.duration > 0 ? opts.duration : null,
    timeoutMs: opts.timeoutMs || 22000,
    retries: typeof opts.retries === 'number' ? opts.retries : 1,
    byUser: opts.byUser !== false,
  };
  const failures = {};
  for (const p of orderOf(pref)) {
    const r = p === 'mp3' ? await tryMp3(id, o) : await trySolara(id, src, o);
    failures[p] = r.status;
    if (r.status === 'ok') {
      return {
        info: r.info,
        provider: p,
        // 只有「想要无损、却只拿到 MP3」才算降级；用户自选 mp3 不算。
        degraded: p === 'mp3' && pref === 'flac',
        failures,
        verdict: 'ok',
      };
    }
    // 无损优先 + 严格档：Solara 只是「暂时取不到」或上游故障，绝不能当成
    // 「这首歌没有无损」去降级 MP3 —— 那正是"明明有 FLAC 却显示 MP3"的根因。
    // 留作待解析，交给后台低并发队列稍后单发重试（单发实测能拿到 FLAC）。
    if (p === 'solara' && pref === 'flac' && deferTransient && (r.status === 'transient' || r.status === 'down')) {
      return {
        info: null,
        provider: null,
        degraded: false,
        failures,
        verdict: r.status === 'down' ? 'down' : 'pending',
      };
    }
  }
  // 都没成：只要有一家是 down，就当服务不可用；全都明确说没源才判 404。
  // 若配置把所有源都关掉了（一个都没尝试），按「服务不可用」提示用户去检查音源配置。
  const tried = Object.keys(failures).length;
  const values = Object.values(failures);
  const anyDown = values.some((s) => s === 'down');
  const anyTransient = values.some((s) => s === 'transient');
  return {
    info: null,
    provider: null,
    degraded: false,
    failures,
    verdict:
      tried === 0 || anyDown
        ? 'down'
        : anyTransient && pref === 'flac' && deferTransient
        ? 'pending'
        : 'miss',
  };
}

/** 播放/下载代理只需要 URL，沿用同一套偏好顺序。 */
export async function resolveRawUrl(id, src, opts = {}) {
  const r = await resolveSongUrl(id, src, { ...opts, retries: opts.retries ?? 1, timeoutMs: opts.timeoutMs || 20000 });
  return r.info ? r.info.url : null;
}

/**
 * 直链失效时清掉两处缓存（Solara 与 MP3），强制后续取链回源拿新签名。
 * @param src 用于 Solara 缓存键（joox / netease），传 undefined 则按 netease 处理。
 */
export function invalidateResolvedUrl(id, src) {
  try { invalidateSolaraUrl(String(id), src); } catch { /* ignore */ }
  try { invalidateMp3Url(String(id)); } catch { /* ignore */ }
}
