import type { Song } from '../types';
import { PlayIcon, DownloadIcon, CloseIcon, MinimizeIcon, ExpandIcon } from './Icons';
import { formatDuration, coverUrl } from '../api';

interface PlayerBarProps {
  song: Song | null;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  isDownloading: boolean;
  /** 歌单抽屉打开时，播放条左移避让、抬升到遮罩之上，确保进度条始终可见可拖 */
  drawerOpen?: boolean;
  /** 缩小态：收成右下角迷你胶囊（封面 + 歌名 + 播放/展开/关闭），避免遮挡正文 */
  minimized?: boolean;
  onTogglePlay: () => void;
  onSeek: (seconds: number) => void;
  onDownload: () => void;
  onMinimize: () => void;
  onRestore: () => void;
  onClose: () => void;
}

export default function PlayerBar({
  song, isPlaying, currentTime, duration, isDownloading, drawerOpen, minimized,
  onTogglePlay, onSeek, onDownload, onMinimize, onRestore, onClose,
}: PlayerBarProps) {
  if (!song) return null;

  // 缩小态：只保留最小可操控集合，位置收在右下角，不再横贯整屏
  if (minimized) {
    return (
      <div
        className={`player player--mini${drawerOpen ? ' player--shifted' : ''}`}
        role="region"
        aria-label="播放器（已缩小）"
      >
        {song.cover ? (
          <img className="player__cover player__cover--mini" src={coverUrl(song.cover)} alt="" />
        ) : (
          <div className="player__cover player__cover--mini" aria-hidden />
        )}
        <span className="player__title player__mini-title">{song.title}</span>
        <div className="player__mini-actions">
          <button
            type="button"
            className="icon-btn icon-btn--ghost icon-btn--sm"
            onClick={onTogglePlay}
            aria-label={isPlaying ? '暂停' : '播放'}
            title={isPlaying ? '暂停' : '播放'}
          >
            {isPlaying ? <PauseGlyph /> : <PlayIcon />}
          </button>
          <button
            type="button"
            className="icon-btn icon-btn--ghost icon-btn--sm"
            onClick={onRestore}
            aria-label="展开播放栏"
            title="展开播放栏"
          >
            <ExpandIcon />
          </button>
          <button
            type="button"
            className="icon-btn icon-btn--ghost icon-btn--sm"
            onClick={onClose}
            aria-label="关闭播放栏"
            title="关闭播放栏"
          >
            <CloseIcon />
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className={`player${drawerOpen ? ' player--shifted' : ''}`} role="region" aria-label="播放器">
      <div className="player__left">
        {song.cover ? (
          <img className="player__cover" src={coverUrl(song.cover)} alt="" />
        ) : (
          <div className="player__cover" aria-hidden />
        )}
        <div className="player__text">
          <p className="player__title">{song.title}</p>
          <p className="player__artist">{song.artist}</p>
        </div>
      </div>

      <div className="player__center">
        <button
          type="button"
          className="icon-btn"
          onClick={onTogglePlay}
          aria-label={isPlaying ? '暂停' : '播放'}
        >
          {isPlaying ? <PauseGlyph /> : <PlayIcon />}
        </button>
        <span className="player__time">{formatDuration(currentTime * 1000)}</span>
        <input
          className="seek"
          type="range"
          min={0}
          max={Math.floor(duration || 0)}
          value={Math.floor(currentTime)}
          onChange={(e) => onSeek(Number(e.target.value))}
          aria-label="播放进度"
        />
        <span className="player__time">{formatDuration(duration * 1000)}</span>
      </div>

      <div className="player__right">
        <button
          type="button"
          className="icon-btn icon-btn--ghost"
          onClick={onDownload}
          disabled={isDownloading}
          aria-label={`下载 ${song.title}`}
        >
          {isDownloading ? <span className="spinner" /> : <DownloadIcon />}
        </button>
        <button
          type="button"
          className="icon-btn icon-btn--ghost"
          onClick={onMinimize}
          aria-label="缩小播放栏"
          title="缩小播放栏"
        >
          <MinimizeIcon />
        </button>
        <button
          type="button"
          className="icon-btn icon-btn--ghost"
          onClick={onClose}
          aria-label="关闭播放栏"
          title="关闭播放栏"
        >
          <CloseIcon />
        </button>
      </div>
    </div>
  );
}

function PauseGlyph() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden focusable={false}>
      <rect x="6" y="5" width="4" height="14" rx="1" fill="currentColor" />
      <rect x="14" y="5" width="4" height="14" rx="1" fill="currentColor" />
    </svg>
  );
}
