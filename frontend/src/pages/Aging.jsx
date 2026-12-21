import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api';
import { peso, fdate, isExecutive } from '../utils';
import { useAuth } from '../AuthContext';

// Quick picks. Custom From/To boxes can express any other range.
const PRESETS = [
  { label: 'All', from: '', to: '' },
  { label: '1–30', from: '1', to: '30' },
  { label: '31–60', from: '31', to: '60' },
  { label: '61–90', from: '61', to: '90' },
  { label: '91 and up', from: '91', to: '' },
];

// one colour class per bucket, from calm (not yet due) to serious (over 90 days)
const BUCKET_CLS = { 'Not Yet Due': 'ag-ok', '0-30 days': 'ag-b1', '31-60 days': 'ag-b2', '61-90 days': 'ag-b3', 'Over 90 days': 'ag-b4', 'N/A': 'ag-na' };
const LATE = ['0-30 days', '31-60 days', '61-90 days', 'Over 90 days'];
const GROUPS = [
  { key: 'CHARGE', label: 'Charge to Company' },
  { key: 'HMO', label: 'HMO' },
  { key: 'OTHER', label: 'Other companies' },
];
const groupKey = (row) => (row.account_type === 'HMO' ? 'HMO' : row.account_type === 'CHARGE' ? 'CHARGE' : 'OTHER');
const pct = (part, whole) => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : '0%');
const lateSum = (b) => LATE.reduce((t, l) => t + (Number(b[l]) || 0), 0);

function describeRange(from, to) {
  const f = from !== '' ? Number(from) : null;
  const t = to !== '' ? Number(to) : null;
  if (f === null && t === null) return '';
  if (f !== null && t !== null) return `${Math.min(f, t)}–${Math.max(f, t)} days past due`;
  if (f !== null) return `${f} days past due or more`;
  return `up to ${t} days past due`;
}

