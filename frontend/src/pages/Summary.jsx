import { Fragment, useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { peso, fdate, AGING_BADGE, isExecutive, MONTHS, coveredLabel } from '../utils';
import { useAuth } from '../AuthContext';
import { billingYm, buildMonths, sumMonths, MonthTable } from '../MonthTable';

const SM_CSS = `
.sm-check { display: inline-flex; align-items: center; gap: 9px; height: 40px; padding: 0 14px 0 10px; border: 1.5px solid #cfdcd9; border-radius: 10px; background: #fff; font-size: 13px; font-weight: 600; color: #334; cursor: pointer; user-select: none; transition: border-color .12s, background .12s; }
.sm-check:hover { border-color: #0f7a6d; }
.sm-check input { position: absolute; opacity: 0; pointer-events: none; }
.sm-check .box { width: 20px; height: 20px; border-radius: 6px; border: 2px solid #9db3ae; background: #fff; display: grid; place-items: center; transition: background .12s, border-color .12s; flex: none; }
.sm-check .box svg { width: 13px; height: 13px; stroke: #fff; stroke-width: 3; fill: none; stroke-linecap: round; stroke-linejoin: round; opacity: 0; transform: scale(.6); transition: opacity .12s, transform .12s; }
.sm-check input:checked + .box { background: #0f7a6d; border-color: #0f7a6d; }
.sm-check input:checked + .box svg { opacity: 1; transform: scale(1); }
.sm-check:has(input:checked) { background: #e7f3f1; border-color: #0f7a6d; color: #0d5a52; }
.sm-check input:focus-visible + .box { outline: 3px solid rgba(15, 122, 109, .35); outline-offset: 1px; }
.sm-clear { display: inline-flex; align-items: center; gap: 7px; height: 40px; padding: 0 16px; border: 1.5px solid #e2b4ae; background: #fff; color: #b3261e; border-radius: 10px; font: inherit; font-size: 13px; font-weight: 700; cursor: pointer; transition: background .12s; }
.sm-clear:hover { background: #fdeceb; }
.sm-clear svg { width: 13px; height: 13px; stroke: currentColor; stroke-width: 2.6; fill: none; stroke-linecap: round; }
.sm-seg { display: inline-flex; height: 40px; padding: 3px; gap: 2px; border: 1px solid #cfdcd9; border-radius: 11px; background: #eef3f2; }
.sm-seg button { border: 0; background: transparent; padding: 0 16px; border-radius: 8px; font: inherit; font-size: 13px; font-weight: 700; color: #4b5d6b; cursor: pointer; white-space: nowrap; }
.sm-seg button.on { background: #fff; color: #0d5a52; box-shadow: 0 1px 3px rgba(0, 0, 0, .16); }
`;

const BUCKET_OPTIONS = [
  ['', 'All statuses'],
  ['not_yet_due', 'Not Yet Due'],
  ['0-30', '0-30 days'],
  ['31-60', '31-60 days'],
  ['61-90', '61-90 days'],
  ['over90', 'Over 90 days'],
];

function statusBadge(r) {
  if (r.is_paid) return <span className="badge badge-success ic-paid">Paid</span>;
  if (r.days === null || r.days === undefined) return <span className="badge badge-secondary ic-clock">N/A</span>;
  if (r.is_overdue) return <span className="badge badge-danger ic-overdue">{r.days} day{r.days === 1 ? '' : 's'} past due</span>;
  return <span className="badge badge-info ic-clock">{r.days} day{r.days === 1 ? '' : 's'} unpaid</span>;
}

// Overdue first (most days overdue), then not-yet-due (longest unpaid first), paid last.
function sortSummary(rows) {
  return [...rows].sort((a, b) => {
    if (a.is_paid !== b.is_paid) return a.is_paid ? 1 : -1;
    if (a.is_overdue !== b.is_overdue) return a.is_overdue ? -1 : 1;
    return (b.days || 0) - (a.days || 0);
  });
}

// Owner / accounting accounts only see past-due entries
const EXEC_BUCKET_OPTIONS = [
  ['', 'All past due'],
  ['0-30', '1-30 days late'],
  ['31-60', '31-60 days late'],
  ['61-90', '61-90 days late'],
  ['over90', 'Over 90 days late'],
];

export default function Summary() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const readOnly = isExecutive(user);
  const [companies, setCompanies] = useState([]);
  const [searchParams] = useSearchParams();
  const [companyId, setCompanyId] = useState(() => searchParams.get('company_id') || '');
  const [aging, setAging] = useState('');
  const defaultShowAll = !readOnly; // fully paid entries are included from the start (owner / accounting accounts only see past due anyway)
  const [showAll, setShowAll] = useState(defaultShowAll);
  const [q, setQ] = useState('');
  const [rows, setRows] = useState(null);
  const [err, setErr] = useState('');
  const [view, setView] = useState('entry'); // 'entry' = every entry, 'month' = totals for January - December
  const [year, setYear] = useState('');
  const [grouping, setGrouping] = useState('all'); // month view: 'all' = every company combined, 'company' = one block per company

  useEffect(() => { api.getCompanies().then((r) => setCompanies(r.data)); }, []);

  useEffect(() => {
    const t = setTimeout(() => {
      api.getSummary({ company_id: companyId, aging, show_all: showAll ? 1 : 0, q })
        .then((r) => setRows(sortSummary(r.data)))
        .catch((e) => setErr(e.message));
    }, 250);
    return () => clearTimeout(t);
  }, [companyId, aging, showAll, q]);

  // ---- Summary by month: the entries on screen (same filters) grouped by the month of the actual Covered Period ----
  const yearOf = billingYm;
  const years = useMemo(() => {
    const ys = new Set((rows || []).map((r) => yearOf(r)?.y).filter(Boolean));
    ys.add(new Date().getFullYear());
    return [...ys].sort((a, b) => b - a);
  }, [rows]);
  useEffect(() => {
    if (!rows || year) return;
    const now = new Date().getFullYear();
    const withData = rows.some((r) => yearOf(r)?.y === now);
    setYear(String(withData ? now : (years.find((y) => rows.some((r) => yearOf(r)?.y === y)) ?? now)));
  }, [rows]); // eslint-disable-line react-hooks/exhaustive-deps
  const monthRows = useMemo(() => buildMonths(rows, year), [rows, year]);
  // one block per company (only companies that have entries in the chosen year)
  const companyBlocks = useMemo(() => {
    const byCo = new Map();
    (rows || []).forEach((r) => {
      const key = r.company_id;
      if (!byCo.has(key)) byCo.set(key, { id: key, name: r.company_name || '—', account_type: r.account_type, list: [] });
      byCo.get(key).list.push(r);
    });
    return [...byCo.values()]
      .map((c) => ({ ...c, months: buildMonths(c.list, year) }))
      .filter((c) => c.months.some((m) => m.entries > 0))
      .sort((x, y) => x.name.localeCompare(y.name));
  }, [rows, year]);

  const filtersActive = companyId || aging || showAll !== defaultShowAll || q.trim() !== '';
  const selectedCompany = companies.find((c) => String(c.id) === String(companyId));

  const totalAmount = (rows || []).reduce((s, r) => s + Number(r.amount || 0), 0);
  const totalPaid = (rows || []).reduce((s, r) => s + Number(r.paid_amount || 0), 0);
  const totalDeduction = (rows || []).reduce((s, r) => s + Number(r.deduction || r.balance || 0), 0);
  const overdueCount = (rows || []).filter((r) => r.is_overdue).length;

  function clearFilters() {
    setCompanyId(''); setAging(''); setShowAll(defaultShowAll); setQ('');
  }

  return (
    <div>
      <style>{SM_CSS}</style>
      <div className="page-header">
        <div>
          <h1>{readOnly ? 'Past Due Summary' : 'Summary'}{selectedCompany ? ` — ${selectedCompany.name}` : ''}</h1>
          <div className="subtitle">
            {readOnly
              ? `Every past-due entry${selectedCompany ? '' : ' across all companies'} — what was billed, what was paid, what is still owed, and how late it is.`
              : `${showAll ? 'Every entry' : 'Every unpaid entry'}${selectedCompany ? '' : ' across all companies'} — billed, paid, deduction, and how long it's been outstanding.`}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" className={view === 'entry' ? 'btn' : 'btn btn-secondary'} onClick={() => setView('entry')}>By Entry</button>
          <button type="button" className={view === 'month' ? 'btn' : 'btn btn-secondary'} onClick={() => setView('month')}>Summary by Month</button>
        </div>
      </div>

      <div className="panel">
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <div className="table-search" style={{ maxWidth: 280 }}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="10.5" cy="10.5" r="6.5" /><path d="m20 20-4.3-4.3" /></svg>
            <input placeholder="Search company, comment, amount, date…" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          <div className="form-group">
            <label>Filter by company</label>
            <select className="select-inline" value={companyId} onChange={(e) => setCompanyId(e.target.value)}>
              <option value="">All companies</option>
              {companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </div>
          <div className="form-group">
            <label>Filter by status</label>
            <select className="select-inline" value={aging} onChange={(e) => setAging(e.target.value)}>
              {(readOnly ? EXEC_BUCKET_OPTIONS : BUCKET_OPTIONS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </div>
          {!readOnly && (
            <label className="sm-check">
              <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} />
              <span className="box"><svg viewBox="0 0 16 16"><path d="M3 8.5l3.2 3.2L13 4.8" /></svg></span>
              Include fully paid entries
            </label>
          )}
          {view === 'month' && (
            <div className="form-group">
              <label>Year</label>
              <select className="select-inline" value={year} onChange={(e) => setYear(e.target.value)}>
                {years.map((y) => <option key={y} value={y}>{y}</option>)}
              </select>
            </div>
          )}
          {filtersActive && <button type="button" className="sm-clear" onClick={clearFilters}><svg viewBox="0 0 16 16"><path d="M3 3l10 10M13 3L3 13" /></svg>Clear filters</button>}
        </div>
      </div>

      {err && <div className="flash flash-error">{err}</div>}

      {view === 'entry' && (
      <div className="kpi-grid">
        <div className="kpi-card accent-red">
          <div className="kpi-label">Past Due Entries</div>
          <div className="kpi-value">{overdueCount}</div>
          <div className="kpi-sub">
            {readOnly
              ? `across ${new Set((rows || []).map((r) => r.company_id)).size} companies${filtersActive ? ' (filtered)' : ''}`
              : `out of ${rows ? rows.length : '…'} ${showAll ? 'entries shown' : 'unpaid entries'}${filtersActive ? ' (filtered)' : ''}`}
          </div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Total Billed</div>
          <div className="kpi-value">{peso(totalAmount)}</div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Total Paid</div>
          <div className="kpi-value">{peso(totalPaid)}</div>
        </div>
        <div className="kpi-card accent-red">
          <div className="kpi-label">{readOnly ? 'Still Owed' : 'Total Deduction'}</div>
          <div className="kpi-value">{peso(totalDeduction)}</div>
        </div>
      </div>
      )}

      {view === 'month' && (
        <div className="panel">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 6 }}>
            <h2 style={{ margin: 0 }}>Summary by Month{selectedCompany ? ` — ${selectedCompany.name}` : ''} — {year}</h2>
            <div style={{ display: 'flex', gap: 10, alignItems: 'flex-end', flexWrap: 'wrap' }}>
              <div className="form-group" style={{ marginBottom: 0 }}>
                <label>Show</label>
                <div className="sm-seg">
                  <button type="button" className={grouping === 'all' && !companyId ? 'on' : ''} onClick={() => { setCompanyId(''); setGrouping('all'); }}>All accounts (combined)</button>
                  <button type="button" className={grouping === 'company' ? 'on' : ''} onClick={() => { setCompanyId(''); setGrouping('company'); }}>Each account (separate blocks)</button>
                </div>
              </div>
              <div className="form-group" style={{ minWidth: 200, marginBottom: 0 }}>
                <label>One account only</label>
                <select
                  className="select-inline"
                  value={companyId}
                  onChange={(e) => { setCompanyId(e.target.value); setGrouping('all'); }}
                >
                  <option value="">— none —</option>
                  <optgroup label="HMOs">
                    {companies.filter((c) => c.account_type === 'HMO').map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </optgroup>
                  <optgroup label="Company Charges">
                    {companies.filter((c) => c.account_type === 'CHARGE').map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </optgroup>
                  {companies.some((c) => c.account_type !== 'HMO' && c.account_type !== 'CHARGE') && (
                    <optgroup label="Companies">
                      {companies.filter((c) => c.account_type !== 'HMO' && c.account_type !== 'CHARGE').map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                    </optgroup>
                  )}
                </select>
              </div>
            </div>
          </div>
          <p style={{ fontSize: 12.5, color: 'var(--slate)', margin: '0 0 14px' }}>
            Entries grouped by the month of their actual Covered Period (click a month to see its entries; entries without a Covered Period are listed separately){showAll || readOnly ? '' : ', unpaid entries only (tick "Include fully paid entries" to count paid ones too)'}. The company, status and search filters above apply.
          </p>
          {!rows && <div className="empty-state">Loading…</div>}
          {rows && grouping === 'all' && (
            <MonthTable months={monthRows} totalLabel={`TOTAL ${year}`} owedLabel={readOnly ? 'Still Owed' : 'Deduction'} />
          )}
          {rows && grouping === 'company' && (
            companyBlocks.length === 0
              ? <div className="empty-state">No entries in {year}.</div>
              : [
                { key: 'hmo', title: 'HMOs', list: companyBlocks.filter((c) => c.account_type === 'HMO') },
                { key: 'charge', title: 'Company Charges', list: companyBlocks.filter((c) => c.account_type === 'CHARGE') },
                { key: 'co', title: 'Companies', list: companyBlocks.filter((c) => c.account_type !== 'HMO' && c.account_type !== 'CHARGE') },
              ].filter((g) => g.list.length > 0).map((g) => (
                <div key={g.key} style={{ marginBottom: 22 }}>
                  <h3 style={{ margin: '4px 0 8px', fontSize: 13, letterSpacing: '.06em', textTransform: 'uppercase', color: 'var(--slate)' }}>{g.title}</h3>
                  {g.list.map((c) => {
                    const t = sumMonths(c.months);
                    return (
                      <details key={c.id} open style={{ marginBottom: 16 }}>
                        <summary style={{ cursor: 'pointer', fontWeight: 700, fontSize: 15, padding: '8px 0', display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'baseline' }}>
                          <span style={{ color: 'var(--teal)' }}>{c.name}</span>
                          <span style={{ fontWeight: 500, fontSize: 12.5, color: 'var(--slate)' }}>
                            {t.entries} entr{t.entries === 1 ? 'y' : 'ies'} · billed {peso(t.billed)} · {readOnly ? 'still owed' : 'deduction'} {peso(t.owed)}
                          </span>
                        </summary>
                        <MonthTable months={c.months} totalLabel={`TOTAL ${c.name}`} owedLabel={readOnly ? 'Still Owed' : 'Deduction'} />
                      </details>
                    );
                  })}
                </div>
              ))
          )}
        </div>
      )}

      {view === 'entry' && (
      <div className="panel">
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Company</th><th>Covered Period</th><th className="text-right">Amount</th>
                <th className="text-right">Paid</th><th>Date Paid</th><th className="text-right">{readOnly ? 'Still Owed' : 'Deduction'}</th>
                <th>Comment</th><th>Status</th>
              </tr>
            </thead>
            <tbody>
              {!rows && <tr><td colSpan={8} className="empty-state">Loading…</td></tr>}
              {rows && rows.length === 0 && (
                <tr><td colSpan={8} className="empty-state">{filtersActive ? (q ? `No entries match "${q}".` : 'Nothing matches these filters.') : (readOnly ? 'Nothing is past due right now. 🎉' : 'Nothing outstanding right now. 🎉')}</td></tr>
              )}
              {rows && rows.map((r) => (
                <tr
                  key={r.id}
                  {...(readOnly ? {} : {
                    className: 'clickable-row',
                    title: 'Open this entry in the Ledger',
                    onClick: () => navigate(`/ledger?company_id=${r.company_id}&entry=${r.id}`),
                  })}
                >
                  <td className={readOnly ? '' : 'row-link'}>{r.company_name}</td>
                  <td>{coveredLabel(r.period_from, r.period_to, r.period_date) || 'No covered period'}</td>
                  <td className="text-right num">{peso(r.amount)}</td>
                  <td className="text-right num">{peso(r.paid_amount)}</td>
                  <td>{r.payment_date ? fdate(r.payment_date) : '—'}</td>
                  <td className="text-right num" style={{ fontWeight: 700 }}>{peso(r.deduction ?? r.balance)}</td>
                  <td>{r.deduction_remarks || '—'}</td>
                  <td>
                    {statusBadge(r)}{' '}
                    {!r.is_paid && <span className={`badge ${r.aging_bucket === 'Over 90 days' ? 'ic-over' : 'ic-clock'} ${AGING_BADGE[r.aging_bucket] || 'badge-secondary'}`}>{r.aging_bucket}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
            {rows && rows.length > 0 && (
              <tfoot>
                <tr>
                  <td></td><td style={{ fontWeight: 700 }}>TOTAL</td>
                  <td className="text-right num" style={{ fontWeight: 700 }}>{peso(totalAmount)}</td>
                  <td className="text-right num" style={{ fontWeight: 700 }}>{peso(totalPaid)}</td>
                  <td></td>
                  <td className="text-right num" style={{ fontWeight: 700 }}>{peso(totalDeduction)}</td>
                  <td></td><td></td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      </div>
      )}
    </div>
  );
}