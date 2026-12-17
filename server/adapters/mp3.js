// —— 标准音质（320K MP3）直链源：配置驱动的 provider 链 ——
// 定位：① 用户主动选「标准音质」时就走这条路（约 1 秒出链，比 Solara 快一个数量级）；
//       ② 用户选「无损优先」但 Solara 挂了时，作为自动降级兜底，避免整屏「暂无音源」。
//
// 上游来源（lx-music-source 生态的 320K 接口，实测 2026-12-16）：
//   POST <url>，表单 { url: 网易曲目id, level, type:'json' } → { data: { url, level } }，
//   url 是 m701/m801.music.126.net 的签名直链（可直接 Range 播放）。该接口没有 FLAC，
//   请求 lossless 会被降级成 exhigh(320K)。所以 format 恒为 MP3，br 由 size÷时长反推。
//
// ⚠️ 这类免费音源随时会挂/换域名/改字段，因此**不在代码里写死**：
//   全部来自 config/sources.json（或环境变量 SOURCES_CONFIG 指向的文件），
//   providers 数组按顺序依次尝试，前一个 miss/down 自动落到下一个，改文件即热生效。
//   每个 provider 的字段契约见 sources-config.js 的 validateConfig()。
import { getSourcesConfig } from '../sources-config.js';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

// 直链带签名，寿命与 Solara 同量级（20~30 分钟），缓存口径保持一致。
const TTL = 10 * 60 * 1000;
const STALE = 30 * 60 * 1000;
// 与 solara.js 同一道防线：size÷时长 反推码率低于此值即判定为截断片段/试听，丢弃。
// 实测该上游确有漏出 1MB/62kbps 短片段的情况，必须拦。
const TRUNC_BITRATE_BPS = 70000;

const cache = new Map(); // `${id}` → { info, at, sig }
const inflight = new Map(); // `${id}` → Promise

// —— 每个 provider 各自的硬故障熔断（与 Solara 同理：快失败才算挂，超时算慢）——
// 分开计数：A 源挂了不能连累 B 源被跳过。
const breakers = new Map(); // providerId → { fail, downUntil }
const FAST_MS = 5000;
const THRESHOLD = 2;
const DOWN_TTL = 15 * 1000;
function breakerOf(id) {
  let b = breakers.get(id);
  if (!b) {
    b = { fail: 0, downUntil: 0 };
    breakers.set(id, b);
  }
  return b;
}
export function isProviderDown(id) {
  return Date.now() < breakerOf(id).downUntil;
}
function noteDown(id) {
  const b = breakerOf(id);
  b.fail += 1;
  if (b.fail >= THRESHOLD) b.downUntil = Date.now() + DOWN_TTL;
}
function noteOk(id) {
  const b = breakerOf(id);
  b.fail = 0;
  b.downUntil = 0;
}

function mp3Conf() {
  const c = getSourcesConfig();
  const m = (c && c.mp3) || {};
  const providers = Array.isArray(m.providers) ? m.providers : [];
  return {
    enabled: m.enabled !== false,
    timeoutMs: Number(m.timeoutMs) || 8000,
    providers,
    sig: JSON.stringify(providers),
  };
}

function enabledProviders(conf) {
  return (conf.providers || []).filter((p) => p && p.enabled !== false && p.url);
}

export function hasFreshMp3Url(id) {
  const c = cache.get(String(id));
  if (!c) return false;
  const age = Date.now() - c.at;
  return age < TTL && !isAnyProviderDown();
}
function isAnyProviderDown() {
  const conf = mp3Conf();
  const list = enabledProviders(conf);
  return list.length > 0 && list.every((p) => isProviderDown(p.id));
}

// 取嵌套字段（如 'data.url'），支持数组下标。
function pickPath(obj, pathStr) {
  const parts = String(pathStr || '').split('.').filter(Boolean);
  let cur = obj;
  for (const k of parts) {
    if (cur == null) return undefined;
    cur = cur[k];
  }
  return cur;
}

