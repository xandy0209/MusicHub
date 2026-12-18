# MusicHub · 聚音

一个跨平台检索、无损解析与本地保存个人音乐的工具。前端为自建设计系统的暗色氛围界面（React + TypeScript），后端采用平台适配器架构：**聚合搜索、歌单链接导入、直链解析、批量下载到 NAS / 本机**，一条链接即可部署到飞牛 fnOS 等 Docker 环境。

## 功能

- **多源聚合搜索**：单曲、歌单、歌手、专辑四个维度，可在首页按需勾选搜索源。
  - **网易云**：全类（单曲 / 歌单 / 歌手 / 专辑）。
  - **JOOX**：仅单曲，独立曲库、真 FLAC。
  - **QQ 音乐 / 咪咕音乐**：仅歌单。
- **歌单分享链接导入**：粘贴歌单链接自动识别平台并解析——支持网易云、QQ 音乐、酷狗、咪咕、汽水音乐；展开后逐首播放 / 下载，或整单批量处理。
- **无损优先解析**：
  - 无损优先（FLAC）：优先走 Solara 跳板取 FLAC，失败自动降级 320K MP3。
  - 标准音质（320K MP3）：直接走备用 MP3 源，出链更快。
  - 直链统一由后端解析层处理，前端点击即播、无需手动刷新。
- **播放与保存**
  - 底部常驻播放器：播放 / 暂停、进度拖动、下载，可缩小为迷你条。
  - 下载到本机：浏览器附件下载，批量下载自动串行错峰。
  - 保存到 NAS：后端写入挂载目录（默认 `/data/music`），可被 SMB / Emby / Plex 直接扫描；支持「下载全部 / 下载选中」批量保存。
- **歌单 / 歌手 / 专辑抽屉**：多标签页，可收起 / 展开；详情打开后后台低并发自动解析剩余曲目，点击播放 / 下载即时可用。
- **下载记录 / 播放记录 / 设置**：侧边工具栏可收起为窄轨；播放记录去重、最多保留 100 条（含续播起点）；下载记录、播放记录保存在本机浏览器。
- **设置面板**
  - 音质优先级（无损优先 / 标准音质），对后续解析生效。
  - 默认保存位置（保存到 NAS / 下载到本机）。
  - 音源配置 JSON 在线编辑，保存后**热生效**，无需重启。
  - **连接自检**：检测 DNS、网络连通与真实搜索 / 取链，结果区分「正常 / 缓存 / 限流 / 故障」。
- **上游限流友好**（针对免费跳板限流做了专门优化）
  - 统一出口限速队列：所有跳板请求共用滑动窗口，默认约 3 次 / 6 秒；用户点击优先于后台任务（预热 / 批量 / 自检），触发 429 时全局冷却后重排。
  - 缓存：搜索 30 分钟、直链 20 分钟（支持过期兜底），落盘 `config/solara-cache.json`，重启不丢。
  - 按需解析 + 限量预热：歌单首屏只即时解析少量曲目，其余点击 / 自动队列按需解析；后台预热并发 1、队列上限 8。

## 镜像与部署（Docker）

每次推送到 `main` 或打 `v*` 标签，GitHub Actions 会自动多架构（`linux/amd64`、`linux/arm64`）构建，并把**同一个镜像**同时推送到三个仓库：

| 仓库 | 镜像地址 | 适用场景 |
| --- | --- | --- |
| 阿里云 ACR（个人版） | `crpi-279qcm9u4zya3ofn.cn-hangzhou.personal.cr.aliyuncs.com/xandy0416/musichub:latest` | 国内 NAS 拉取快，`docker-compose.yml` 默认使用 |
| Docker Hub | `xandy0209/musichub:latest` | 通用地址；fnOS 自动检测更新提示 |
| GitHub GHCR | `ghcr.io/xandy0209/musichub:latest` | 海外 / GitHub 用户备用 |

### 飞牛 fnOS / Docker Compose 部署

仓库自带 `docker-compose.yml`（服务端口 `9982:8787`）：

```bash
# 拉取镜像并后台启动
sudo docker compose up -d

# 更新到最新镜像
sudo docker compose pull && sudo docker compose up -d
```

- 默认镜像指向 ACR（国内拉取快）。**如需 fnOS 自动检测新版本提示**，把 `docker-compose.yml` 的 `image` 改为 `xandy0209/musichub:latest` 即可。
- 挂载 `./config:/app/config` 可持久化音源配置与解析缓存；挂载 `/vol2/1000/Music:/data/music` 供「保存到 NAS」落盘（按实际目录修改）。
- 容器内置 `HEALTHCHECK`，后端提供 `/api/health`（轻量）与 `/api/health?deep=1`（深度探活）。

