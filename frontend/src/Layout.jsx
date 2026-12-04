import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { Suspense, useEffect, useState } from 'react';
import { useAuth } from './AuthContext';
import { api } from './api';
import { getBranding, applyTabBranding } from './branding';
import { themeProps } from './theme';
import { isExecutive, isStaff, isAccounting, navAllowed } from './utils';
import { IconDashboard, IconList, IconBuilding, IconTable, IconClock, IconAlert, IconHash, IconActivity, IconCalendar, IconLogout, IconReceipt, IconHeart, IconSettings, IconUsers, IconCoins, IconBranches, IconWallet, IconBook, IconChecklist, IconPenPlus, IconAudit, IconUndo } from './icons';

// The Ledger grid has 15 columns; below this window width the sidebar folds away on it so they fit.
const LEDGER_NARROW_PX = 1700;

const NAV_GROUPS = [
  {
    items: [
      { to: '/', label: 'Dashboard', end: true, Icon: IconDashboard },
      { to: '/summary', label: 'Summary', Icon: IconList },
      { to: '/reports-by-month', label: 'Reports by Month', Icon: IconCalendar },
      { to: '/combined', label: 'HMO · Both Branches', Icon: IconBranches },
    ],
  },
  {
    label: 'Accounts',
    items: [
      { to: '/companies', label: 'Companies', Icon: IconBuilding },
      { to: '/hmos', label: 'HMOs', Icon: IconHeart },
      { to: '/company-charges', label: 'Company Charges', Icon: IconCoins },
      { to: '/billing', label: 'Billing', Icon: IconReceipt },
      { to: '/ledger', label: 'Ledger', Icon: IconTable },
      { to: '/discounts', label: 'Discounts', Icon: IconCoins },
      { to: '/deductions', label: 'Deductions Report', Icon: IconList },
    ],
  },
  {
    label: 'Collections',
    items: [
      { to: '/aging', label: 'Aging Report', Icon: IconClock },
      { to: '/past-due', label: 'Past Due', Icon: IconAlert },
      { to: '/soa-tracker', label: 'SOA Tracker', Icon: IconHash },
      { to: '/monitoring', label: 'Monitoring', Icon: IconActivity },
    ],
  },
];

// Payables module (admin): Cash Position is the dashboard, Main is automatic but editable, Running Payables is the source list
const PAYABLES_NAV_GROUPS = [
  {
    items: [
      { to: '/payables/cash-position', label: 'Cash Position', Icon: IconWallet },
      { to: '/payables/main', label: 'Main', Icon: IconBook },
    ],
  },
  {
    label: 'Payables',
    items: [
      { to: '/payables/running', label: 'Running Payables', Icon: IconChecklist },
      { to: '/payables/pdc', label: 'PDC Tracker', Icon: IconCalendar },
      { to: '/payables/record', label: 'Payment Record', Icon: IconPenPlus },
    ],
  },
  {
    label: 'Setup',
    items: [
      { to: '/payables/titles', label: 'Account Titles', Icon: IconList },
    ],
  },
];

// Undo for deletes: Admin, Executive and Accounting (an Accounting user only sees what they deleted themselves)
const DELETED_GROUP = { label: 'Safety', items: [{ to: '/deleted', label: 'Recently deleted', Icon: IconUndo }] };

// Admin accounts also get Settings
const SETTINGS_GROUP = {
  label: 'System',
  items: [
    { to: '/users', label: 'Users', Icon: IconUsers },
    { to: '/audit', label: 'Audit log', Icon: IconAudit },
    { to: '/branches', label: 'Branches', Icon: IconBranches },
    { to: '/settings', label: 'Settings', Icon: IconSettings },
  ],
};

// Staff accounts: dashboard, monthly report, companies + HMOs (view only) and the ledger (all companies)
const STAFF_NAV_GROUPS = [
  {
    items: [
      { to: '/', label: 'Dashboard', end: true, Icon: IconDashboard },
      { to: '/reports-by-month', label: 'Reports by Month', Icon: IconCalendar },
    ],
  },
  {
    label: 'Accounts',
    items: [
      { to: '/companies', label: 'Companies', Icon: IconBuilding },
      { to: '/hmos', label: 'HMOs', Icon: IconHeart },
      { to: '/company-charges', label: 'Company Charges', Icon: IconCoins },
      { to: '/billing', label: 'Billing', Icon: IconReceipt },
      { to: '/ledger', label: 'Ledger', Icon: IconTable },
      { to: '/discounts', label: 'Discounts', Icon: IconCoins },
      { to: '/deductions', label: 'Deductions Report', Icon: IconList },
    ],
  },
];