export default function Aging() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const readOnly = isExecutive(user);
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(null); // { company, bucket }: the company whose entries are showing
  const reqId = useRef(0);

  useEffect(() => {
    const id = ++reqId.current;
    setBusy(true);
    const t = setTimeout(() => {
      api.getAging({ days_from: from, days_to: to })
        .then((r) => { if (id === reqId.current) { setData(r.data); setErr(''); } })
        .catch((e) => { if (id === reqId.current) setErr(e.message); })
        .finally(() => { if (id === reqId.current) setBusy(false); });
    }, 300);
    return () => clearTimeout(t);
  }, [from, to]);

  const rangeActive = from !== '' || to !== '';

  const allLabels = data ? Object.keys(data.buckets) : [];
  const naCount = data ? data.buckets['N/A']?.count || 0 : 0;
  // N/A only shows when something is in it; with a custom range, columns with nothing in them are dropped too.
  const bucketLabels = allLabels.filter((l) => (l === 'N/A' ? naCount > 0 : !rangeActive || data.buckets[l].count > 0));

  // companies grouped under HMO / Charge to Company, the longest overdue first
  const groups = useMemo(() => {
    if (!data) return [];
    const labels = Object.keys(data.buckets);
    return GROUPS.map((g) => {
      const rows = data.by_company
        .filter((r) => groupKey(r) === g.key && (!rangeActive || r.total > 0))
        .sort((a, b) => (b.max_days ?? -1) - (a.max_days ?? -1) || b.total - a.total);
      const sub = Object.fromEntries(labels.map((l) => [l, rows.reduce((t, r) => t + (Number(r[l]) || 0), 0)]));
      sub.total = rows.reduce((t, r) => t + r.total, 0);
      return { ...g, rows, sub };
    }).filter((g) => g.rows.length > 0);
  }, [data, rangeActive]);

  const entriesByCompany = useMemo(() => {
    const m = new Map();
    for (const e of data?.entries || []) {
      if (!m.has(e.company)) m.set(e.company, []);
      m.get(e.company).push(e);
    }
    for (const list of m.values()) list.sort((a, b) => (b.days ?? -99999) - (a.days ?? -99999) || b.balance - a.balance);
    return m;
  }, [data]);

  if (err && !data) return <div className="flash flash-error">{err}</div>;
  if (!data) return <div className="loading-state">Loading aging report…</div>;

  const rangeText = describeRange(from, to);
  const exportQs = rangeActive
    ? `&days_from=${encodeURIComponent(from)}&days_to=${encodeURIComponent(to)}`
    : '';

  const matchCount = allLabels.reduce((s, l) => s + data.buckets[l].count, 0);
  const matchTotal = allLabels.reduce((s, l) => s + data.buckets[l].total, 0);
  const lateTotal = LATE.reduce((s, l) => s + (data.buckets[l]?.total || 0), 0);
  const lateCount = LATE.reduce((s, l) => s + (data.buckets[l]?.count || 0), 0);
  const notDue = data.buckets['Not Yet Due']?.total || 0;
  const cols = bucketLabels.length + 3; // company + buckets + past due + total

  const isPreset = (p) => p.from === from && p.to === to;
  function clear() { setFrom(''); setTo(''); }
  const toggle = (company, bucket) => setOpen((o) => (o && o.company === company && o.bucket === bucket ? null : { company, bucket }));
  const openEntry = (e) => { if (!readOnly) navigate(`/ledger?company_id=${e.company_id}&entry=${e.id}`); };

  const rule = data.follow_billing
    ? 'due date = its own Due Date, else its Billing Date, the same as Reports by Month'
    : `due date = its own Due Date, else billing month + ${data.payment_terms ?? 2} month${(data.payment_terms ?? 2) === 1 ? '' : 's'} payment terms${data.grace_days > 0 ? ` + ${data.grace_days} days (grace period)` : ', no grace period'}`;

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>Aging Report</h1>
          <div className="subtitle">Outstanding receivables grouped by days past due ({rule}). Click a company to see its entries.</div>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <a className="btn btn-secondary" href={`/export_csv.php?type=aging${exportQs}`}>Export CSV</a>
          <a className="btn btn-secondary" href={`/export_xlsx.php?type=aging${exportQs}`}>Export XLSX</a>
        </div>
      </div>

      <div className="panel">
        <div className="range-filter">
          <div className="form-group">
            <label>Days past due</label>
            <div className="range-inputs">
              <input
                type="number" min="0" inputMode="numeric" placeholder="From"
                aria-label="Days past due, from" value={from}
                onChange={(e) => setFrom(e.target.value)}
              />
              <span className="range-dash" aria-hidden="true">to</span>
              <input
                type="number" min="0" inputMode="numeric" placeholder="To"
                aria-label="Days past due, to" value={to}
                onChange={(e) => setTo(e.target.value)}
              />
            </div>
          </div>

          <div className="form-group">
            <label>Quick pick</label>
            <div className="chip-row">
              {PRESETS.map((p) => (
                <button
                  key={p.label} type="button"
                  className={`chip${isPreset(p) ? ' active' : ''}`}
                  aria-pressed={isPreset(p)}
                  onClick={() => { setFrom(p.from); setTo(p.to); }}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>

          {rangeActive && <button className="btn btn-secondary" onClick={clear}>Clear range</button>}
        </div>

        {rangeActive && (
          <div className="range-result" aria-live="polite">
            Showing <strong>{rangeText}</strong> — {matchCount} {matchCount === 1 ? 'entry' : 'entries'},{' '}
            <strong className="num">{peso(matchTotal)}</strong> outstanding{busy ? ' …' : ''}
          </div>
        )}
        {err && <div className="flash flash-error" style={{ marginTop: 14, marginBottom: 0 }}>{err}</div>}
      </div>

      <div className="ag-kpis">
        {allLabels.filter((l) => l !== 'N/A').map((label) => {
          const b = data.buckets[label];
          return (
            <div className={`ag-kpi ${BUCKET_CLS[label]}${rangeActive && b.count === 0 ? ' is-dim' : ''}`} key={label}>
              <div className="ag-kpi-label">{label}</div>
              <div className="ag-kpi-value">{peso(b.total)}</div>
              <div className="ag-kpi-sub">{b.count} {b.count === 1 ? 'entry' : 'entries'} · {pct(b.total, matchTotal)} of total</div>
            </div>
          );
        })}
        <div className="ag-kpi ag-kpi-late">
          <div className="ag-kpi-label">Total past due</div>
          <div className="ag-kpi-value">{peso(lateTotal)}</div>
          <div className="ag-kpi-sub">{lateCount} {lateCount === 1 ? 'entry' : 'entries'} · {pct(lateTotal, matchTotal)} of total</div>
        </div>
      </div>

      <div className="panel ag-panel">
        <h2>Outstanding balance by company and aging bucket</h2>
        <div className="table-wrap">
          <table className="data-table ag-table">
            <thead>
              <tr>
                <th>Company</th>
                {bucketLabels.map((l) => <th key={l} className={`text-right ag-h ${BUCKET_CLS[l]}`}>{l}</th>)}
                <th className="text-right ag-h ag-h-late">Past due</th>
                <th className="text-right">Total</th>
              </tr>
            </thead>
            <tbody>
              {groups.length === 0 && (
                <tr>
                  <td colSpan={cols} className="empty-state">
                    {rangeActive ? `Nothing outstanding for ${rangeText}.` : 'No outstanding balances — everything is collected!'}
                  </td>
                </tr>
              )}
              {groups.map((g) => (
                <Fragment key={g.key}>
                  <tr className="ag-group"><td colSpan={cols}>{g.label} <span>{g.rows.length} account{g.rows.length === 1 ? '' : 's'}</span></td></tr>
                  {g.rows.map((row) => {
                    const isOpen = open && open.company === row.company;
                    const list = isOpen ? (entriesByCompany.get(row.company) || []).filter((e) => !open.bucket || e.bucket === open.bucket) : [];
                    return (
                      <Fragment key={row.company}>
                        <tr className={`ag-row${isOpen ? ' is-open' : ''}`} onClick={() => toggle(row.company, null)}>
                          <td>
                            <span className="ag-co"><i aria-hidden="true">{isOpen ? '▾' : '▸'}</i>{row.company}</span>
                            {row.max_days > 0 && <small className="ag-oldest">oldest {row.max_days} days</small>}
                          </td>
                          {bucketLabels.map((l) => (
                            <td key={l} className={`text-right num${row[l] > 0 ? '' : ' zero'}`}>
                              {row[l] > 0
                                ? <button type="button" className={`ag-amt ${BUCKET_CLS[l]}`} title="Show these entries" onClick={(e) => { e.stopPropagation(); toggle(row.company, l); }}>{peso(row[l])}</button>
                                : '—'}
                            </td>
                          ))}
                          <td className={`text-right num ag-late-cell${lateSum(row) > 0 ? '' : ' zero'}`}>{lateSum(row) > 0 ? peso(lateSum(row)) : '—'}</td>
                          <td className="text-right num" style={{ fontWeight: 700 }}>{peso(row.total)}</td>
                        </tr>
                        {isOpen && (
                          <tr className="ag-detail">
                            <td colSpan={cols}>
                              <div className="ag-detail-head">
                                <b>{row.company}</b>
                                <span>{open.bucket ? open.bucket : 'All entries'} · {list.length} {list.length === 1 ? 'entry' : 'entries'}</span>
                                {open.bucket && <button type="button" className="ag-link" onClick={() => toggle(row.company, null)}>Show all</button>}
                                {!readOnly && <em>Click an entry to open it in the Ledger</em>}
                              </div>
                              <table className="ag-entries">
                                <thead><tr><th>SOA number</th><th>Billing date</th><th>Due date</th><th className="text-right">Days past due</th><th className="text-right">Balance</th></tr></thead>
                                <tbody>
                                  {list.map((e) => (
                                    <tr key={e.id} className={readOnly ? '' : 'is-click'} onClick={() => openEntry(e)}>
                                      <td>{e.soa_number || '—'}</td>
                                      <td>{fdate(e.billing_date)}</td>
                                      <td>{fdate(e.due)}</td>
                                      <td className="text-right">{e.days === null ? 'N/A' : e.days > 0 ? <span className={`ag-days ${BUCKET_CLS[e.bucket]}`}>{e.days}</span> : <span className="ag-notdue">not yet due</span>}</td>
                                      <td className="text-right num">{peso(e.balance)}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                  <tr className="ag-sub">
                    <td>Subtotal · {g.label}</td>
                    {bucketLabels.map((l) => <td key={l} className="text-right num">{g.sub[l] > 0 ? peso(g.sub[l]) : '—'}</td>)}
                    <td className="text-right num">{lateSum(g.sub) > 0 ? peso(lateSum(g.sub)) : '—'}</td>
                    <td className="text-right num">{peso(g.sub.total)}</td>
                  </tr>
                </Fragment>
              ))}
            </tbody>
            {groups.length > 0 && (
              <tfoot>
                <tr>
                  <td>Grand total</td>
                  {bucketLabels.map((l) => <td key={l} className="text-right num">{peso(data.buckets[l].total)}</td>)}
                  <td className="text-right num">{peso(lateTotal)}</td>
                  <td className="text-right num">{peso(matchTotal)}</td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      </div>

      {groups.length > 0 && (
        <div className="ag-grand" role="status">
          <div><small>Total outstanding</small><b>{peso(matchTotal)}</b></div>
          <div><small>Not yet due</small><b>{peso(notDue)}</b></div>
          <div className="ag-grand-late"><small>Total past due</small><b>{peso(lateTotal)}</b></div>
        </div>
      )}
    </div>
  );
}