### 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8787` | 后端监听端口（生产形态同端口托管前端静态产物） |
| `SAVE_DIR` | `/data/music` | 「保存到 NAS」落盘目录，需与挂载路径一致 |
| `SOURCES_CONFIG` | `config/sources.json` | 音源配置文件路径 |
| `SOLARA_API_BASE` | `https://music-api.gdstudio.xyz/api.php` | Solara 跳板基址（`sources.json` 优先） |
| `SOLARA_CACHE_FILE` | `config/solara-cache.json` | 搜索 / 直链缓存落盘位置 |
| `SOLARA_RATE_MAX` | `3` | 限速窗口内最多请求数 |
| `SOLARA_RATE_WINDOW_MS` | `6000` | 限速窗口长度（毫秒） |
| `PREFETCH_CONC` | `1` | 后台预热并发 |
| `PREFETCH_MAX` | `8` | 后台预热队列长度上限 |
| `NC_TIMEOUT_MS` | `10000` | 网易云普通请求超时 |
| `NC_DETAIL_TIMEOUT_MS` | `25000` | 网易云歌单 / 专辑详情超时 |

## 技术栈

- **前端**：`Vite + React 18 + TypeScript`，手写 CSS 设计系统（tokens.css + app.css，无 UI 框架），响应式暗色氛围界面。
- **后端**：`Node 22 + Express`（ESM），`NeteaseCloudMusicApi` 进程内调用；平台适配器 + 统一取链层 + 限速队列 + 预热队列。
- **数据**：无数据库。音源配置与解析缓存为 JSON 文件；播放记录、下载记录保存在浏览器 `localStorage`。
- **部署**：多阶段 `Dockerfile`（构建前端后由后端同端口托管），多架构镜像，GitHub Actions 自动构建推送三个仓库。

## 本地运行

```bash
# 1. 安装依赖
npm run install:all

# 2. 同时启动后端（:8787）与前端（:5173）
npm run dev
```

打开 http://localhost:5173 即可使用。也可分别启动：

```bash
npm --prefix server run dev     # 后端，带 --watch
npm --prefix client run dev     # 前端
```

生产构建：

```bash
npm run build                   # 构建前端到 client/dist
npm run server                  # 后端同时托管前端与 /api（默认 :8787）
```

> 开发时前端通过 Vite 将 `/api` 代理到 `http://localhost:8787`，因此前端无需关心后端地址。

## 目录结构

```
.
├── client/                       # 前端（Vite + React + TS）
│   ├── src/
│   │   ├── styles/               # tokens.css（设计 token）+ app.css（组件样式）
│   │   ├── components/           # Nav / SideRail / Hero / Results / 卡片 / 播放器 /
│   │   │                         #   CollectionDrawer / SettingsDrawer / HistoryDrawer / DownloadsDrawer 等
│   │   ├── api.ts                # 后端接口封装
│   │   ├── types.ts              # 统一数据类型
│   │   └── App.tsx               # 状态、队列与编排
│   └── vite.config.ts
├── server/                       # 后端（Express + 适配器）
│   ├── adapters/
│   │   ├── index.js              # 适配器注册表、平台角色与搜索源派生
│   │   ├── netease.js            # 网易云搜索 / 详情
│   │   ├── solara.js             # 曲库跳板：搜索 / 取链、限速队列、缓存持久化
│   │   ├── mp3.js                # 320K MP3 备用源（按配置顺序尝试、独立熔断）
│   │   ├── qishui.js             # 汽水音乐歌单分享页解析
│   │   └── playlist-import.js    # 歌单链接识别与解析（网易云 / QQ / 酷狗 / 咪咕 / 汽水）
│   ├── resolve-url.js            # 统一取链：音质偏好、降级与直链缓存
│   ├── prefetch.js               # 后台限量预热队列
│   ├── sources-config.js         # 音源配置读取 / 校验 / 热更新
│   └── index.js                  # /api 路由、代理、静态托管
├── config/
│   ├── sources.json              # 音源配置（可在线编辑）
│   └── solara-cache.json         # 解析缓存（运行时生成，已在 .gitignore）
├── .github/workflows/build.yml   # 多架构构建并推送 ACR / Docker Hub / GHCR
├── Dockerfile
├── docker-compose.yml
└── package.json                  # 根编排脚本
```

## 主要接口

| 接口 | 说明 |
| --- | --- |
| `GET /api/search-sources` | 可选搜索源及其可搜分类 |
| `GET /api/search?keywords=&type=&sources=` | 聚合搜索（`song` / `playlist` / `artist` / `album`） |
| `GET /api/playlist/import?url=` | 歌单分享链接识别与导入 |
| `GET /api/song/url?id=&src=&pref=` | 按音质偏好解析单曲直链（后台任务可带 `bg=1`） |
| `POST /api/prefetch`、`GET /api/prefetch/stats` | 提交后台预热 / 查看队列状态 |
| `GET /api/play?url=&title=`、`GET /api/download?url=&title=` | 音频流代理 / 附件下载 |
| `GET /api/save?platform=&id=&title=&artist=&pref=` | 保存到 NAS（写入 `SAVE_DIR`，重名跳过） |
| `GET /api/cover?url=&sz=` | 封面代理（缩略图优化、内存缓存、域名白名单） |
| `GET /api/sources/config`、`PUT /api/sources/config` | 读取 / 保存音源配置（热生效） |
| `GET /api/health`、`GET /api/health?deep=1` | 轻量健康检查 / 深度自检（DNS + 真实探活） |

