import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api';
import { peso, fdate, isExecutive } from '../utils';
import { useAuth } from '../AuthContext';

// the groups shown on the page, in this order
const GROUPS = [
  { key: 'CHARGE', label: 'Charge to Company', cls: 'pd-charge' },
  { key: 'HMO', label: 'HMO', cls: 'pd-hmo' },
  { key: 'OTHER', label: 'Other companies', cls: 'pd-other' },
];
const groupOf = (r, types) => { const t = r.account_type || types[r.company_id]; return t === 'HMO' ? 'HMO' : t === 'CHARGE' ? 'CHARGE' : 'OTHER'; };
const sevOf = (d) => (d >= 90 ? 'pd-sev-high' : d >= 30 ? 'pd-sev-mid' : 'pd-sev-low');

export default function PastDue() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const readOnly = isExecutive(user);
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [types, setTypes] = useState({});

  useEffect(() => {
    api.getPastDue().then((r) => setData(r.data)).catch((e) => setErr(e.message));
    api.getCompanies().then((r) => setTypes(Object.fromEntries((r.data || []).map((c) => [c.id, c.account_type])))).catch(() => {});
  }, []);

  const groups = useMemo(() => {
    const entries = data?.entries || [];
    return GROUPS.map((g) => {
      const list = entries.filter((r) => groupOf(r, types) === g.key).sort((a, b) => b.days - a.days || Number(b.balance) - Number(a.balance));
      const total = list.reduce((t, r) => t + Number(r.balance || 0), 0);
      const companies = new Set(list.map((r) => r.company_id)).size;
      return { ...g, list, total, companies, oldest: list.length ? list[0].days : 0 };
    }).filter((g) => g.list.length > 0);
  }, [data, types]);

  if (err) return <div className="flash flash-error">{err}</div>;
  if (!data) return <div className="loading-state">Loading past due accounts…</div>;

  const entries = data.entries || [];
  const maxDays = Math.max(1, ...entries.map((r) => r.days || 0));
  const overall = entries.reduce((t, r) => t + Number(r.balance || 0), 0);
  const open = (r) => navigate(`/ledger?company_id=${r.company_id}&entry=${r.id}`);

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>Past Due Accounts</h1>
          <div className="subtitle">Balances whose due date has already passed — longest overdue first{readOnly ? '' : ' (click a row to open it in the Ledger)'}</div>
        </div>
      </div>

      <div className="pd-kpis">
        <div className="pd-kpi pd-kpi-all">
          <div className="pd-kpi-label">Overall past due</div>
          <div className="pd-kpi-value">{peso(overall)}</div>
          <div className="pd-kpi-sub">{entries.length} entr{entries.length === 1 ? 'y' : 'ies'} · {new Set(entries.map((r) => r.company_id)).size} accounts</div>
        </div>
        {groups.map((g) => (
          <div key={g.key} className={`pd-kpi ${g.cls}`}>
            <div className="pd-kpi-label">{g.label}</div>
            <div className="pd-kpi-value">{peso(g.total)}</div>
            <div className="pd-kpi-sub">{g.list.length} entr{g.list.length === 1 ? 'y' : 'ies'} · {g.companies} account{g.companies === 1 ? '' : 's'} · oldest {g.oldest} days</div>
          </div>
        ))}
      </div>

      {entries.length === 0 && <div className="panel"><div className="empty-state">Nothing is past due right now.</div></div>}

      {groups.map((g) => (
        <div key={g.key} className={`panel pd-panel ${g.cls}`}>
          <div className="pd-head">
            <span className="pd-name">{g.label}<i>{g.list.length}</i></span>
            <span className="pd-head-total">Total past due <b>{peso(g.total)}</b></span>
          </div>
          <div className="table-wrap">
            <table className="data-table pd-table">
              <thead>
                <tr>
                  <th>Account</th><th>SOA #</th><th>Billing Date</th><th>Due Date</th>
                  <th className="text-right">Days Past Due</th><th className="text-right">Past Due Amount</th>
                </tr>
              </thead>
              <tbody>
                {g.list.map((r) => (
                  <tr
                    key={r.id}
                    className={readOnly ? '' : 'pd-row'}
                    {...(readOnly ? {} : { tabIndex: 0, title: 'Open this entry in the Ledger', onClick: () => open(r), onKeyDown: (e) => { if (e.key === 'Enter') open(r); } })}
                  >
                    <td className="pd-co">{r.company_name}{!readOnly && <span className="pd-go">Open ledger <b>→</b></span>}</td>
                    <td>{r.soa_number || '—'}</td>
                    <td>{fdate(r.billing_date)}</td>
                    <td>{fdate(r.due)}</td>
                    <td className="pd-age-cell">
                      <div className={`pd-age ${sevOf(r.days)}`}>
                        <span className="pd-age-num">{r.days}<small>days</small></span>
                        <span className="pd-age-bar"><i style={{ width: `${Math.max(6, Math.round((r.days / maxDays) * 100))}%` }} /></span>
                      </div>
                    </td>
                    <td className="text-right num pd-amt">{peso(r.balance)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr><td colSpan={5}>TOTAL {g.label.toUpperCase()}</td><td className="text-right num">{peso(g.total)}</td></tr>
              </tfoot>
            </table>
          </div>
        </div>
      ))}

      {entries.length > 0 && (
        <div className="pd-grand">
          <div className="pd-grand-rows">
            {groups.map((g) => (
              <div key={g.key} className={`pd-grand-row ${g.cls}`}><span>{g.label}</span><b>{peso(g.total)}</b></div>
            ))}
          </div>
          <div className="pd-grand-total"><span>Overall total past due</span><b>{peso(overall)}</b></div>
        </div>
      )}
    </div>
  );
}