import { Fragment, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { peso, MONTHS, coveredLabel, navAllowed } from './utils';
import { useAuth } from './AuthContext';

// The month an entry belongs to = the month of its actual Covered Period (its end date; the start date if
// only that is known). Entries with no Covered Period are NOT guessed from the billing date: they are listed
// separately as "No covered period".
export const billingYm = (r) => { const m = String(r.period_to || r.period_from || r.period_date || '').match(/^(\d{4})-(\d{2})/); return m ? { y: +m[1], m: +m[2] } : null; };

/** January - December totals for a list of entries, for one year (+ a "No covered period" row if needed). */
export function buildMonths(list, year) {
  const blank = (name, extra = {}) => ({ name, entries: 0, overdue: 0, billed: 0, paid: 0, owed: 0, list: [], ...extra });
  const out = MONTHS.map((name) => blank(name));
  const none = blank('No covered period', { none: true });
  const add = (t, r) => {
    t.entries += 1;
    if (r.is_overdue) t.overdue += 1;
    t.billed += Number(r.amount || 0);
    t.paid += Number(r.paid_amount || 0);
    t.owed += Number(r.deduction ?? r.balance ?? 0);
    t.list.push(r);
  };
  (list || []).forEach((r) => {
    const p = billingYm(r);
    if (!p) { add(none, r); return; }
    if (String(p.y) !== String(year)) return;
    add(out[p.m - 1], r);
  });
  const byPeriod = (a, b) => String(a.period_from || a.period_to || '').localeCompare(String(b.period_from || b.period_to || '')) || String(a.soa_number || '').localeCompare(String(b.soa_number || ''));
  out.forEach((t) => t.list.sort(byPeriod));
  return none.entries > 0 ? [...out, none] : out;
}
export const sumMonths = (months) => months.reduce((a, m) => ({ entries: a.entries + m.entries, overdue: a.overdue + m.overdue, billed: a.billed + m.billed, paid: a.paid + m.paid, owed: a.owed + m.owed }), { entries: 0, overdue: 0, billed: 0, paid: 0, owed: 0 });

const MT_CSS = `
.mt-tools { display: flex; gap: 8px; justify-content: flex-end; margin: 0 0 10px; }
.mt-tools button { height: 32px; padding: 0 14px; border: 1.5px solid #b9d3ce; background: #fff; color: #0d5a52; border-radius: 999px; font: inherit; font-size: 12.5px; font-weight: 700; cursor: pointer; transition: background .12s, transform .12s; }
.mt-tools button:hover { background: #e3efed; transform: translateY(-1px); }
.month-table tr.mt-group td { padding-top: 13px; padding-bottom: 13px; font-weight: 800; border-top: 2px solid #fff; color: #1b2a3a; background: var(--gbg); }
.month-table tr.mt-group td:first-child { border-left: 8px solid var(--g); padding-left: 22px; }
.mt-group-name { display: inline-flex; align-items: center; gap: 8px; text-transform: uppercase; letter-spacing: .08em; font-size: 12.5px; font-weight: 800; color: var(--g); }
.mt-group-name i { font-style: normal; background: var(--g); color: #fff; border-radius: 999px; padding: 1px 9px; font-size: 11px; letter-spacing: 0; }
.month-table tr.mt-entry td { background: #fff; font-size: 12.5px; border-bottom: 1px solid #edf1f0; }
.month-table tr.mt-entry td:first-child { border-left: 8px solid var(--gbg); padding-left: 36px; }
.month-table tr.mt-entry:hover td { background: #f7faf9; }
.mt-co { font-weight: 700; color: #1b2a3a; font-size: 13px; }
.mt-click { cursor: pointer; }
.mt-click:hover td { background: #eef7f5 !important; }
.mt-click:focus-visible { outline: 2px solid #0f7a6d; outline-offset: -2px; }
.mtx-open { display: inline-flex; align-items: center; gap: 4px; margin-left: 12px; padding: 3px 11px; border-radius: 999px; border: 1.5px solid #0f7a6d; background: #fff; color: #0d5a52; font-size: 11.5px; font-weight: 700; line-height: 1.4; letter-spacing: .01em; opacity: 0; transform: translateX(-4px); transition: opacity .15s, transform .15s, background .15s, color .15s; vertical-align: middle; }
.mt-click:hover .mtx-open, .mt-click:focus-visible .mtx-open { opacity: 1; transform: none; }
.mt-click:hover .mtx-open { background: #0f7a6d; color: #fff; }
.mt-meta { color: #667785; font-size: 11.5px; margin-top: 2px; }
`;

// Entries of one month, split like the Excel: Charge to Company first, then the HMOs (anything else last)
const GROUPS = [
  { key: 'charge', label: 'Charge to Company', test: (r) => r.account_type === 'CHARGE', color: '#b87a00', bg: '#fdeec8' },
  { key: 'hmo', label: 'HMO', test: (r) => r.account_type === 'HMO', color: '#0f7a6d', bg: '#cfe9e5' },
  { key: 'other', label: 'Other companies', test: (r) => r.account_type !== 'CHARGE' && r.account_type !== 'HMO', color: '#5b6b78', bg: '#e3e8ec' },
];
const byCompanyThenPeriod = (a, b) => String(a.company_name || '').localeCompare(String(b.company_name || ''))
  || String(a.period_from || a.period_to || '').localeCompare(String(b.period_from || b.period_to || ''))
  || String(a.soa_number || '').localeCompare(String(b.soa_number || ''));
function splitMonth(list) {
  return GROUPS.map((g) => {
    const items = (list || []).filter(g.test).sort(byCompanyThenPeriod);
    return {
      ...g, items,
      entries: items.length,
      overdue: items.filter((r) => r.is_overdue).length,
      billed: items.reduce((t, r) => t + Number(r.amount || 0), 0),
      paid: items.reduce((t, r) => t + Number(r.paid_amount || 0), 0),
      owed: items.reduce((t, r) => t + Number(r.deduction ?? r.balance ?? 0), 0),
    };
  }).filter((g) => g.entries > 0);
}

// One January - December table (used for all companies combined, and for each company)
export function MonthTable({ months, totalLabel, owedLabel }) {
  const total = sumMonths(months);
  const bold = { fontWeight: 700 };
  const navigate = useNavigate();
  const { user } = useAuth();
  const canOpen = navAllowed(user, '/ledger'); // click an entry: opens that company's Ledger with the entry highlighted
  const openEntry = (r) => navigate(`/ledger?company_id=${r.company_id}&entry=${r.id}`);
  const [open, setOpen] = useState(() => new Set());
  const toggle = (name) => setOpen((cur) => { const n = new Set(cur); if (n.has(name)) n.delete(name); else n.add(name); return n; });
  const openable = months.filter((m) => m.entries > 0).map((m) => m.name);
  return (
    <div className="table-wrap">
      <style>{MT_CSS}</style>
      <div className="mt-tools">
        <button type="button" onClick={() => setOpen(new Set(openable))}>Expand all</button>
        <button type="button" onClick={() => setOpen(new Set())}>Collapse all</button>
      </div>
      <table className="data-table month-table">
        <thead>
          <tr>
            <th>Month (Covered Period)</th><th className="text-right">Entries</th><th className="text-right">Past Due</th>
            <th className="text-right">Billed</th><th className="text-right">Paid</th><th className="text-right">{owedLabel}</th>
          </tr>
        </thead>
        <tbody>
          {months.map((m) => (
            <Fragment key={m.name}>
              <tr
                style={{ ...(m.entries === 0 ? { color: 'var(--slate)', opacity: 0.6 } : { cursor: 'pointer' }), ...(m.none ? { background: 'var(--amber-soft)' } : {}) }}
                onClick={m.entries > 0 ? () => toggle(m.name) : undefined}
                title={m.entries > 0 ? 'Click to show or hide the entries' : undefined}
              >
                <td style={{ fontWeight: 600 }}>{m.entries > 0 && <span style={{ display: 'inline-block', width: 14 }}>{open.has(m.name) ? '▾' : '▸'}</span>}{m.name}</td>
                <td className="text-right num">{m.entries}</td>
                <td className="text-right num">{m.overdue}</td>
                <td className="text-right num">{peso(m.billed)}</td>
                <td className="text-right num">{peso(m.paid)}</td>
                <td className="text-right num" style={bold}>{peso(m.owed)}</td>
              </tr>
              {open.has(m.name) && splitMonth(m.list).map((g) => (
                <Fragment key={g.key}>
                  <tr className="mt-group" style={{ '--g': g.color, '--gbg': g.bg }}>
                    <td><span className="mt-group-name">{g.label}<i>{g.entries}</i></span></td>
                    <td className="text-right num">{g.entries}</td>
                    <td className="text-right num">{g.overdue}</td>
                    <td className="text-right num">{peso(g.billed)}</td>
                    <td className="text-right num">{peso(g.paid)}</td>
                    <td className="text-right num">{peso(g.owed)}</td>
                  </tr>
                  {g.items.map((r) => (
                    <tr
                      key={r.id}
                      className={`mt-entry${canOpen ? ' mt-click' : ''}`}
                      style={{ '--g': g.color, '--gbg': g.bg }}
                      {...(canOpen ? { onClick: () => openEntry(r), tabIndex: 0, onKeyDown: (ev) => { if (ev.key === 'Enter') openEntry(r); }, title: 'Open this entry in the Ledger' } : {})}
                    >
                      <td>
                        <div className="mt-co">{r.company_name || '—'}{canOpen && <span className="mtx-open" aria-hidden="true">Open ledger <b>→</b></span>}</div>
                        <div className="mt-meta">{coveredLabel(r.period_from, r.period_to, r.period_date) || 'No covered period'}{r.soa_number ? ` · ${r.soa_number}` : ''}</div>
                      </td>
                      <td className="text-right num">1</td>
                      <td className="text-right num">{r.is_overdue ? 1 : 0}</td>
                      <td className="text-right num">{peso(r.amount)}</td>
                      <td className="text-right num">{peso(r.paid_amount)}</td>
                      <td className="text-right num">{peso(r.deduction ?? r.balance)}</td>
                    </tr>
                  ))}
                </Fragment>
              ))}
            </Fragment>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td style={bold}>{totalLabel}</td>
            <td className="text-right num" style={bold}>{total.entries}</td>
            <td className="text-right num" style={bold}>{total.overdue}</td>
            <td className="text-right num" style={bold}>{peso(total.billed)}</td>
            <td className="text-right num" style={bold}>{peso(total.paid)}</td>
            <td className="text-right num" style={bold}>{peso(total.owed)}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}