## 音源配置（可配置、热生效）

免费音源（Solara 无损跳板、320K MP3 备用源）可能失效、更换域名或修改字段，因此全部通过 `config/sources.json` 配置，而不是写死在代码里：

- **改文件即生效**：服务按文件 mtime 检查，更新后自动重新加载，无需重启。
- **网页里也能改**：设置面板 →「音源配置」编辑 JSON，点「保存并生效」（Docker 部署时挂载 `./config:/app/config`，重建容器不丢）。
- **配错不影响服务**：JSON 非法或字段不合法时沿用上一次有效配置，并在设置面板提示错误原因。

```json
{
  "solara": { "enabled": true, "base": "https://music-api.gdstudio.xyz/api.php" },
  "mp3": {
    "enabled": true,
    "timeoutMs": 8000,
    "providers": [
      {
        "id": "metings",
        "name": "metings.qjqq.cn · Song_V1",
        "enabled": true,
        "method": "POST",
        "url": "https://metings.qjqq.cn/Song_V1",
        "bodyType": "form",
        "level": "exhigh",
        "body": { "url": "{id}", "level": "{level}", "type": "json" },
        "headers": {},
        "urlField": "data.url"
      }
    ]
  }
}
```

- `mp3.providers` 按顺序依次尝试，前一个取不到（miss / 不可用）自动落到下一个；每个源独立熔断，互不影响。
- `url` / `body` 支持占位符：`{id}`（歌曲 id）、`{level}`（`level` 字段）、`{type}`（固定 `json`）。
- `method` 支持 `GET` / `POST`；`bodyType` 支持 `form` / `json`；`urlField` 为响应中直链的字段路径。

## 平台能力与角色

| 平台 | 角色 | 说明 |
| --- | --- | --- |
| 网易云音乐 | 搜索源（全类）+ 歌单导入 | 单曲 / 歌单 / 歌手 / 专辑 |
| JOOX | 搜索源（仅单曲）+ 直链 | 独立曲库，真 FLAC；取链复用 Solara `source=joox` |
| QQ 音乐 | 搜索源（仅歌单）+ 歌单导入 | 仅作歌单来源，单曲直链统一走 Solara |
| 咪咕音乐 | 搜索源（仅歌单）+ 歌单导入 | 仅作歌单来源 |
| 汽水音乐 | 歌单分享链接导入 | 不提供关键词搜索 |
| 酷狗音乐 | 歌单分享链接导入 | 未接入关键词搜索 |
| Solara 曲库跳板 | 单曲直链解析（FLAC） | 不作为搜索源；受统一限速队列保护 |
| 320K MP3 备用源 | 直链兜底 / 标准音质 | 由 `config/sources.json` 配置 |

## 如何新增一个平台适配器

1. 在 `server/adapters/` 下新建 `<platform>.js`，导出一个适配器对象：

   ```js
   export const xxxAdapter = {
     id: 'xxx',                       // 唯一标识
     name: '某音乐',                   // 展示名
     connected: true,                 // 依赖/接口是否已接入
     async search(keywords, type) {   // 返回 { songs, playlists, artists, albums }
       return { songs: [], playlists: [], artists: [], albums: [] };
     },
     async songUrl(id) {              // 返回 { url, size, br, format } 或 null
       return null;
     },
     async playlistDetail(id) {       // 返回 PlaylistDetail
       return null;
     },
     async rawUrl(id) {               // 播放/下载代理用，返回直链
       return null;
     },
   };
   ```

2. 在 `server/adapters/index.js` 的 `adapters` 数组注册，并在 `PLATFORM_ROLES` 里声明 `searchable` / `types` / `role`——它决定该平台是否出现在首页「搜索源」以及标注的能力范围。
3. 前端依据统一 schema 渲染结果，通常无需改动；如需独立的搜索/导入逻辑，在 `server/index.js` 或 `playlist-import.js` 中补齐。

## 说明

- 音频版权归各权利人所有，本项目仅供个人学习与非商业用途。
- 免费公共音源的可用性受上游状态影响，解析失败 / 限流时可在设置面板查看自检结果，或调整音源配置。
- 本项目不提供任何账号登录或付费内容下载能力，请遵守所在地区法律法规与平台服务条款。