function buildRequest(p, id, timeoutMs) {
  const vars = { id: String(id), level: p.level || 'exhigh', type: 'json' };
  const fill = (v) => String(v).replace(/\{(\w+)\}/g, (_, k) => (vars[k] !== undefined ? vars[k] : ''));
  let url = fill(p.url);
  const method = String(p.method || 'POST').toUpperCase();
  const headers = {
    'User-Agent': p.userAgent || UA,
    Accept: 'application/json',
    ...(p.headers || {}),
  };
  const entries = Object.entries(p.body || {}).map(([k, v]) => [k, fill(v)]);
  let body;
  if (method === 'GET') {
    try {
      const u = new URL(url);
      for (const [k, v] of entries) u.searchParams.set(k, v);
      url = u.toString();
    } catch { /* 交给 fetch 报错 */ }
  } else if (String(p.bodyType || 'form').toLowerCase() === 'json') {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(Object.fromEntries(entries));
  } else {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(entries);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  return { url, method, headers, body, signal: ctrl.signal, done: () => clearTimeout(timer) };
}

async function askProvider(p, id, timeoutMs) {
  if (isProviderDown(p.id)) return { status: 'down' };
  const req = buildRequest(p, id, timeoutMs);
  const startedAt = Date.now();
  try {
    const r = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body, signal: req.signal });
    const text = await r.text();
    if (!r.ok) {
      // 5xx / 429 且快失败 → 上游真的不可用
      if ((r.status >= 500 || r.status === 429) && Date.now() - startedAt < FAST_MS) noteDown(p.id);
      return { status: 'down' };
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      if (Date.now() - startedAt < FAST_MS) noteDown(p.id);
      return { status: 'down' };
    }
    const raw = pickPath(data, p.urlField || 'data.url');
    const u = typeof raw === 'string' ? raw.trim() : '';
    if (!u || !/^https?:\/\//i.test(u)) {
      // 200 但没链 / 字段不对：这首歌在这个源取不到，换下一个源（也可能是上游改了字段结构）
      return { status: 'miss' };
    }
    noteOk(p.id);
    return { status: 'ok', url: u };
  } catch {
    // 连接失败一般 <5s；自己超时则已耗尽 timeoutMs（>5s），属于「慢」不是「挂」
    if (Date.now() - startedAt < FAST_MS) noteDown(p.id);
    return { status: 'down' };
  } finally {
    req.done();
  }
}

// 用一次 Range 请求拿总长度 + 校验确实是音频。
// 既给前端 size 展示，也让「截断片段」判定有依据（部分接口本身不回 size）。
async function probeSize(url, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': UA, Range: 'bytes=0-1023' },
      signal: ctrl.signal,
    });
    if (!r.ok && r.status !== 206) return { ok: false };
    const cr = r.headers.get('content-range') || '';
    const m = /\/\s*(\d+)\s*$/.exec(cr);
    const total = m ? Number(m[1]) : 0;
    const buf = Buffer.from(await r.arrayBuffer());
    // ID3 头（'ID3'）或 MPEG 帧同步（0xFFEx / 0xFFFx）
    const magicOk = buf.length >= 2 && (
      (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) ||
      (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)
    );
    if (!magicOk) return { ok: false };
    return { ok: true, size: total || null };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