// Owner / accounting accounts: reports only
const EXEC_NAV_GROUPS = [
  {
    items: [
      { to: '/', label: 'Dashboard', end: true, Icon: IconDashboard },
    ],
  },
  {
    label: 'Reports',
    items: [
      { to: '/summary', label: 'Past Due Summary', Icon: IconList },
      { to: '/past-due', label: 'Past Due by Company', Icon: IconAlert },
      { to: '/aging', label: 'Aging Report', Icon: IconClock },
      { to: '/reports-by-month', label: 'Reports by Month', Icon: IconCalendar },
    ],
  },
  {
    label: 'Accounts',
    items: [
      { to: '/ledger', label: 'Ledger', Icon: IconTable },
      { to: '/discounts', label: 'Discounts', Icon: IconCoins },
      { to: '/deductions', label: 'Deductions Report', Icon: IconList },
    ],
  },
  {
    label: 'System',
    items: [
      { to: '/branches', label: 'Branches', Icon: IconBranches },
      { to: '/users', label: 'Users', Icon: IconUsers },
      { to: '/audit', label: 'Audit log', Icon: IconAudit },
    ],
  },
];

// Executive accounts also keep Branches and Users (their other pages follow Sidebar access)
const EXEC_SYSTEM_GROUP = EXEC_NAV_GROUPS[EXEC_NAV_GROUPS.length - 1];

