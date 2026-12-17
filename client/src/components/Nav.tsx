/** 品牌标：暖橙渐变小方块 + 五根向中心聚拢的声波柱（呼应「聚音」：多源声音汇聚成一段旋律） */
function LogoMark() {
  return (
    <svg className="wordmark__logo" viewBox="0 0 40 40" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="mh-logo-bg" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="var(--color-accent)" />
          <stop offset="1" stopColor="var(--color-accent-2)" />
        </linearGradient>
      </defs>
      <rect x="1" y="1" width="38" height="38" rx="11" fill="url(#mh-logo-bg)" />
      <rect x="1.5" y="1.5" width="37" height="37" rx="10.5" fill="none" stroke="rgba(255,255,255,0.22)" strokeWidth="1" />
      <g fill="var(--color-accent-ink)">
        <rect x="3.8" y="16" width="4.4" height="8" rx="2.2" />
        <rect x="10.8" y="12.5" width="4.4" height="15" rx="2.2" />
        <rect x="17.8" y="8" width="4.4" height="24" rx="2.2" />
        <rect x="24.8" y="13.5" width="4.4" height="13" rx="2.2" />
        <rect x="31.8" y="16" width="4.4" height="8" rx="2.2" />
      </g>
    </svg>
  );
}

export default function Nav({ drawerOpen = false }: { drawerOpen?: boolean }) {
  return (
    <div className={drawerOpen ? 'app-top app-top--pushed' : 'app-top'}>
      <nav className="nav-pill" aria-label="主导航">
        <span className="wordmark">
          <LogoMark />
          聚音
          <span className="wordmark__kicker">MusicHub</span>
        </span>
      </nav>
    </div>
  );
}
