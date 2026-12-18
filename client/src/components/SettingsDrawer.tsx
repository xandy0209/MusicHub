import { useEffect, useState } from 'react';
import type { Platform, QualityPref } from '../types';
import { deepHealth, fetchSourcesConfig, saveSourcesConfig, type DeepHealth, type SourcesConfigState } from '../api';
import { CloseIcon, TrashIcon } from './Icons';

interface SettingsDrawerProps {
  open: boolean;
  onClose: () => void;
  resultLimit: number;
  onResultLimitChange: (n: number) => void;
  platforms: Platform[];
  downloadCount: number;
  historyCount: number;
  onClearDownloads: () => void;
  onClearHistory: () => void;
  downloadMode: 'nas' | 'local';
  onDownloadModeChange: (m: 'nas' | 'local') => void;
  qualityPref: QualityPref;
  onQualityPrefChange: (p: QualityPref) => void;
  /** 自检全部正常时回调：用于清除前端残留的「上游故障」横幅与行标记 */
  onHealthOk?: () => void;
}

const LIMIT_OPTIONS = [5, 10, 15, 20, 25, 30, 50, 100, 200];

export default function SettingsDrawer({
  open,
  onClose,
  resultLimit,
  onResultLimitChange,
  platforms,
  downloadCount,
  historyCount,
  onClearDownloads,
  onClearHistory,
  downloadMode,
  onDownloadModeChange,
  qualityPref,
  onQualityPrefChange,
  onHealthOk,
}: SettingsDrawerProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  // 连接自检：真实请求后端探活，定位「搜不到歌」的网络层原因。
  const [diag, setDiag] = useState<DeepHealth | null>(null);
  const [diagLoading, setDiagLoading] = useState(false);
  const [diagError, setDiagError] = useState('');

  // —— 音源配置：读取 / 编辑 / 保存（后端热生效，不用重启）——
  const [srcState, setSrcState] = useState<SourcesConfigState | null>(null);
  const [srcText, setSrcText] = useState('');
  const [srcMsg, setSrcMsg] = useState('');
  const [srcBusy, setSrcBusy] = useState(false);

  async function loadSources() {
    setSrcBusy(true);
    setSrcMsg('');
    try {
      const st = await fetchSourcesConfig();
      setSrcState(st);
      setSrcText(JSON.stringify(st.config, null, 2));
    } catch (e) {
      setSrcMsg(`读取音源配置失败：${e instanceof Error ? e.message : '未知错误'}`);
    } finally {
      setSrcBusy(false);
    }
  }

  async function handleSaveSources() {
    let parsed: unknown;
    try {
      parsed = JSON.parse(srcText);
    } catch (e) {
      setSrcMsg(`JSON 格式错误：${e instanceof Error ? e.message : ''}`);
      return;
    }
    setSrcBusy(true);
    setSrcMsg('');
    try {
      const st = await saveSourcesConfig(parsed);
      setSrcState(st);
      setSrcText(JSON.stringify(st.config, null, 2));
      setSrcMsg('已保存并立即生效（若正在预热/解析，新请求会按新配置走）。');
    } catch (e) {
      setSrcMsg(`保存失败：${e instanceof Error ? e.message : '未知错误'}`);
    } finally {
      setSrcBusy(false);
    }
  }

  // 设置面板打开时自动拉一次当前音源配置与状态。
  useEffect(() => {
    if (!open) return;
    void loadSources();
  }, [open]);

  async function runDiag() {
    setDiagLoading(true);
    setDiagError('');
    try {
      const res = await deepHealth();
      setDiag(res);
      if (res.deep.allOk) onHealthOk?.();
    } catch (e) {
      setDiag(null);
      setDiagError(e instanceof Error ? e.message : '自检请求失败');
    } finally {
      setDiagLoading(false);
    }
  }

  const diagRows: { label: string; ok: boolean; detail: string; hint?: string }[] = [];
  if (diag) {
    const d = diag.deep;
    diagRows.push({
      label: '公网连通',
      ok: d.internet.ok,
      detail: d.internet.ok ? `HTTP ${d.internet.status} · ${d.internet.ms}ms` : d.internet.error || '失败',
    });
    diagRows.push({
      label: '网易云搜索',
      ok: d.adapters.netease.ok,
      detail: d.adapters.netease.ok
        ? `${d.adapters.netease.sample ?? 0} 条命中${d.adapters.netease.total != null ? ` / 共 ${d.adapters.netease.total}` : ''} · ${d.adapters.netease.ms}ms`
        : d.adapters.netease.error || '失败',
    });
    if (d.adapters.neteaseDetail) {
      const nd = d.adapters.neteaseDetail;
      diagRows.push({
        label: '网易云歌单详情',
        ok: nd.ok,
        detail: nd.ok
          ? `${nd.tracks ?? 0} 首 · ${nd.ms}ms（上限 ${nd.timeoutMs ?? '-'}ms）`
          : `${nd.error || '失败'}（上限 ${nd.timeoutMs ?? '-'}ms）`,
      });
    }
    diagRows.push({
      label: 'Solara 曲库跳板（搜索 + 直链）',
      ok: d.adapters.solara.ok,
      detail: d.adapters.solara.ok
        ? `搜索 ${d.adapters.solara.sample ?? 0} 条${d.adapters.solara.cached ? '（缓存）' : ''}${d.adapters.solara.link ? ' · 直链可用' : ''} · ${d.adapters.solara.ms}ms`
        : d.adapters.solara.error || '失败',
      hint: '只用于单曲直链解析（不作为搜索源）。自检会先真实搜索一首歌拿到曲目 id，再用与播放相同的取链接口真实取一次直链（两段各 20 秒超时）；搜索正常时会在短时间内复用缓存（标「缓存」），直链始终真实取一次。所有出口请求共用限速队列（约 3 次/6 秒窗口），不会再因连点自检触发上游限流；自检通过会同时清除之前的临时熔断标记。',
    });
    if (d.adapters.joox) {
      const jx = d.adapters.joox;
      diagRows.push({
        label: 'JOOX 曲库搜索（单曲）',
        ok: jx.ok,
        detail: jx.ok
          ? `${jx.sample ?? 0} 条命中${jx.cached ? '（缓存）' : ''} · ${jx.ms}ms`
          : jx.error || '失败',
        hint: 'JOOX 独立曲库（真 FLAC），自检为一次真实单曲搜索（超时上限 20 秒）；与常规搜索共用 30 分钟缓存，命中缓存时标「缓存」。播放取链仍走 Solara 的 source=joox。',
      });
    }
    if (d.adapters.qq) {
      const qx = d.adapters.qq;
      diagRows.push({
        label: 'QQ 音乐（歌单搜索）',
        ok: qx.ok,
        detail: qx.ok ? `${qx.sample ?? 0} 条命中 · ${qx.ms}ms` : qx.error || '失败',
        hint: 'QQ 音乐在本系统中只作歌单来源（仅搜歌单），自检为一次真实歌单搜索（超时上限 6 秒）。',
      });
    }
    if (d.adapters.migu) {
      const mx = d.adapters.migu;
      diagRows.push({
        label: '咪咕音乐（歌单搜索）',
        ok: mx.ok,
        detail: mx.ok ? `${mx.sample ?? 0} 条命中 · ${mx.ms}ms` : mx.error || '失败',
        hint: '咪咕音乐在本系统中只作歌单来源（仅搜歌单），自检为一次真实歌单搜索（超时上限 5 秒）。',
      });
    }
    for (const x of d.dns) {
      diagRows.push({
        label: `DNS ${x.host}`,
        ok: x.ok,
        detail: x.ok ? `${x.address} · ${x.ms}ms` : x.error || '失败',
      });
    }
  }

  return (
    <>
      <div className={`scrim${open ? ' open' : ''}`} onClick={onClose} aria-hidden />
      <aside
        className={`drawer${open ? ' open' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label="设置"
        aria-hidden={!open}
      >
        <div className="drawer__head">
          <span className="drawer__title">设置</span>
          <button type="button" className="icon-btn icon-btn--ghost" onClick={onClose} aria-label="关闭">
            <CloseIcon />
          </button>
        </div>

        <div className="drawer__body">
          <section className="set-group">
            <h3 className="set-group__title">搜索</h3>
            <div className="set-row">
              <div className="set-row__text">
                <span className="set-row__label">返回数量</span>
                <span className="set-row__hint">每次搜索最多返回多少条结果（数量越大解析越慢）。</span>
              </div>
              <div className="set-row__control">
                <select
                  className="set-select"
                  value={resultLimit}
                  onChange={(e) => onResultLimitChange(Number(e.target.value))}
                  aria-label="搜索返回数量"
                >
                  {LIMIT_OPTIONS.map((n) => (
                    <option key={n} value={n}>{n} 条</option>
                  ))}
                </select>
              </div>
            </div>
          </section>

          <section className="set-group">
            <h3 className="set-group__title">音质</h3>
            <div className="set-row">
              <div className="set-row__text">
                <span className="set-row__label">解析优先级</span>
                <span className="set-row__hint">无损优先：走 Solara 取 FLAC（无损不可用时会自动降级为 320K MP3）；标准音质：直接走 320K MP3 源，约 1 秒出链，不等待无损。切换后对新解析的曲目生效。</span>
              </div>
              <div className="set-row__control">
                <select
                  className="set-select"
                  value={qualityPref}
                  onChange={(e) => onQualityPrefChange(e.target.value === 'mp3' ? 'mp3' : 'flac')}
                  aria-label="解析音质优先级"
                >
                  <option value="flac">无损优先（FLAC）</option>
                  <option value="mp3">标准音质（320K MP3）</option>
                </select>
              </div>
            </div>
          </section>

          <section className="set-group">
            <h3 className="set-group__title">下载</h3>
            <div className="set-row">
              <div className="set-row__text">
                <span className="set-row__label">下载方式</span>
                <span className="set-row__hint">保存到 NAS：文件直接写入服务器挂载目录（默认 /data/music），可被 SMB / Emby / Plex 直接扫描；下载到本机：由浏览器下载到当前设备。</span>
              </div>
              <div className="set-row__control">
                <select
                  className="set-select"
                  value={downloadMode}
                  onChange={(e) => onDownloadModeChange(e.target.value as 'nas' | 'local')}
                  aria-label="下载方式"
                >
                  <option value="nas">保存到 NAS</option>
                  <option value="local">下载到本机</option>
                </select>
              </div>
            </div>
          </section>

          <section className="set-group">
            <h3 className="set-group__title">记录</h3>
            <div className="set-row">
              <div className="set-row__text">
                <span className="set-row__label">播放记录</span>
                <span className="set-row__hint">共 {historyCount} 条，保存在本机浏览器中。</span>
              </div>
              <div className="set-row__control">
                <button
                  type="button"
                  className="set-btn"
                  onClick={onClearHistory}
                  disabled={historyCount === 0}
                >
                  <TrashIcon />
                  清空
                </button>
              </div>
            </div>
            <div className="set-row">
              <div className="set-row__text">
                <span className="set-row__label">下载记录</span>
                <span className="set-row__hint">共 {downloadCount} 条，保存在本机浏览器中。</span>
              </div>
              <div className="set-row__control">
                <button
                  type="button"
                  className="set-btn"
                  onClick={onClearDownloads}
                  disabled={downloadCount === 0}
                >
                  <TrashIcon />
                  清空
                </button>
              </div>
            </div>
          </section>

          <section className="set-group">
            <h3 className="set-group__title">音源配置</h3>
            <div className="set-row set-row--stack">
              <div className="set-row__text">
                <span className="set-row__label">可配置音源（热生效）</span>
                <span className="set-row__hint">
                  免费音源会换域名 / 改字段，这里直接改成新地址即可，不用改代码、不用重启。
                  下方文本框是完整配置文件 JSON（不是单个网址）：改地址或把对应 enabled 改为 false 即可停用某个源，改完点「保存并生效」。
                  配置文件：{srcState?.path || 'config/sources.json'}
                  {srcState?.writable === false ? '（当前容器内不可写，请改为挂载该文件后编辑）' : ''}
                </span>
              </div>
              {srcState?.status && (
                <>
                  <ul className="set-list">
                    <li className="set-list__item">
                      <span className="set-list__name">
                        Solara 曲库跳板
                        <span className="set-list__role">无损直链源（FLAC），对应 JSON 里的 solara.enabled</span>
                      </span>
                      <span className={`set-dot${srcState.status.solara?.enabled && !srcState.status.solara?.likelyDown ? ' set-dot--ok' : ''}`}>
                        {srcState.status.solara?.enabled === false
                          ? '已禁用'
                          : srcState.status.solara?.likelyDown
                          ? '暂时不可用'
                          : '已启用'}
                      </span>
                    </li>
                    {(srcState.status.mp3?.providers || []).map((p, i, arr) => {
                      const mp3Off = srcState.status?.mp3?.enabled === false;
                      const off = mp3Off || p.enabled === false;
                      return (
                        <li className="set-list__item" key={p.id}>
                          <span className="set-list__name">
                            MP3 备用源{arr.length > 1 ? ` ${i + 1}/${arr.length}` : ''} · {p.name || p.id}
                            <span className="set-list__role">
                              320K 备用源{mp3Off ? '（mp3.enabled 总开关已关闭）' : `，对应 JSON 里的 mp3.providers[${i}].enabled`}
                            </span>
                          </span>
                          <span className={`set-dot${!off && !p.down ? ' set-dot--ok' : ''}`}>
                            {off ? (mp3Off ? '总开关已关' : '已禁用') : p.down ? '暂时不可用' : '已启用'}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                  <span className="set-row__hint">
                    以上每行各是一个独立开关：绿色「已启用」= 配置里开着且当前未被熔断；「暂时不可用」= 开着但连续失败被自动熔断（稍后自动恢复）；「已禁用」= 配置里 enabled 为 false。
                  </span>
                </>
              )}
              {srcState?.error && <p className="set-diag set-diag--bad">配置文件解析失败，当前沿用上一次有效配置：{srcState.error}</p>}
              <textarea
                className="set-textarea"
                value={srcText}
                onChange={(e) => setSrcText(e.target.value)}
                rows={12}
                spellCheck={false}
                aria-label="音源配置 JSON"
              />
              <div className="set-row__control">
                <button type="button" className="set-btn" onClick={loadSources} disabled={srcBusy}>
                  重新读取
                </button>
                <button
                  type="button"
                  className="set-btn set-btn--primary"
                  onClick={handleSaveSources}
                  disabled={srcBusy || !srcText.trim() || srcState?.writable === false}
                >
                  {srcBusy ? '处理中…' : '保存并生效'}
                </button>
              </div>
              {srcMsg && <p className={`set-diag${srcMsg.startsWith('已保存') ? ' set-diag--ok' : ' set-diag--bad'}`}>{srcMsg}</p>}
            </div>
          </section>

          <section className="set-group">
            <h3 className="set-group__title">音源接入</h3>
            <div className="set-row set-row--stack">
              <div className="set-row__text">
                <span className="set-row__label">已接入平台与能力</span>
                <span className="set-row__hint">
                  这里是全部已接入的服务（含解析 / 导入能力）。只有标注「搜索」的才是首页可选的搜索源；Solara 只负责单曲直链解析，汽水音乐只支持歌单分享链接导入。单曲按音质偏好经统一取链层解析（Solara FLAC / 320K MP3 备用源，均可配置）。
                </span>
              </div>
              <ul className="set-list">
                {platforms.length === 0 && <li className="set-list__item">正在获取…</li>}
                {platforms.filter((p) => p.connected).map((p) => (
                  <li className="set-list__item" key={p.id}>
                    <span className="set-list__name">
                      {p.name}
                      {p.role && <span className="set-list__role">{p.role}</span>}
                    </span>
                    <span className={`set-dot${p.connected ? ' set-dot--ok' : ''}`}>
                      {p.connected ? '已接入' : '未接入'}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          </section>

          <section className="set-group">
            <h3 className="set-group__title">连接自检</h3>
            <div className="set-row set-row--stack">
              <div className="set-row__text">
                <span className="set-row__label">音源连通性</span>
                <span className="set-row__hint">
                  真实请求各音乐源（DNS 解析 / 公网连通 / 上游搜索），定位「搜不到歌」是网络还是上游问题。
                  覆盖网易云、Solara 曲库跳板、JOOX、QQ 音乐和咪咕音乐。
                  「Solara 曲库跳板」只负责单曲直链解析（不是搜索源），自检会真实搜索并实际取一次直链（两段各 20 秒超时），
                  与播放 / 下载的取链口径一致；全部正常时会自动清除之前残留的「上游故障」提示与行标记。
                  自检结果只代表「此刻探测请求是否在限时内返回」，已解析并缓存的直链不会因此失效。
                </span>
              </div>
              <div className="set-row__control">
                <button type="button" className="set-btn" onClick={runDiag} disabled={diagLoading}>
                  {diagLoading ? '检测中…' : '开始自检'}
                </button>
              </div>
              {diagError && <p className="set-diag set-diag--bad">自检失败：{diagError}</p>}
              {diag && (
                <div className="set-diag-block">
                  <p className={`set-diag${diag.deep.allOk ? ' set-diag--ok' : ' set-diag--bad'}`}>
                    {diag.deep.allOk ? '全部正常' : '检测到问题'}
                  </p>
                  {diag.deep.verdict.map((v, i) => (
                    <p className="set-diag__line" key={`v${i}`}>{v}</p>
                  ))}
                  <ul className="set-list">
                    {diagRows.map((r) => (
                      <li className="set-list__item" key={r.label}>
                        <span title={r.hint}>{r.label}</span>
                        <span className={`set-dot${r.ok ? ' set-dot--ok' : ''}`} title={r.hint}>{r.detail}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </section>
        </div>
      </aside>
    </>
  );
}
