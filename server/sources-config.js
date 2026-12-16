// —— 音源配置（可配置、可热加载）——
// 背景：免费音源（Solara 跳板 / lx-music-source 生态里的 320K 接口）随时会挂、会换域名、
// 会改字段。硬编码在代码里意味着「上游一换就得改代码、重新构建、重新拉镜像」。
// 这里把音源抽成一份 JSON 配置：
//   · 文件位置：环境变量 SOURCES_CONFIG，缺省 <repo>/config/sources.json
//   · 改完即生效：每次取配置时按 mtime 检查，文件更新自动重载，无需重启
//   · 也支持通过设置面板的接口在线保存（PUT /api/sources/config）
//   · 文件缺失 / JSON 非法时回退到内置默认值（不至于因为配错把服务搞挂）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const CONFIG_PATH = process.env.SOURCES_CONFIG || path.join(__dirname, '..', 'config', 'sources.json');

// 内置默认配置：与 config/sources.json 同步；文件不存在/损坏时兜底。
export const DEFAULT_CONFIG = {
  solara: {
    enabled: true,
    base: 'https://music-api.gdstudio.xyz/api.php',
  },
  mp3: {
    enabled: true,
    timeoutMs: 8000,
    providers: [
      {
        id: 'metings',
        name: 'metings.qjqq.cn · Song_V1',
        enabled: true,
        method: 'POST',
        url: 'https://metings.qjqq.cn/Song_V1',
        bodyType: 'form',
        level: 'exhigh',
        body: { url: '{id}', level: '{level}', type: 'json' },
        urlField: 'data.url',
      },
    ],
  },
};

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

function isHttpUrl(s) {
  try {
    const u = new URL(String(s));
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

// 校验并规范化配置；不合法直接抛错（给保存接口返回 400，避免写坏配置）。
export function validateConfig(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('配置必须是一个 JSON 对象');
  }
  const out = clone(DEFAULT_CONFIG);
  const src = input;

  if (src.solara !== undefined) {
    if (typeof src.solara !== 'object' || src.solara === null || Array.isArray(src.solara)) {
      throw new Error('solara 必须是对象');
    }
    if (src.solara.enabled !== undefined) out.solara.enabled = !!src.solara.enabled;
    if (src.solara.base !== undefined) {
      const b = String(src.solara.base || '').trim();
      if (b && !isHttpUrl(b)) throw new Error('solara.base 必须是 http(s) 地址，或留空使用默认值');
      out.solara.base = b || DEFAULT_CONFIG.solara.base;
    }
  }

  if (src.mp3 !== undefined) {
    if (typeof src.mp3 !== 'object' || src.mp3 === null || Array.isArray(src.mp3)) {
      throw new Error('mp3 必须是对象');
    }
    if (src.mp3.enabled !== undefined) out.mp3.enabled = !!src.mp3.enabled;
    if (src.mp3.timeoutMs !== undefined) {
      const t = Number(src.mp3.timeoutMs);
      if (!Number.isFinite(t) || t < 1000 || t > 30000) throw new Error('mp3.timeoutMs 需在 1000~30000 之间');
      out.mp3.timeoutMs = Math.round(t);
    }
    if (src.mp3.providers !== undefined) {
      if (!Array.isArray(src.mp3.providers)) throw new Error('mp3.providers 必须是数组');
      const seen = new Set();
      const providers = [];
      for (const p of src.mp3.providers) {
        if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('mp3.providers 的每一项必须是对象');
        const id = String(p.id || '').trim();
        if (!/^[a-zA-Z0-9_-]{1,32}$/.test(id)) throw new Error(`音源 id 不合法（需为 1~32 位字母/数字/_/-）：${id || '(空)'}`);
        if (seen.has(id)) throw new Error(`音源 id 重复：${id}`);
        seen.add(id);
        const url = String(p.url || '').trim();
        if (!isHttpUrl(url)) throw new Error(`音源 ${id} 的 url 必须是 http(s) 地址`);
        const method = String(p.method || 'POST').toUpperCase();
        if (method !== 'GET' && method !== 'POST') throw new Error(`音源 ${id} 的 method 只支持 GET / POST`);
        const bodyType = String(p.bodyType || 'form').toLowerCase();
        if (bodyType !== 'form' && bodyType !== 'json') throw new Error(`音源 ${id} 的 bodyType 只支持 form / json`);
        const body = p.body && typeof p.body === 'object' && !Array.isArray(p.body) ? p.body : {};
        for (const [k, v] of Object.entries(body)) {
          if (typeof v !== 'string' && typeof v !== 'number') throw new Error(`音源 ${id} 的 body.${k} 必须是字符串（可用 {id} 占位）`);
        }
        const headers = p.headers && typeof p.headers === 'object' && !Array.isArray(p.headers) ? p.headers : {};
        for (const [k, v] of Object.entries(headers)) {
          if (typeof v !== 'string') throw new Error(`音源 ${id} 的 headers.${k} 必须是字符串`);
        }
        providers.push({
          id,
          name: String(p.name || id).slice(0, 60),
          enabled: p.enabled !== false,
          method,
          url,
          bodyType,
          level: String(p.level || 'exhigh'),
          body,
          headers,
          urlField: String(p.urlField || 'data.url'),
          ...(p.timeoutMs !== undefined ? { timeoutMs: Math.max(1000, Math.min(30000, Number(p.timeoutMs) || 8000)) } : {}),
        });
      }
      out.mp3.providers = providers;
    }
  }
  return out;
}

let cached = null; // { mtimeMs, config, error } —— mtimeMs=0 表示文件不存在（用默认）
let lastGood = null; // 上一次可用配置：文件被改坏时沿用，避免配错就把服务搞挂

function readState() {
  let st = null;
  try {
    st = fs.statSync(CONFIG_PATH);
  } catch {
    st = null;
  }
  const mtimeMs = st ? st.mtimeMs : 0;
  if (cached && cached.mtimeMs === mtimeMs) return cached;
  if (!st) {
    cached = { mtimeMs: 0, exists: false, config: null, error: null };
    return cached;
  }
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    const config = validateConfig(JSON.parse(raw));
    lastGood = config;
    cached = { mtimeMs, exists: true, config, error: null };
  } catch (e) {
    cached = { mtimeMs, exists: true, config: lastGood, error: String(e.message || e) };
  }
  return cached;
}

export function getSourcesConfig() {
  const r = readState();
  if (r.config) return r.config;
  return lastGood || clone(DEFAULT_CONFIG);
}

// 供上层展示真实生效配置、文件路径与解析错误。
export function sourcesConfigState() {
  const r = readState();
  return {
    path: CONFIG_PATH,
    exists: !!r.exists,
    error: r.error,
    usingDefaults: !r.config && !lastGood,
    config: r.config || lastGood || clone(DEFAULT_CONFIG),
  };
}

export function saveSourcesConfig(input) {
  const config = validateConfig(input);
  const dir = path.dirname(CONFIG_PATH);
  fs.mkdirSync(dir, { recursive: true });
  // 先写临时文件再原子替换，避免写一半崩溃留下坏 JSON。
  const tmp = `${CONFIG_PATH}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, CONFIG_PATH);
  lastGood = config;
  cached = null; // 强制下次重新读盘
  return config;
}

export function reloadSourcesConfig() {
  cached = null;
  return getSourcesConfig();
}

export function sourceConfigWritable() {
  try {
    const dir = path.dirname(CONFIG_PATH);
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}