export default function Layout() {
  const { user, logout } = useAuth();
  const brand = getBranding(user);
  const displayName = brand.displayName;
  // Sidebar: full (with logo) by default. "Collapse sidebar" hides the labels
  // and is remembered. On a company's Ledger (15 columns) the sidebar
  // collapses automatically on laptop-size windows so the grid fits; the
  // expand button still brings it back.
  const location = useLocation();
  // Admin only: a reminder when no backup was taken for 7 days (Settings -> Backup)
  const [bk, setBk] = useState(null);
  const [bkHidden, setBkHidden] = useState(() => { try { return sessionStorage.getItem('bk_hide') === '1'; } catch { return false; } });
  useEffect(() => {
    if (!user?.is_admin_role) return undefined;
    const load = () => api.getBackupInfo().then((r) => setBk(r.data)).catch(() => {});
    load();
    window.addEventListener('backup-done', load);
    return () => window.removeEventListener('backup-done', load);
  }, [user?.is_admin_role]);
  const bkDue = !!bk && !bkHidden && (bk.days === null || bk.days >= 7) && location.pathname !== '/settings';
  const navigate = useNavigate();
  const inPayables = location.pathname.startsWith('/payables');
  // Admin always has both modules; other roles get the Payables tab only when Sidebar access gives them a Payables page
  const payablesPages = ['/payables/cash-position', '/payables/main', '/payables/running', '/payables/pdc', '/payables/record', '/payables/titles'].filter((p) => navAllowed(user, p));
  const showModuleToggle = user?.role === 'admin' || payablesPages.length > 0;
  function switchModule(mod) {
    if (mod === 'payables') {
      navigate(payablesPages[0] || '/payables/cash-position'); // Payables opens on Cash Position (or the first page this person may use)
    } else {
      navigate('/');
    }
  }
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem('rv_sidebar_collapsed') === '1'; } catch { return false; }
  });
  const [narrow, setNarrow] = useState(() => window.innerWidth < LEDGER_NARROW_PX);
  const [ledgerExpanded, setLedgerExpanded] = useState(false);
  const [drawer, setDrawer] = useState(false); // phone: slide-out menu
  useEffect(() => { setDrawer(false); }, [location.pathname, location.search]);
  useEffect(() => {
    if (!drawer) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') setDrawer(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawer]);
  useEffect(() => {
    const onResize = () => setNarrow(window.innerWidth < LEDGER_NARROW_PX);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const onLedgerGrid = location.pathname === '/ledger' && new URLSearchParams(location.search).has('company_id');
  useEffect(() => {
    applyTabBranding(brand);
    return () => applyTabBranding(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [brand.name, brand.initial, brand.color]);

  const autoCollapse = onLedgerGrid && narrow && !ledgerExpanded;
  const isCollapsed = collapsed || autoCollapse;

  function toggleCollapsed() {
    if (isCollapsed && !collapsed) { setLedgerExpanded(true); return; } // expand the auto-collapsed ledger view
    const next = !collapsed;
    if (next) setLedgerExpanded(false);
    setCollapsed(next);
    try { localStorage.setItem('rv_sidebar_collapsed', next ? '1' : '0'); } catch { /* ignore */ }
  }

  return (
    <div className={`shell${isCollapsed ? ' is-collapsed' : ''}${drawer ? ' drawer-open' : ''}`}>
      <header className="mobile-bar">
        <button type="button" className="mobile-menu-btn" onClick={() => setDrawer(true)} aria-label="Open menu" aria-expanded={drawer}>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M4 6h16M4 12h16M4 18h16" /></svg>
        </button>
        <span className="mobile-bar-title">{brand.name}</span>
      </header>
      <div className="drawer-backdrop" onClick={() => setDrawer(false)} />
      <aside className="sidebar" data-tone={themeProps(user?.theme).tone} style={themeProps(user?.theme).style}>
        {brand.logo ? (
          <div className="brand brand-custom" data-initial={brand.initial} style={{ '--brand-color': brand.color }} title={brand.name}>
            <div className="brand-logo-card">
              <img src={brand.logo} alt={brand.name} />
            </div>
          </div>
        ) : (
          <div className="brand" title={brand.name}>
            <div className="brand-text">
              <div className="brand-name">{brand.name}</div>
              <div className="brand-sub">{inPayables ? 'Payables' : 'Receivables'}</div>
            </div>
            <span className="brand-short" aria-hidden="true">{brand.name.split(' ').find((w) => w.length > 1 && w === w.toUpperCase()) || brand.name.charAt(0)}</span>
          </div>
        )}
        {showModuleToggle && (
          <div className="module-toggle" role="tablist" aria-label="Module">
            <button type="button" role="tab" aria-selected={!inPayables} className={'module-seg receivables' + (!inPayables ? ' active' : '')} onClick={() => switchModule('receivables')} title="Receivables">
              <span>Receivables</span>
            </button>
            <button type="button" role="tab" aria-selected={inPayables} className={'module-seg payables' + (inPayables ? ' active' : '')} onClick={() => switchModule('payables')} title="Payables">
              <span>Payables</span>
            </button>
          </div>
        )}
        <nav className="sidebar-nav">
          {[...(inPayables && showModuleToggle ? PAYABLES_NAV_GROUPS : isExecutive(user) ? [...NAV_GROUPS, EXEC_SYSTEM_GROUP] : isStaff(user) ? NAV_GROUPS : isAccounting(user) ? NAV_GROUPS : user?.is_admin ? [...NAV_GROUPS, SETTINGS_GROUP] : NAV_GROUPS), ...(isExecutive(user) || isAccounting(user) || user?.is_admin ? [DELETED_GROUP] : [])]
            .map((g) => ({ ...g, items: g.items.filter((it) => navAllowed(user, it.to)) })).filter((g) => g.items.length).map((group, i) => (
            <div key={i} style={{ display: 'contents' }}>
              {group.label && <div className="nav-group-label">{group.label}</div>}
              {group.items.map(({ to, label, end, Icon }) => (
                <NavLink
                  key={to}
                  to={to}
                  end={end}
                  title={label}
                  className={({ isActive }) => 'nav-link' + (isActive ? ' active' : '')}
                >
                  <Icon />
                  <span>{label}</span>
                </NavLink>
              ))}
            </div>
          ))}
        </nav>
        <div className="sidebar-footer">
          <button className="collapse-btn" onClick={toggleCollapsed} title={isCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m15 18-6-6 6-6" /><path d="m21 18-6-6 6-6" opacity="0.5" /></svg>
            Collapse sidebar
          </button>
          <div className="sidebar-account">
            <div className="avatar" aria-hidden="true">{displayName.charAt(0).toUpperCase()}</div>
            <div>
              <div className="sidebar-user">{displayName}</div>
              <div className="sidebar-role">{isExecutive(user) ? 'Executive · view only' : isStaff(user) ? 'Staff' : isAccounting(user) ? 'Accounting · all branches' : user?.is_admin ? 'Admin · all branches' : `${user?.username} branch`}</div>
            </div>
          </div>
          <button className="logout-btn" onClick={logout} title="Log out"><IconLogout /> Log out</button>
        </div>
      </aside>
      <main className="main">
        {bkDue && (
          <div className="bk-banner" role="status">
            <span>{bk.days === null ? 'No backup has been taken yet.' : `No backup for ${bk.days} days.`}</span>
            <NavLink to="/settings#backup" className="bk-banner-link">Back up now</NavLink>
            <button type="button" className="bk-banner-x" aria-label="Hide for now" title="Hide for now"
              onClick={() => { setBkHidden(true); try { sessionStorage.setItem('bk_hide', '1'); } catch { /* ignore */ } }}>×</button>
          </div>
        )}
        <Suspense fallback={<div className="loading-state">Loading…</div>}>
          <Outlet />
        </Suspense>
        <footer className="app-credit">Receivables Management System · Designed and developed by Bless Florentino</footer>
      </main>
    </div>
  );
}