async function resolve(id, opts = {}) {
  const key = String(id);
  const duration = typeof opts.duration === 'number' && opts.duration > 0 ? opts.duration : null;
  const conf = mp3Conf();
  if (!conf.enabled) return { info: null, status: 'miss' };
  const providers = enabledProviders(conf);
  if (!providers.length) return { info: null, status: 'miss' };

  const cached = cache.get(key);
  const age = cached ? Date.now() - cached.at : Infinity;
  const sameConfig = cached && cached.sig === conf.sig;
  if (cached && age < TTL && sameConfig) return { info: cached.info, status: 'ok' };
  const staleOk = cached && age < STALE;

  const timeoutMs = opts.timeoutMs || conf.timeoutMs || 8000;
  const flightKey = `${key}:${conf.sig}`;
  if (inflight.has(flightKey)) return inflight.get(flightKey);
  const p = (async () => {
    try {
      let sawDown = false;
      let sawMiss = false;
      for (const prov of providers) {
        if (isProviderDown(prov.id)) {
          sawDown = true;
          continue;
        }
        const r = await askProvider(prov, key, Math.min(timeoutMs, prov.timeoutMs || timeoutMs));
        if (r.status !== 'ok') {
          if (r.status === 'down') sawDown = true;
          else sawMiss = true;
          continue; // 这个源取不到 → 试下一个源
        }
        const pr = await probeSize(r.url, Math.min(timeoutMs, 6000));
        if (!pr.ok) {
          sawMiss = true;
          continue; // 拿到的不是可用音频 → 试下一个源
        }
        let size = pr.size;
        if (size && duration) {
          const implied = (size * 8) / duration;
          if (implied < TRUNC_BITRATE_BPS) {
            sawMiss = true;
            continue; // 截断片段 → 试下一个源
          }
        }
        const br = size && duration ? Math.max(1, Math.round((size * 8) / duration / 1000)) : 320;
        const info = {
          url: r.url,
          size,
          br,
          format: 'MP3',
          provider: 'mp3',
          providerId: prov.id,
          providerName: prov.name || prov.id,
        };
        cache.set(key, { info, at: Date.now(), sig: conf.sig });
        if (cache.size > 5000) {
          const oldest = cache.keys().next().value;
          if (oldest) cache.delete(oldest);
        }
        return { info, status: 'ok' };
      }
      // 所有源都试完：有过硬故障算 down（服务不可用），否则算 miss（这首歌没有）。
      return { info: null, status: sawDown ? 'down' : sawMiss ? 'miss' : 'down' };
    } finally {
      inflight.delete(flightKey);
    }
  })();
  inflight.set(flightKey, p);
  const out = await p;
  // 失败时若手里有旧链（上游刚挂），仍然给出去用
  if (out.status !== 'ok' && staleOk) {
    return { info: cached.info, status: 'ok' };
  }
  return out;
}

/** 取直链信息：{ url, size, br, format:'MP3', provider, providerId } 或 null */
export async function mp3SongUrl(id, opts = {}) {
  const r = await resolve(id, opts);
  return r.info;
}

/** 带状态的结果：status = ok | miss（这首歌没有） | down（上游挂了） */
export async function mp3Resolve(id, opts = {}) {
  return resolve(id, opts);
}

export async function mp3RawUrl(id, opts = {}) {
  const info = await mp3SongUrl(id, opts);
  return info ? info.url : null;
}

export const mp3Adapter = {
  id: 'mp3',
  name: '标准音质 320K',
  connected: true,
  async songUrl(id, _src, timeoutMs = 8000, opts = {}) {
    return mp3SongUrl(id, { duration: opts.duration, timeoutMs });
  },
  async rawUrl(id, _src, timeoutMs = 8000) {
    return mp3RawUrl(id, { timeoutMs });
  },
};

// 诊断用：暴露当前生效的 provider 列表与熔断状态（设置面板 / 排错时用）。
export function mp3Status() {
  const conf = mp3Conf();
  return {
    enabled: conf.enabled,
    timeoutMs: conf.timeoutMs,
    pending: inflight.size,
    cacheSize: cache.size,
    providers: conf.providers.map((p) => ({
      id: p.id,
      name: p.name,
      url: p.url,
      method: p.method,
      enabled: p.enabled !== false,
      down: isProviderDown(p.id),
      failCount: breakerOf(p.id).fail,
    })),
  };
}

// 配置保存后清掉熔断与缓存：换了源/改了地址，旧状态不应继续影响新配置。
export function resetMp3State() {
  breakers.clear();
  cache.clear();
}

// 按曲清除 MP3 直链缓存与在飞请求（播放代理检测到直链失效时调用，强制重取）。
export function invalidateMp3Url(id) {
  const key = String(id);
  cache.delete(key);
  for (const k of Array.from(inflight.keys())) {
    if (k === key || k.startsWith(key + ':')) inflight.delete(k);
  }
}
