// 平台适配器注册表。
// 真实接入：netease（见 netease.js）、qishui（汽水音乐）、solara（曲库跳板）、
//   qq（QQ 音乐，作为「歌单来源」已接入）、
//   migu（咪咕音乐，作为「歌单来源」已接入：见 playlist-import.js 的 parseMigu / miguSearchPlaylists）。
// 占位：kugou —— 接口尚未接入，统一返回“未接入”状态。
// 注：qq / migu 仅提供歌单导入/搜索（曲目来源），单曲直链统一走 Solara。

import { neteaseAdapter } from './netease.js';
import { qishuiAdapter } from './qishui.js';
import { solaraAdapter } from './solara.js';

// JOOX：独立曲库单曲搜索（真 FLAC），取链/播放复用 Solara 跳板的 source=joox。
// 搜索召回由 index.js 直接调 solara.js 的 searchJoox（带缓存/限流），故 search 留空以兼容调用方；
// songUrl/rawUrl 委托 Solara 并强制 source=joox，避免 JOOX id 被误当网易云 id 取链。
const jooxAdapter = {
  id: 'joox',
  name: 'JOOX',
  connected: true, // 外部公共服务（GD 音乐台），无需本地依赖
  async search() {
    return { songs: [], playlists: [], artists: [], albums: [] };
  },
  async songUrl(id, _src, timeoutMs, opts) {
    return solaraAdapter.songUrl(id, 'joox', timeoutMs, opts);
  },
  async rawUrl(id, _src, timeoutMs) {
    return solaraAdapter.rawUrl(id, 'joox', timeoutMs);
  },
};

function makeStub({ id, name }) {
  const notConnected = () => {
    const err = new Error(`平台「${name}」适配器尚未接入`);
    err.code = 'NOT_CONNECTED';
    return err;
  };
  return {
    id,
    name,
    connected: false,
    async search() {
      return { songs: [], playlists: [], artists: [], albums: [], _unavailable: true };
    },
    async songUrl() { throw notConnected(); },
    async playlistDetail() { throw notConnected(); },
    async rawUrl() { throw notConnected(); },
  };
}

// 已接入的「歌单来源」平台：仅提供歌单导入/搜索（曲目来源），
// 单曲直链统一走 Solara，因此 search 返回空、songUrl 显式提示，避免误导。
function makeConnectedSource({ id, name }) {
  const notSupported = (msg) => {
    const err = new Error(msg);
    err.code = 'NOT_SUPPORTED';
    return err;
  };
  return {
    id,
    name,
    connected: true,
    async search() {
      return { songs: [], playlists: [], artists: [], albums: [], _unavailable: true };
    },
    async songUrl() {
      throw notSupported(`${name} 单曲直链由 Solara 统一解析，无需本平台直链`);
    },
    async playlistDetail() {
      throw notSupported(`${name} 歌单请通过「分享链接导入」解析`);
    },
    async rawUrl() {
      throw notSupported(`${name} 暂不支持该操作`);
    },
  };
}

export const adapters = [
  neteaseAdapter,
  solaraAdapter,
  jooxAdapter,
  qishuiAdapter,
  makeConnectedSource({ id: 'qq', name: 'QQ 音乐' }),
  makeStub({ id: 'kugou', name: '酷狗音乐' }),
  makeConnectedSource({ id: 'migu', name: '咪咕音乐' }),
];

export const adapterMap = Object.fromEntries(adapters.map((a) => [a.id, a]));

// 各平台在系统里的角色说明（单一事实来源）：
// - searchable=true 的平台才会出现在首页「搜索源」多选（listSearchSources），
//   与 /api/search?type=... 的召回逻辑保持一致；
// - Solara 只做单曲直链解析、汽水只做歌单分享链接导入，均不是搜索源。
// types 为该源实际参与关键词搜索的结果分类（与 /api/search 的召回逻辑一致）：
// 网易云覆盖全部四类；QQ / 咪咕目前只能搜歌单，单曲/歌手/专辑只来自网易云。
const PLATFORM_ROLES = {
  netease: { searchable: true, types: ['song', 'playlist', 'artist', 'album'], role: '搜索：单曲 / 歌单 / 歌手 / 专辑' },
  joox: { searchable: true, types: ['song'], role: '搜索：单曲（JOOX 独立曲库，真 FLAC）' },
  solara: { searchable: false, types: [], role: '单曲直链解析（FLAC），不作为搜索源' },
  qishui: { searchable: false, types: [], role: '歌单分享链接导入，无关键词搜索' },
  qq: { searchable: true, types: ['playlist'], role: '搜索：歌单（仅歌单）' },
  kugou: { searchable: false, types: [], role: '尚未接入' },
  migu: { searchable: true, types: ['playlist'], role: '搜索：歌单（仅歌单）' },
};

// 首页搜索源展示用的短名（与适配器全名不同，如「网易云」vs「网易云音乐」）。
const SEARCH_SOURCE_SHORT_NAMES = { netease: '网易云', joox: 'JOOX' };

export function listPlatforms() {
  return adapters.map((a) => {
    const meta = PLATFORM_ROLES[a.id] || {};
    return {
      id: a.id,
      name: a.name,
      connected: a.connected,
      role: meta.role || '',
      searchable: !!meta.searchable,
      types: meta.types || [],
    };
  });
}

// 可选「搜索源」列表：由 listPlatforms 的能力标记派生，避免两处列表各写一份而漂移。
// 带上 types（可搜分类），前端 chips 据此标注「全类 / 仅歌单」。
export function listSearchSources() {
  return listPlatforms()
    .filter((p) => p.connected && p.searchable)
    .map((p) => ({
      id: p.id,
      name: SEARCH_SOURCE_SHORT_NAMES[p.id] || p.name,
      types: p.types,
      role: p.role,
    }));
}
