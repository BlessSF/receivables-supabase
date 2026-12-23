import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { fdate } from '../utils';
import { IconEdit, IconTrash } from '../icons';

const sv = { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true };
const IconCheck = () => <svg {...sv}><path d="M5 12.5 10 17.5 19 7" /></svg>;
const IconX = () => <svg {...sv}><path d="M6 6l12 12M18 6 6 18" /></svg>;
const IconSearch = () => <svg {...sv}><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4.5 4.5" /></svg>;

const PAGE = 50;
const dateOnly = { month: 'short', day: '2-digit', year: 'numeric' };
const dateTime = { month: 'short', day: '2-digit', year: 'numeric', hour: 'numeric', minute: '2-digit' };
// "Dec 23, 2026, 10:18 AM" -> the date, then the time in a lighter colour
const issuedCell = (d) => { const t = fdate(d, dateTime); const i = t.lastIndexOf(', '); return i > 0 && /\d:\d\d/.test(t.slice(i)) ? <>{t.slice(0, i)} <span>{t.slice(i + 2)}</span></> : t; };

export default function SoaTracker() {
  const [data, setData] = useState(null);
  const [companies, setCompanies] = useState([]);
  const [prefix, setPrefix] = useState('SN-C');
  const [form, setForm] = useState({ soa_number: '', company_id: '', status: 'UNUSED' });
  const [flash, setFlash] = useState(null);
  const [editingId, setEditingId] = useState(null);
  const [editDraft, setEditDraft] = useState(null);

  // "Find a Number" lookup
  const [checkNumber, setCheckNumber] = useState('');
  const [checkResult, setCheckResult] = useState(null);
  const [checking, setChecking] = useState(false);

  // the issued list: search, status filter, how many rows are showing
  const [q, setQ] = useState('');
  const [statusF, setStatusF] = useState('ALL');
  const [limit, setLimit] = useState(PAGE);

  function load(p = prefix) {
    api.getSoaTracker(p).then((r) => {
      setData(r.data);
      setForm((f) => ({ ...f, soa_number: r.data.suggested }));
    });
  }
  useEffect(() => { api.getCompanies().then((r) => setCompanies(r.data)); load(); }, []); // eslint-disable-line

  async function generate(e) {
    e.preventDefault();
    try {
      await api.soaGenerate(form);
      setFlash({ type: 'success', msg: `Saved SOA number: ${form.soa_number}` });
      load();
    } catch (e2) {
      setFlash({ type: 'error', msg: e2.message });
    }
  }

  function startEdit(entry) {
    setEditingId(entry.id);
    setEditDraft({ id: entry.id, soa_number: entry.soa_number, company_id: entry.company_id || '', status: entry.status || 'UNUSED' });
  }

  async function saveEdit() {
    try {
      await api.soaUpdateEntry({ ...editDraft, company_id: editDraft.company_id || null });
      setFlash({ type: 'success', msg: 'SOA entry updated.' });
      setEditingId(null);
      load();
      if (checkResult) runCheck({ preventDefault() {} });
    } catch (e2) {
      setFlash({ type: 'error', msg: e2.message });
    }
  }

  async function removeEntry(entry) {
    const linked = !!entry.ledger_entry_id;
    const shared = Number(entry.share_count) > 1;
    const msg = linked
      ? `Delete SOA ${entry.soa_number}? It is used on ${shared ? `${entry.share_count} ledger entries (shared)` : `ledger entry #${entry.ledger_entry_id}`}.\n\nOK = delete it AND clear the SOA # on ${shared ? 'all of them' : 'that ledger entry'} (the entries and its amounts stay).\nCancel = do nothing.`
      : `Delete SOA ${entry.soa_number} from the tracker?`;
    if (!window.confirm(msg)) return;
    try {
      const r = await api.soaDelete(entry.id, linked);
      setFlash({ type: 'success', msg: r.message });
      if (checkResult) await runCheck({ preventDefault() {} });
      load();
    } catch (e2) {
      setFlash({ type: 'error', msg: e2.message });
    }
  }

  async function runCheck(e) {
    e.preventDefault();
    if (!checkNumber.trim()) { setCheckResult(null); return; }
    setChecking(true);
    try {
      const r = await api.soaCheck(checkNumber.trim().toUpperCase());
      setCheckResult(r.data);
    } catch (e2) {
      setFlash({ type: 'error', msg: e2.message });
    }
    setChecking(false);
  }

  const entries = data?.entries || [];
  const counts = useMemo(() => ({
    ALL: entries.length,
    USED: entries.filter((x) => x.status === 'USED').length,
    UNUSED: entries.filter((x) => x.status !== 'USED').length,
  }), [entries]);
  const filtered = useMemo(() => {
    const t = q.trim().toLowerCase();
    return entries.filter((x) => {
      if (statusF === 'USED' && x.status !== 'USED') return false;
      if (statusF === 'UNUSED' && x.status === 'USED') return false;
      if (!t) return true;
      return String(x.soa_number || '').toLowerCase().includes(t) || String(x.company_name || '').toLowerCase().includes(t);
    });
  }, [entries, q, statusF]);

  if (!data) return <div className="loading-state">Loading SOA tracker…</div>;

  const companySelect = (value, onChange) => (
    <select value={value} onChange={onChange}>
      <option value="">— Unassigned —</option>
      {companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
    </select>
  );
  const statusSelect = (value, onChange) => (
    <select value={value} onChange={onChange}>
      <option value="UNUSED">Unused</option>
      <option value="USED">Used</option>
    </select>
  );

  // one row of an SOA table (used by the issued list and by the "Find a Number" result)
  const renderRow = (entry) => {
    if (editingId === entry.id && editDraft) {
      return (
        <tr key={entry.id} className="soa-editing">
          <td><div className="form-group"><input className="soa-in-num" value={editDraft.soa_number} onChange={(e) => setEditDraft({ ...editDraft, soa_number: e.target.value })} aria-label="SOA number" autoFocus /></div></td>
          <td><div className="form-group">{companySelect(editDraft.company_id, (e) => setEditDraft({ ...editDraft, company_id: e.target.value }))}</div></td>
          <td><div className="form-group">{statusSelect(editDraft.status, (e) => setEditDraft({ ...editDraft, status: e.target.value }))}</div></td>
          <td className="soa-muted">{fdate(entry.issued_date, dateOnly)}</td>
          <td className="soa-actions">
            <button type="button" className="soa-act soa-act-ok" title="Save changes" aria-label="Save changes" onClick={saveEdit}><IconCheck /></button>
            <button type="button" className="soa-act" title="Cancel" aria-label="Cancel" onClick={() => setEditingId(null)}><IconX /></button>
          </td>
        </tr>
      );
    }
    const used = entry.status === 'USED';
    return (
      <tr key={entry.id}>
        <td className="soa-num">{entry.soa_number}</td>
        <td>{entry.company_name || <span className="soa-muted">Unassigned</span>}</td>
        <td>
          <span className={`soa-status ${used ? 'is-used' : 'is-unused'}`}>{used ? 'Used' : 'Unused'}</span>
          {Number(entry.share_count) > 1 && <span className="soa-shared" title="One SOA shared by more than one ledger entry">shared ×{entry.share_count}</span>}
        </td>
        <td className="soa-muted">{issuedCell(entry.issued_date)}</td>
        <td className="soa-actions">
          <button type="button" className="soa-act" title="Edit" aria-label={`Edit ${entry.soa_number}`} onClick={() => startEdit(entry)}><IconEdit /></button>
          <button type="button" className="soa-act soa-act-del" title="Delete" aria-label={`Delete ${entry.soa_number}`} onClick={() => removeEntry(entry)}><IconTrash /></button>
        </td>
      </tr>
    );
  };

  const head = (
    <thead><tr><th>SOA number</th><th>Company</th><th>Status</th><th>Issued</th><th /></tr></thead>
  );

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>SOA Number Tracker</h1>
          <div className="subtitle">Central log of Statement-of-Account numbers issued, so numbers are never reused or skipped</div>
        </div>
      </div>

      {flash && <div className={`flash flash-${flash.type}`}>{flash.msg}</div>}

      <div className="soa-top">
        <section className="panel soa-card">
          <h2>Issue the next number</h2>
          <form onSubmit={generate} className="soa-form">
            <div className="soa-next">
              <span>Next in line</span>
              <strong>{data.suggested}</strong>
            </div>
            <div className="soa-grid">
              <div className="form-group">
                <label>Prefix</label>
                <input value={prefix} onChange={(e) => { setPrefix(e.target.value); load(e.target.value); }} />
              </div>
              <div className="form-group">
                <label>SOA number</label>
                <input className="soa-in-num" value={form.soa_number} onChange={(e) => setForm({ ...form, soa_number: e.target.value })} />
              </div>
              <div className="form-group soa-submit">
                <button className="btn" type="submit">Generate</button>
              </div>
              <div className="form-group soa-span2">
                <label>Assign to company <em>(optional)</em></label>
                {companySelect(form.company_id, (e) => setForm({ ...form, company_id: e.target.value }))}
              </div>
              <div className="form-group">
                <label>Status</label>
                {statusSelect(form.status, (e) => setForm({ ...form, status: e.target.value }))}
              </div>
            </div>
            <p className="soa-hint">You can change the number before saving, for example add A, B or C at the end for a supplementary copy.</p>
          </form>
        </section>

        <section className="panel soa-card">
          <h2>Find a number</h2>
          <form onSubmit={runCheck} className="soa-find">
            <div className="form-group"><input className="soa-in-num" placeholder="e.g. SN-C01236" value={checkNumber} onChange={(e) => setCheckNumber(e.target.value)} aria-label="SOA number to look up" /></div>
            <button className="btn btn-secondary" type="submit" disabled={checking}>{checking ? 'Checking…' : 'Check'}</button>
          </form>
          <p className="soa-hint">Looks in this log and in the ledger itself. Use it when a number shows as Unused here but saving it is still rejected as already in use.</p>

          {checkResult && (
            <div className="soa-result">
              <h3>In the SOA log</h3>
              {checkResult.tracker.length === 0 ? (
                <p className="soa-none">No row for “{checkNumber}”.</p>
              ) : (
                <div className="table-wrap">
                  <table className="data-table soa-table">
                    {head}
                    <tbody>{checkResult.tracker.map((r) => renderRow({ ...r, soa_number: r.soa_number || checkNumber.trim().toUpperCase() }))}</tbody>
                  </table>
                </div>
              )}

              <h3>Typed into a ledger entry</h3>
              {checkResult.ledger.length === 0 ? (
                <p className="soa-none">No ledger entry has “{checkNumber}” as its SOA number.</p>
              ) : (
                <div className="table-wrap">
                  <table className="data-table soa-table">
                    <thead><tr><th>Company</th><th>Billing date</th><th /></tr></thead>
                    <tbody>
                      {checkResult.ledger.map((r) => (
                        <tr key={r.id}>
                          <td>{r.company_name || '—'}</td>
                          <td className="soa-muted">{fdate(r.billing_date)}</td>
                          <td className="soa-actions">{r.company_id && <Link to={`/ledger?company_id=${r.company_id}`} className="soa-link">Open ledger</Link>}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {checkResult.tracker.length === 0 && checkResult.ledger.length === 0 && (
                <p className="soa-free">This number isn’t held anywhere, so it should be free to use. If saving it still fails, check for extra spaces or a different prefix.</p>
              )}
            </div>
          )}
        </section>
      </div>

      <section className="panel soa-list">
        <div className="soa-list-head">
          <h2>Issued SOA numbers</h2>
          <div className="soa-tools">
            <div className="soa-seg" role="group" aria-label="Filter by status">
              {[['ALL', 'All'], ['USED', 'Used'], ['UNUSED', 'Unused']].map(([k, label]) => (
                <button key={k} type="button" className={statusF === k ? 'is-on' : ''} aria-pressed={statusF === k} onClick={() => { setStatusF(k); setLimit(PAGE); }}>
                  {label} <span>{counts[k]}</span>
                </button>
              ))}
            </div>
            <label className="soa-search">
              <IconSearch />
              <input placeholder="Search number or company" value={q} onChange={(e) => { setQ(e.target.value); setLimit(PAGE); }} aria-label="Search issued SOA numbers" />
            </label>
          </div>
        </div>

        <div className="table-wrap">
          <table className="data-table soa-table">
            {head}
            <tbody>
              {entries.length === 0 && <tr><td colSpan={5} className="empty-state">No SOA numbers issued yet.</td></tr>}
              {entries.length > 0 && filtered.length === 0 && <tr><td colSpan={5} className="empty-state">Nothing matches your search.</td></tr>}
              {filtered.slice(0, limit).map((entry) => renderRow(entry))}
            </tbody>
          </table>
        </div>

        {filtered.length > 0 && (
          <div className="soa-foot">
            <span>Showing {Math.min(limit, filtered.length)} of {filtered.length}</span>
            {filtered.length > limit && <button type="button" className="soa-link" onClick={() => setLimit(limit + PAGE)}>Show {Math.min(PAGE, filtered.length - limit)} more</button>}
          </div>
        )}
      </section>
    </div>
  );
}