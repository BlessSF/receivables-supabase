import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { peso } from '../utils';

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

// "2026-11" -> "November 2026", "2026-11-27" -> "November 27, 2026", "2026" -> "2026"
function seriesLabel(key, group) {
  if (group === 'year' || !/^\d{4}/.test(key)) return key;
  const [y, m, d] = key.split('-');
  return group === 'month' ? `${MONTH_NAMES[Number(m) - 1]} ${y}` : `${MONTH_NAMES[Number(m) - 1]} ${Number(d)}, ${y}`;
}

const COLS = [
  ['disc', 'Discount'],
  ['excess', 'Provider Excess'],
  ['concern', 'Concern Amount'],
];

export default function Deductions() {
  const [group, setGroup] = useState('month');
  const [basis, setBasis] = useState('billing');
  const [onlyWith, setOnlyWith] = useState(false);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');

  useEffect(() => {
    let live = true;
    api.getDeductions({ group, basis, from, to }).then((r) => { if (live) { setData(r.data); setErr(''); } }).catch((e) => live && setErr(e.message));
    return () => { live = false; };
  }, [group, basis, from, to]);

  const preset = (kind) => {
    const now = new Date();
    if (kind === 'today') { setFrom(ymd(now)); setTo(ymd(now)); setGroup('day'); }
    else if (kind === 'month') { setFrom(ymd(new Date(now.getFullYear(), now.getMonth(), 1))); setTo(ymd(new Date(now.getFullYear(), now.getMonth() + 1, 0))); setGroup('day'); }
    else if (kind === 'year') { setFrom(`${now.getFullYear()}-01-01`); setTo(`${now.getFullYear()}-12-31`); setGroup('month'); }
    else { setFrom(''); setTo(''); setGroup('month'); }
  };
  const activePreset = (() => {
    const now = new Date();
    if (!from && !to) return 'all';
    if (from === ymd(now) && to === ymd(now)) return 'today';
    if (from === ymd(new Date(now.getFullYear(), now.getMonth(), 1)) && to === ymd(new Date(now.getFullYear(), now.getMonth() + 1, 0))) return 'month';
    if (from === `${now.getFullYear()}-01-01` && to === `${now.getFullYear()}-12-31`) return 'year';
    return '';
  })();
  const maxSeries = useMemo(() => Math.max(1, ...(data?.series || []).map((x) => x.total)), [data]);

  if (err) return <div className="flash flash-error">{err}</div>;
  if (!data) return <div className="loading-state">Loading deductions…</div>;

  const pct = (v, total) => (total > 0 ? Math.round((v / total) * 1000) / 10 : 0);
  const money = (v) => (v > 0 ? peso(v) : <em style={{ opacity: 0.45 }}>—</em>);

  const CompanyTable = ({ title, rows: all, totals, kind }) => {
    const rows = onlyWith ? all.filter((r) => r.total > 0) : all;
    const withDed = all.filter((r) => r.total > 0).length;
    return (
      <div className="panel disc-panel">
        <div className={`disc-ph ${kind}`}><div><h2>{title}</h2><span>{withDed} of {all.length} with a deduction</span></div><strong className="num">{peso(totals.total)}</strong></div>
        {rows.length === 0 ? <div className="disc-none">{all.length === 0 ? 'None yet.' : 'No deductions for this filter.'}</div> : (
          <div className="table-wrap">
            <table className="data-table disc-table">
              <thead><tr><th>Name</th><th className="text-right">Entries</th>{COLS.map(([k, label]) => <th key={k} className="text-right">{label}</th>)}<th className="text-right">Total</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className={r.total > 0 ? '' : 'disc-zero'}>
                    <td><Link className="rep-link" to={`/ledger?company_id=${r.id}`} title="Open this account's ledger">{r.name}</Link></td>
                    <td className="text-right num">{r.entries}</td>
                    {COLS.map(([k]) => <td key={k} className="text-right num">{money(r[k])}</td>)}
                    <td className="text-right num disc-amt">{peso(r.total)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td>Total</td>
                  <td className="text-right num">{rows.reduce((t, r) => t + r.entries, 0)}</td>
                  {COLS.map(([k]) => <td key={k} className="text-right num">{peso(rows.reduce((t, r) => t + r[k], 0))}</td>)}
                  <td className="text-right num disc-amt">{peso(rows.reduce((t, r) => t + r.total, 0))}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </div>
    );
  };

  const periodName = group === 'day' ? 'day' : group === 'month' ? 'month' : 'year';
  const t = data.total;
  return (
    <div className="disc-page">
      <div className="page-header">
        <div>
          <h1>Deductions Report</h1>
          <div className="subtitle">Discount, Provider Excess and Concern Amount, per HMO and per company charge, by day, month or year</div>
        </div>
      </div>

      <div className="disc-filters">
        <div className="disc-seg" role="group" aria-label="Group by">
          {[['day', 'Day'], ['month', 'Month'], ['year', 'Year']].map(([k, label]) => (
            <button key={k} type="button" className={group === k ? 'on' : ''} onClick={() => setGroup(k)}>{label}</button>
          ))}
        </div>
        <div className="disc-seg" role="group" aria-label="Date used">
          {[['billing', 'Billing date'], ['payment', 'Payment date']].map(([k, label]) => (
            <button key={k} type="button" className={basis === k ? 'on' : ''} onClick={() => setBasis(k)}>{label}</button>
          ))}
        </div>
        <label><span>From</span><input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
        <label><span>To</span><input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label>
        <label className="disc-check"><input type="checkbox" checked={onlyWith} onChange={(e) => setOnlyWith(e.target.checked)} /><span>Only those with a deduction</span></label>
        <div className="disc-presets" role="group" aria-label="Quick range">
          {[['today', 'Today'], ['month', 'This month'], ['year', 'This year'], ['all', 'All time']].map(([k, label]) => (
            <button key={k} type="button" className={activePreset === k ? 'on' : ''} onClick={() => preset(k)}>{label}</button>
          ))}
        </div>
      </div>

      <div className="disc-kpis" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))' }}>
        <div className="disc-kpi main">
          <span>Total deductions</span>
          <strong>{peso(t.total)}</strong>
          <small>{data.count} entr{data.count === 1 ? 'y' : 'ies'} with a deduction</small>
        </div>
        {COLS.map(([k, label]) => (
          <div className="disc-kpi" key={k}>
            <span>{label}</span>
            <strong>{peso(t[k])}</strong>
            <small>{pct(t[k], t.total)}% of the total</small>
          </div>
        ))}
      </div>

      <div className="disc-accounts">
        <CompanyTable title="HMOs" kind="hmo" rows={data.hmos} totals={data.hmo_total} />
        <CompanyTable title="Company Charges" kind="charge" rows={data.charges} totals={data.charge_total} />
      </div>

      <div className="disc-period-wrap">
        <div className="panel disc-panel">
          <div className="disc-ph"><h2>By {periodName}</h2><span>{data.series.length} {periodName}{data.series.length === 1 ? '' : 's'}</span></div>
          {data.series.length === 0 ? <div className="disc-none">No deductions for this filter.</div> : (
            <div className="table-wrap">
              <table className="data-table disc-table">
                <thead><tr><th>{periodName[0].toUpperCase() + periodName.slice(1)}</th>{COLS.map(([k, label]) => <th key={k} className="text-right">{label}</th>)}<th className="text-right">Total</th></tr></thead>
                <tbody>
                  {data.series.map((x) => (
                    <tr key={x.key}>
                      <td>
                        <div className="disc-period">{seriesLabel(x.key, data.group)}</div>
                        <div className="disc-bar"><span style={{ width: `${Math.max(2, (x.total / maxSeries) * 100)}%` }} /></div>
                      </td>
                      {COLS.map(([k]) => <td key={k} className="text-right num">{money(x[k])}</td>)}
                      <td className="text-right num disc-amt">{peso(x.total)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <td>Total</td>
                    {COLS.map(([k]) => <td key={k} className="text-right num">{peso(t[k])}</td>)}
                    <td className="text-right num disc-amt">{peso(t.total)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          )}
        </div>
      </div>
      <p className="disc-note">
        {basis === 'billing'
          ? "Each deduction is counted on the entry's billing date."
          : "Each deduction is counted on the entry's payment date (its billing date while nothing is paid yet)."}
        {' '}Total = Discount + Provider Excess + Concern Amount, the three amounts subtracted from the receivable.
      </p>
    </div>
  );
}