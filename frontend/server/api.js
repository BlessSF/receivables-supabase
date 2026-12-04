// JSON API -- port of backend/api.php.
// Same actions, same request fields, same response shapes, so the React
// pages work unchanged. All requests hit /api.php?action=xxx (the
// vercel.json rewrite sends that path to this code).

import bcrypt from 'bcryptjs';
import { all, one, scalar, exec, insertId, transaction } from './db.js';
import { backupInfo } from './backup.js';
import { isRecyclable, captureDelete, saveDeleted, listDeleted, loadItem, restoreItem } from './recycle.js';
import { isAudited, auditBefore, auditWrite, auditLogin, readAudit } from './audit.js';
import { computeMain } from './mainCalc.js';
import { combinedAllowed, combinedNames, combinedReport, isExcludedHmo, saveHmoScopes } from './combined.js';
import { HttpError, jsonExit, getQuery, getJsonBody, sendJson } from './http.js';
import { readSession, sessionCookie, renewCookie, clearCookie, attemptLogin, makeAuth } from './auth.js';
import { toInt, toFloat, trim, truthy, elvis, round } from './php.js';
import { typedRoom, typedTax, paymentBreakdown } from '../src/taxMath.js';
import { monthKey, addMonthsKey, currentMonthKey, billingMonthKey, monthLabel } from './dates.js';
import { todayYmd, todayMs, parseDate, normalizePeriod, coveredPeriodForBilling, normalizeCoveredRules, DEFAULT_COVERED_RULES } from './dates.js';
import { buildMonthlyReport } from './monthly.js';
import { parseSoa, matchHmo } from './soa.js';
import {
  daysOverdue, agingBucket, agingRangeFromRequest, agingInRange, makeImplicitDue, dueOf,
  agingGraceDays, agingGraceEnabled, paymentTermsMonths, makeDueMonth, reportFollowBillingDate, reportLineLevel, autoCoveredPeriodEnabled, coveredPeriodRules, agingGraceSavedDays, taxWithheldPercent, getSetting, setSetting, soaNumberConflicts, soaNumberHolder, recordSoaNumberUsed, releaseSoaForEntry,
  nextSoaNumber, branchWhere, branchWhereStandalone, canAccessCompany, syncLedgerCompanyNames,
} from './lib.js';

const PAYMENT_METHODS = ['Cash', 'Card', 'Check'];
const PAYMENT_BANKS = ['Metrobank', 'BPI', 'PBB', 'Maya', 'Other'];
const STATUSES = ['ACTIVE', 'INACTIVE', 'BANKRUPT'];

const isSet = (v) => v !== undefined && v !== null;
const sum = (rows, key) => rows.reduce((t, r) => t + toFloat(r[key]), 0);

// Sidebar pages a role may be given (Settings > Users > Sidebar access). Admin always sees everything.
// A role can only be switched on/off inside its own list; pages outside it stay closed for that role.
const NAV_PAGES = ['/', '/summary', '/reports-by-month', '/companies', '/hmos', '/company-charges', '/billing', '/ledger', '/discounts', '/deductions', '/aging', '/past-due', '/soa-tracker', '/monitoring',
  '/payables/cash-position', '/payables/main', '/payables/running', '/payables/pdc', '/payables/record', '/payables/titles', '/combined'];
// '/combined' (HMO across both branches) is only for Admin and Accounting.
const NAV_NO_COMBINED = NAV_PAGES.filter((p) => p !== '/combined');
// Payables pages start switched OFF for every role except Admin until Admin / Executive ticks them.
const NAV_DEFAULT_OFF = NAV_PAGES.filter((p) => p.startsWith('/payables') || p === '/discounts' || p === '/deductions'); // Discounts / Deductions: Admin ticks it per role (Users > Sidebar access)
// Every role can be given every page. NAV_DEFAULT is what a role has until Admin / Executive changes it.
const NAV_BASE = { accounting: NAV_PAGES, branch: NAV_NO_COMBINED, staff: NAV_NO_COMBINED, executive: NAV_NO_COMBINED };
const NAV_DEFAULT = {
  accounting: NAV_PAGES.filter((p) => !NAV_DEFAULT_OFF.includes(p) || p === '/discounts' || p === '/deductions'),
  branch: NAV_NO_COMBINED.filter((p) => !NAV_DEFAULT_OFF.includes(p)),
  staff: ['/', '/reports-by-month', '/companies', '/hmos', '/company-charges', '/billing', '/ledger'],
  executive: ['/', '/summary', '/past-due', '/aging', '/reports-by-month', '/ledger', '/payables/cash-position'],
};
// What a Staff / Executive account may call once a page is switched on for them (on top of their normal list).
// Void billing and everything that changes company records stay out: those pages are view-only for them.
const NAV_PAGE_ACTIONS = {
  '/summary': ['get_summary', 'get_companies'],
  '/reports-by-month': ['get_monthly_report'],
  '/companies': ['get_companies', 'get_company'],
  '/hmos': ['get_hmos', 'get_hmo', 'get_companies'],
  '/company-charges': ['get_companies'],
  '/billing': ['get_billing', 'save_billing', 'parse_soa', 'post_billing', 'get_settings', 'get_companies'],
  '/ledger': ['get_ledger', 'inline_update_ledger', 'get_companies', 'get_payments', 'add_payment', 'update_payment', 'set_payment_tax', 'delete_payment', 'add_payment_proof', 'delete_payment_proof', 'get_payment_proof'],
  '/discounts': ['get_discounts', 'get_companies'],
  '/deductions': ['get_deductions', 'get_companies'],
  '/aging': ['get_aging', 'get_companies'],
  '/past-due': ['get_past_due', 'get_companies'],
  '/soa-tracker': ['get_soa_tracker', 'soa_generate', 'soa_update_entry', 'soa_delete', 'soa_check', 'get_companies'],
  '/monitoring': ['get_monitoring', 'create_monitoring', 'update_monitoring', 'delete_monitoring', 'get_companies'],
};
async function navActionAllowed(role, action) {
  const pages = (await getNavAccess())[role] || [];
  return pages.some((p) => (NAV_PAGE_ACTIONS[p] || []).includes(action));
}

async function getNavAccess() {
  let saved = {};
  try { saved = JSON.parse(await getSetting('nav_access', '{}')) || {}; } catch { saved = {}; }
  const out = {};
  for (const role of Object.keys(NAV_BASE)) {
    const base = NAV_BASE[role];
    out[role] = Array.isArray(saved[role]) ? base.filter((p) => p === '/' || saved[role].includes(p)) : (NAV_DEFAULT[role] || []).slice();
  }
  return out;
}

// The name at the top of the sidebar (Settings -> Name). Empty = the built-in default.
async function getBrand() {
  try {
    const b = JSON.parse(await getSetting('brand', 'null'));
    const name = String(b?.name ?? '').trim().slice(0, 30);
    if (!name) return null;
    return { name, mark: String(b?.mark ?? '').trim().toUpperCase().slice(0, 4) || null };
  } catch { return null; }
}

// The bank name shown in Main / Cash Position (Settings -> Name). Empty = "Security Bank".
async function getBankName() {
  try { return String(await getSetting('bank_name', '')).trim().slice(0, 30) || null; } catch { return null; }
}

// Per-person Receivables / Payables switches for Accounting users (Users page; only Admin and Executive can change them).
// Saved as { "<user id>": { receivables: true|false, payables: true|false } }; a missing value follows the role's Sidebar access.
const PAY_PAGES = NAV_PAGES.filter((p) => p.startsWith('/payables'));
async function getUserModules() {
  try { const v = JSON.parse(await getSetting('user_modules', '{}')); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; }
}
/** The pages one person may open: their role's pages, adjusted by their own Receivables / Payables switches. */
function applyModules(role, rolePages, mod) {
  if (role !== 'accounting' || !mod || !Array.isArray(rolePages)) return rolePages;
  let pages = rolePages.slice();
  if (mod.receivables === false) pages = pages.filter((p) => p === '/' || p.startsWith('/payables'));
  if (mod.payables === false) pages = pages.filter((p) => !p.startsWith('/payables'));
  else if (mod.payables === true && !pages.some((p) => p.startsWith('/payables'))) pages = [...pages, ...PAY_PAGES];
  return pages;
}
async function navPagesFor(user) {
  const role = user?.role;
  const rolePages = (await getNavAccess())[role] || [];
  if (role !== 'accounting') return rolePages;
  return applyModules(role, rolePages, (await getUserModules())[String(user.id)]);
}
const modulesOf = (pages) => ({ receivables: pages.some((p) => !p.startsWith('/payables') && p !== '/'), payables: pages.some((p) => p.startsWith('/payables')) });
// With Receivables switched off an Accounting user may still call the Payables screens and the dashboard.
const PAYABLES_ONLY_OK = new Set([
  'get_dashboard', 'get_exec_dashboard', 'get_settings',
  'get_payables', 'save_payable', 'get_main_fund', 'get_main_day', 'save_main_fund', 'get_cash_position', 'save_cash_position', 'save_account_titles', 'add_payables_bulk', 'set_payable_status', 'set_payable_release', 'clear_released_payable', 'delete_payable', 'clear_payables', 'get_pdc_tracker', 'save_pdc_amount', 'save_pdc_item', 'save_pdc_bulk', 'set_pdc_paid', 'manage_pdc_item',
]);

// The sidebar colours (Settings -> Theme). null = the built-in look.
async function getTheme() {
  try {
    const t = JSON.parse(await getSetting('theme', 'null'));
    const ok = (v) => (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : '');
    const sidebar = ok(t?.sidebar), accent = ok(t?.accent);
    return sidebar || accent ? { sidebar, accent } : null;
  } catch { return null; }
}

// Maintenance mode (Settings -> Maintenance). While it is ON only an admin can use the system; everyone else sees the notice.
let maintCache = { at: 0, v: null };
async function getMaintenance() {
  if (Date.now() - maintCache.at < 5000 && maintCache.v) return maintCache.v;
  let m = { on: false, title: '', message: '', back: '' };
  try {
    const t = JSON.parse(await getSetting('maintenance', 'null'));
    if (t && typeof t === 'object') m = { on: t.on === true, title: String(t.title || '').slice(0, 80), message: String(t.message || '').slice(0, 600), back: String(t.back || '').slice(0, 80) };
  } catch { /* keep the default */ }
  // Emergency switch: set MAINTENANCE_MODE=1 in Vercel (then redeploy) to close the system even when Settings can't be reached.
  if (/^(1|true|on|yes)$/i.test(String(process.env.MAINTENANCE_MODE || '').trim())) m = { ...m, on: true };
  maintCache = { at: Date.now(), v: m };
  return m;
}
const maintOpen = (a) => ['me', 'logout', 'get_maintenance'].includes(a);

async function userPayload(u) {
  if (!u) return null;
  const [pagesFor, brand, bankName, theme] = await Promise.all([u.role === 'admin' ? null : navPagesFor(u), getBrand(), getBankName(), getTheme()]);
  const access = pagesFor || null;
  return {
    id: u.id, username: u.username, full_name: u.full_name, role: u.role,
    nav_access: access,
    brand,
    bank_name: bankName,
    theme,
    // Accounting works like an admin inside Receivables (not Users, Branches, Settings or Payables)
    is_admin: u.role === 'admin' || u.role === 'accounting',
    is_accounting: u.role === 'accounting',
    is_admin_role: u.role === 'admin',
    is_executive: u.role === 'executive',
    is_staff: u.role === 'staff',
  };
}

// What a staff account may call: view companies + ledger + dashboard + monthly report,
// and edit only the three payment fields of a ledger row.
const STAFF_ACTIONS = new Set([
  'get_dashboard', 'get_company_dashboard', 'get_companies', 'get_ledger', 'inline_update_ledger', 'get_monthly_report',
  'get_payments', 'add_payment', 'update_payment', 'set_payment_tax', 'delete_payment', 'add_payment_proof', 'delete_payment_proof', 'get_payment_proof',
  'get_billing', 'save_billing', 'parse_soa', 'post_billing', 'get_settings', // Billing: open, import SOA, post (no void)
  'get_hmos', 'get_hmo', // Companies / HMOs pages are view-only for staff
  'get_payables', 'save_payable', 'get_main_fund', 'get_main_day', 'save_main_fund', 'get_cash_position', 'save_cash_position', 'save_account_titles', 'add_payables_bulk', 'set_payable_status', 'set_payable_release', 'clear_released_payable', 'delete_payable', 'clear_payables', 'get_pdc_tracker', 'save_pdc_amount', 'save_pdc_item', 'save_pdc_bulk', 'set_pdc_paid', 'manage_pdc_item', // Payables: each action still checks Sidebar access
]);
const STAFF_EDITABLE_FIELDS = ['payment_date', 'check_ref', 'paid_amount'];

// What an executive (owner / accounting) account may call: reports, the ledger (edit + delete, like Admin).
const EXECUTIVE_ACTIONS = new Set([
  'get_exec_dashboard', 'get_summary', 'get_companies', 'get_aging', 'get_past_due', 'get_settings',
  'get_monthly_report', 'get_ledger', 'inline_update_ledger', 'quick_add_ledger', 'set_tax_off', 'delete_ledger',
  'get_payments', 'add_payment', 'update_payment', 'set_payment_tax', 'delete_payment', 'add_payment_proof', 'delete_payment_proof', 'get_payment_proof',
  'get_users', 'create_user', 'update_user', 'delete_user', 'get_audit', 'get_deleted', 'restore_deleted',
  'get_branch_sites', 'save_branch_sites', 'get_nav_access', 'save_nav_access', 'change_user_role', 'save_user_modules',
  'get_payables', 'save_payable', 'get_main_fund', 'get_main_day', 'save_main_fund', 'get_cash_position', 'save_cash_position', 'save_account_titles', 'add_payables_bulk', 'set_payable_status', 'set_payable_release', 'clear_released_payable', 'delete_payable', 'clear_payables', 'get_pdc_tracker', 'save_pdc_amount', 'save_pdc_item', 'save_pdc_bulk', 'set_pdc_paid', 'manage_pdc_item',
]);

function recalcRow(d) {
  const amount = toFloat(d.amount);
  const tax = toFloat(d.tax_withheld);
  const surcharge = toFloat(d.surcharge);
  const rebate = toFloat(d.rebate);
  const paid = toFloat(d.paid_amount);
  // Provider Excess, Concern Amount and Disc are deducted from the Amount, each one only while its switch is on.
  const deduct = toFloat(d.provider_excess) + toFloat(d.concern_amount) + toFloat(d.disc_amount);
  // Receivable = Amount - Tax W/H (when its switch is on) - Provider Excess - Concern Amount - Disc + Surcharge - Rebate.
  const receivable = round(amount - tax - deduct + surcharge - rebate, 2);
  // Balance = Receivable - Paid. An overpayment is shown as 0 outstanding, never as a negative amount in the totals.
  const balance = Math.max(0, round(receivable - paid, 2));
  return [receivable, balance];
}


// ---------------------------------------------------------------- several payments on one ledger row
// Table `ledger_payments` (database/add_ledger_payments.sql). Until that SQL is run everything keeps working
// the old way: one Paid / Payment Date / Check Ref per row.
const PAY_FIELDS = ['payment_date', 'check_ref', 'check_date', 'payment_method', 'payment_method_bank', 'payment_method_other'];

let payExtrasReady = false;
async function paymentsEnabled() {
  const ok = !!(await scalar("SELECT to_regclass('public.ledger_payments')"));
  if (ok && !payExtrasReady) {
    // What each payment deducted (Provider Excess / Concern Amount / Disc). Created the first time it is needed.
    for (const c of ['pe_amount', 'ca_amount', 'dc_amount', 'tax_amount']) {
      await exec(`ALTER TABLE ledger_payments ADD COLUMN IF NOT EXISTS ${c} NUMERIC(15,2) NOT NULL DEFAULT 0`);
    }
    // Net amount processed of a payment (the amount typed in the Payments popup). NULL = an older payment that only has the amount received.
    await exec('ALTER TABLE ledger_payments ADD COLUMN IF NOT EXISTS net_amount NUMERIC(15,2) NULL');
    // tax_manual: the Tax W/H of this payment was typed by the user (not worked out from the tax %).
    await exec('ALTER TABLE ledger_payments ADD COLUMN IF NOT EXISTS tax_manual BOOLEAN NOT NULL DEFAULT FALSE');
    payExtrasReady = true;
  }
  return ok;
}

/**
 * Payments entered with a "net amount processed" (net_amount is not NULL) carry their own Tax W/H:
 * tax = tax % x (net - Provider Excess - Concern Amount - Disc). { n: how many, tax: their total tax }
 */
async function netPaymentsInfo(entryId) {
  if (!(await paymentsEnabled())) return { n: 0, tax: 0, recv: 0, base: 0 };
  const r = await one(`SELECT COUNT(*) AS n, COALESCE(SUM(tax_amount), 0) AS t, COALESCE(SUM(amount), 0) AS a,
    COALESCE(SUM(net_amount - pe_amount - ca_amount - dc_amount), 0) AS b FROM ledger_payments WHERE ledger_entry_id = ? AND net_amount IS NOT NULL`, [entryId]);
  return { n: toInt(r?.n), tax: round(toFloat(r?.t), 2), recv: round(toFloat(r?.a), 2), base: round(toFloat(r?.b), 2) };
}

/**
 * Tax W/H of an entry = the tax withheld on what was PAID so far (nothing is withheld on the part that is still unpaid):
 *  - a payment entered in the Payments popup carries its own tax = tax % x (net amount processed - deductions);
 *  - an amount typed straight into Paid is the amount received: its tax is worked back from it, never more than
 *    tax % of the SOA (see src/taxMath.js). That tax follows the entry's own Tax W/H switch.
 * Needs the row's amount, paid_amount and deductions. Charge to Company entries never have Tax W/H.
 */
function taxFromTotals(row, isCharge, pct, net) {
  if (isCharge) return 0;
  const received = Math.max(0, round(toFloat(row.paid_amount) - net.recv, 2));
  const deductions = toFloat(row.provider_excess) + toFloat(row.concern_amount) + toFloat(row.disc_amount);
  const onTyped = row.tax_off ? 0 : typedTax(received, typedRoom(toFloat(row.amount), deductions, net.base), pct);
  return round(net.tax + onTyped, 2);
}

async function entryTaxFor(row, isCharge, pct) {
  if (isCharge) return 0;
  return taxFromTotals(row, false, pct, await netPaymentsInfo(row.id));
}

/**
 * The numbers of ONE payment, worked out like the SOA sheet:
 *   Amount received = Net amount processed - Provider Excess - Concern Amount - Disc - Tax W/H
 *   Tax W/H         = tax % x (Net amount processed - the deductions), only while the payment's tax switch is on
 * A deduction only counts while its switch is on in the ledger row.
 */
async function paymentMath(entryId, p) {
  const e = await one('SELECT c.account_type FROM ledger_entries l JOIN companies c ON c.id = l.company_id WHERE l.id = ?', [entryId]);
  const pct = await taxWithheldPercent();
  const ded = p.pe_amount + p.ca_amount + p.dc_amount;
  if (p.tax_manual) {
    // Manual tax: exactly what was typed. Net amount processed = received + tax + deductions (same formula as Auto).
    const entryAmount = toFloat(await scalar('SELECT amount FROM ledger_entries WHERE id = ?', [entryId]));
    if (p.manual_tax > entryAmount + 0.009) jsonExit({ ok: false, error: 'The Tax W/H you typed is more than the SOA amount. Please check it.' }, 400);
    if (p.recv) return { net: round(p.amount + p.manual_tax + ded, 2), tax: p.manual_tax, received: p.amount };
    const mBase = round(p.net - ded, 2);
    if (!(mBase - p.manual_tax > 0)) jsonExit({ ok: false, error: 'The deductions and tax are as much as the net amount processed. Check the amounts.' }, 400);
    return { net: p.net, tax: p.manual_tax, received: round(mBase - p.manual_tax, 2) };
  }
  if (p.recv) {
    // Paid (received) typed: tax = received x tax% / (100 - tax%), net = received + tax + deductions (same as the Excel)
    const tax = (!p.pay_tax || pct <= 0 || pct >= 100) ? 0 : round(p.amount * pct / (100 - pct), 2);
    return { net: round(p.amount + tax + ded, 2), tax, received: p.amount };
  }
  const base = round(p.net - ded, 2);
  if (!(base > 0)) jsonExit({ ok: false, error: 'The deductions are as much as the net amount processed. Check the amounts.' }, 400);
  const tax = (!p.pay_tax) ? 0 : round(base * pct / 100, 2);
  return { net: p.net, tax, received: round(base - tax, 2) };
}

/** Add (or take back, with a negative delta) a payment's Provider Excess / Concern Amount / Disc on its ledger entry. */
async function shiftEntryDeductions(entryId, pe, ca, dc) {
  if (!pe && !ca && !dc) return;
  await exec(
    `UPDATE ledger_entries SET provider_excess = GREATEST(0, provider_excess + ?), concern_amount = GREATEST(0, concern_amount + ?),
            disc_amount = GREATEST(0, disc_amount + ?) WHERE id = ?`, [pe, ca, dc, entryId]);
}

// Per-entry "Tax W/H off" switch. The column is created the first time it is needed (no manual SQL).
let taxOffReady = false;
async function ensureTaxOffColumn() {
  if (taxOffReady) return;
  await exec('ALTER TABLE ledger_entries ADD COLUMN IF NOT EXISTS tax_off BOOLEAN NOT NULL DEFAULT FALSE');
  // Provider Excess / Concern Amount / Disc (amount + on/off switch each). Created the first time they are needed.
  for (const c of ['provider_excess', 'concern_amount', 'disc_amount']) {
    await exec(`ALTER TABLE ledger_entries ADD COLUMN IF NOT EXISTS ${c} NUMERIC(15,2) NOT NULL DEFAULT 0`);
  }
  for (const c of ['pe_on', 'ca_on', 'dc_on']) {
    await exec(`ALTER TABLE ledger_entries ADD COLUMN IF NOT EXISTS ${c} BOOLEAN NOT NULL DEFAULT TRUE`);
  }
  // The three amounts are now DEDUCTED from the Receivable (they used to be added). Re-derive stored rows that have one;
  // it is computed from the entry's own columns, so running it again changes nothing.
  await exec(`UPDATE ledger_entries SET
      receivable_amount = ROUND(amount - tax_withheld - provider_excess - concern_amount - disc_amount + surcharge - rebate, 2)
    WHERE provider_excess <> 0 OR concern_amount <> 0 OR disc_amount <> 0`);
  await exec('UPDATE ledger_entries SET balance = GREATEST(0, ROUND(receivable_amount - paid_amount, 2)) WHERE provider_excess <> 0 OR concern_amount <> 0 OR disc_amount <> 0');
  // Tax W/H is withheld on what was paid, capped at the SOA (see entryTaxFor). Re-derive what is stored, once.
  if ((await getSetting('tax_model', '')) !== 'paid-v2') {
    const pct = await taxWithheldPercent();
    const hasPays = await paymentsEnabled();
    const rows = await all(
      `SELECT l.id, l.amount, l.paid_amount, l.surcharge, l.rebate, l.tax_off, l.tax_withheld, l.receivable_amount, l.balance,
              l.provider_excess, l.concern_amount, l.disc_amount, c.account_type,
              ${hasPays ? 'COALESCE(p.t, 0) AS net_tax, COALESCE(p.a, 0) AS net_recv, COALESCE(p.b, 0) AS net_base' : '0 AS net_tax, 0 AS net_recv, 0 AS net_base'}
       FROM ledger_entries l JOIN companies c ON c.id = l.company_id
       ${hasPays ? `LEFT JOIN (SELECT ledger_entry_id, SUM(tax_amount) AS t, SUM(amount) AS a, SUM(net_amount - pe_amount - ca_amount - dc_amount) AS b
                  FROM ledger_payments WHERE net_amount IS NOT NULL GROUP BY ledger_entry_id) p ON p.ledger_entry_id = l.id` : ''}`);
    for (const r of rows) {
      const tax = taxFromTotals(r, false, pct, { tax: toFloat(r.net_tax), recv: toFloat(r.net_recv), base: toFloat(r.net_base) });
      const [receivable, balance] = recalcRow({ ...r, tax_withheld: tax });
      if (Math.abs(tax - toFloat(r.tax_withheld)) < 0.001 && Math.abs(receivable - toFloat(r.receivable_amount)) < 0.001 && Math.abs(balance - toFloat(r.balance)) < 0.001) continue;
      await exec('UPDATE ledger_entries SET tax_withheld = ?, receivable_amount = ?, balance = ? WHERE id = ?', [tax, receivable, balance, r.id]);
    }
    await setSetting('tax_model', 'paid-v2');
  }
  // Company Charges now have Tax W/H like HMOs. Once, switch it OFF on the entries that already exist, so their figures do not
  // change; turn it on per entry (or with "Tax W/H: select entries"). New Charge entries start with it ON, like HMO entries.
  if ((await getSetting('charge_tax_v1', '')) !== 'done') {
    await exec("UPDATE ledger_entries SET tax_off = TRUE WHERE company_id IN (SELECT id FROM companies WHERE account_type = 'CHARGE')");
    await setSetting('charge_tax_v1', 'done');
  }
  taxOffReady = true;
}

async function autoTaxFor(row) {
  const acctType = await scalar('SELECT account_type FROM companies WHERE id = ?', [toInt(row.company_id)]);
  return entryTaxFor(row, false, await taxWithheldPercent()); // Company Charges have Tax W/H like HMOs
}

/** Paid / Payment Date / Check Ref / Balance of a row = the total and the latest of its payments. */
async function syncRowFromPayments(id) {
  const row = await one('SELECT * FROM ledger_entries WHERE id = ?', [id]);
  if (!row) return null;
  const pays = await all(
    "SELECT * FROM ledger_payments WHERE ledger_entry_id = ? ORDER BY COALESCE(payment_date, '') ASC, id ASC", [id]);
  const total = round(pays.reduce((t, p) => t + toFloat(p.amount), 0), 2);
  const last = pays.length ? pays[pays.length - 1] : null;
  row.paid_amount = total;
  row.tax_withheld = await autoTaxFor(row);
  const [receivable, balance] = recalcRow(row);
  await exec(
    `UPDATE ledger_entries SET paid_amount = ?, payment_date = ?, check_ref = ?, check_date = ?, payment_method = ?,
            payment_method_bank = ?, payment_method_other = ?, tax_withheld = ?, receivable_amount = ?, balance = ?,
            updated_at = (now() AT TIME ZONE 'Asia/Manila') WHERE id = ?`,
    [total, last?.payment_date ?? null, last?.check_ref ?? null, last?.check_date ?? null, last?.payment_method ?? null,
      last?.payment_method_bank ?? null, last?.payment_method_other ?? null, row.tax_withheld, receivable, balance, id]);
  return { paid_amount: total, receivable_amount: receivable, balance, payment_date: last?.payment_date ?? null, payment_count: pays.length };
}

/** After Paid / Payment Date / Check Ref is typed straight into the row: keep a single payment in step with it. */
async function mirrorRowToPayments(id) {
  const row = await one('SELECT * FROM ledger_entries WHERE id = ?', [id]);
  if (!row) return;
  const pays = await all('SELECT id FROM ledger_payments WHERE ledger_entry_id = ?', [id]);
  const paid = toFloat(row.paid_amount);
  if (pays.length === 0 && paid > 0.009) {
    await exec(
      `INSERT INTO ledger_payments (ledger_entry_id, payment_date, amount, check_ref, check_date, payment_method, payment_method_bank, payment_method_other)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, row.payment_date, paid, row.check_ref, row.check_date, row.payment_method, row.payment_method_bank, row.payment_method_other]);
  } else if (pays.length === 1) {
    if (paid <= 0.009 && !row.payment_date && !row.check_ref) {
      await exec('DELETE FROM ledger_payments WHERE id = ?', [pays[0].id]);
    } else {
      // A changed Paid amount starts the tax over (Auto). An unchanged one keeps the payment's saved tax, including a manual one.
      const same = Math.abs(toFloat((await one('SELECT amount FROM ledger_payments WHERE id = ?', [pays[0].id]))?.amount) - paid) < 0.005;
      await exec(
        `UPDATE ledger_payments SET amount = ?, ${same ? '' : 'net_amount = NULL, tax_amount = 0, tax_manual = FALSE,'} payment_date = ?, check_ref = ?, check_date = ?, payment_method = ?,
                payment_method_bank = ?, payment_method_other = ? WHERE id = ?`,
        [paid, row.payment_date, row.check_ref, row.check_date, row.payment_method, row.payment_method_bank, row.payment_method_other, pays[0].id]);
    }
  }
}

/** Map of ledger row id -> its payments (empty map while the table does not exist yet). */
async function paymentsByEntry(entryIds = null) {
  const map = new Map();
  if (!(await paymentsEnabled())) return map;
  const rows = await all('SELECT ledger_entry_id, payment_date, amount FROM ledger_payments');
  const keep = entryIds ? new Set(entryIds.map(String)) : null;
  for (const p of rows) {
    const k = String(p.ledger_entry_id);
    if (keep && !keep.has(k)) continue;
    if (!map.has(k)) map.set(k, []);
    map.get(k).push({ payment_date: p.payment_date, amount: toFloat(p.amount) });
  }
  return map;
}

function cleanPayment(input) {
  const out = {};
  const amount = toFloat(input.amount);
  if (!(amount > 0)) jsonExit({ ok: false, error: 'Enter the Paid amount (more than 0).' }, 400);
  out.amount = round(amount, 2);
  const txt = (v) => { v = trim(v ?? ''); return v === '' ? null : v; };
  out.payment_date = txt(input.payment_date);
  out.check_ref = txt(input.check_ref);
  out.check_date = txt(input.check_date);
  const pm = trim(input.payment_method ?? '');
  out.payment_method = PAYMENT_METHODS.includes(pm) ? pm : null;
  const bank = trim(input.payment_method_bank ?? '');
  out.payment_method_bank = PAYMENT_BANKS.includes(bank) ? bank : null;
  out.payment_method_other = txt(input.payment_method_other);
  out.remarks = txt(input.remarks);
  // Deductions typed together with this payment (each is subtracted from the Receivable, like in the ledger row)
  const ded = (v) => { const n = toFloat(v); return n > 0 ? round(n, 2) : 0; };
  out.pe_amount = ded(input.provider_excess);
  out.ca_amount = ded(input.concern_amount);
  out.dc_amount = ded(input.disc_amount);
  out.pay_tax = input.pay_tax === undefined || input.pay_tax === null ? true : truthy(input.pay_tax);
  // Manual Tax W/H: the typed amount IS the tax of this payment (no tax % involved)
  out.tax_manual = truthy(input.tax_manual);
  out.manual_tax = out.tax_manual ? Math.max(0, round(toFloat(input.manual_tax), 2)) : 0;
  out.recv = input.mode === 'received'; // the amount typed is what was RECEIVED (Paid); the net amount processed is worked out from it
  out.net = out.amount; // otherwise what was typed is the NET amount processed
  return out;
}

// ---- Proof of payment: photos (JPG / PNG / WebP / GIF) and PDF files attached to ONE payment.
// The table creates itself the first time it is needed. The file itself is kept in the database (bytea).
const PROOF_MAX_BYTES = 3 * 1024 * 1024; // 3 MB per file (a web request can carry about 4.5 MB)
const PROOF_MAX_FILES = 5; // per payment
let proofsReady = false;
async function ensureProofTable() {
  if (proofsReady) return;
  await exec(`CREATE TABLE IF NOT EXISTS payment_proofs (
    id SERIAL PRIMARY KEY,
    payment_id INTEGER NOT NULL REFERENCES ledger_payments(id) ON DELETE CASCADE,
    file_name TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    data BYTEA NOT NULL,
    uploaded_by TEXT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT (now() AT TIME ZONE 'Asia/Manila')
  )`);
  await exec('CREATE INDEX IF NOT EXISTS payment_proofs_pay ON payment_proofs (payment_id)');
  proofsReady = true;
}
/** What the file really is, from its first bytes (the name or the type the browser sent is not trusted). null = not allowed. */
function sniffProof(b) {
  if (!b || b.length < 12) return null;
  if (b.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (b.subarray(0, 3).toString('latin1') === 'GIF') return 'image/gif';
  return null;
}
/** Sends one proof file to the browser (opened in a new tab). */
async function sendProof(res, auth, id) {
  await ensureProofTable();
  const r = await one('SELECT f.file_name, f.mime, f.data, p.ledger_entry_id FROM payment_proofs f JOIN ledger_payments p ON p.id = f.payment_id WHERE f.id = ?', [id]);
  if (!r) return sendJson(res, 404, { ok: false, error: 'File not found.' });
  await requireCompanyAccess(auth, toInt(await scalar('SELECT company_id FROM ledger_entries WHERE id = ?', [r.ledger_entry_id])));
  res.statusCode = 200;
  res.setHeader('Content-Type', r.mime);
  res.setHeader('Content-Length', String(r.data.length));
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(r.file_name)}`);
  res.setHeader('Cache-Control', 'private, max-age=600');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'");
  res.end(r.data);
}

async function paymentsReply(entryId) {
  const e = await one('SELECT id, soa_number, amount, receivable_amount, paid_amount, balance, payment_date, surcharge, rebate, tax_off, tax_withheld, provider_excess, concern_amount, disc_amount, pe_on, ca_on, dc_on FROM ledger_entries WHERE id = ?', [entryId]);
  const payments = await all('SELECT * FROM ledger_payments WHERE ledger_entry_id = ? ORDER BY COALESCE(payment_date, \'\') ASC, id ASC', [entryId]);
  if (e) {
    const net = payments.filter((x) => x.net_amount !== null && x.net_amount !== undefined);
    e.pay_tax = round(net.reduce((t, x) => t + toFloat(x.tax_amount), 0), 2);
    e.pay_recv = round(net.reduce((t, x) => t + toFloat(x.amount), 0), 2);
    e.pay_base = round(net.reduce((t, x) => t + toFloat(x.net_amount) - toFloat(x.pe_amount) - toFloat(x.ca_amount) - toFloat(x.dc_amount), 0), 2);
    e.pay_net = net.length;
  }
  // attach the proof files (names only, not the files) to their payments
  await ensureProofTable();
  const proofs = payments.length ? await all(`SELECT id, payment_id, file_name, mime, size FROM payment_proofs WHERE payment_id IN (${payments.map(() => '?').join(',')}) ORDER BY id`, payments.map((x) => x.id)) : [];
  for (const x of payments) x.proofs = proofs.filter((f) => String(f.payment_id) === String(x.id)).map((f) => ({ id: toInt(f.id), file_name: f.file_name, mime: f.mime, size: toInt(f.size) }));
  return { enabled: true, entry: e, payments, payment_count: payments.length, tax_percent: await taxWithheldPercent() };
}

async function requireCompanyAccess(auth, companyId) {
  if (!(await canAccessCompany(auth, companyId))) {
    jsonExit({ ok: false, error: 'You do not have access to that company.' }, 403);
  }
}

// ======================================================================
// Actions that need a login. Each gets (input, auth, query) and returns the
// JSON body (or calls jsonExit for errors).
// ======================================================================
// ---------------------------------------------------------------- RUNNING PAYABLES (admin)
// Table creates itself the first time it is used (same SQL is in database/running_payables.sql).
const DEFAULT_ACCOUNT_TITLES = ['Salary', "Doctor's PF", 'Supplier', 'Cash / PCF', 'Capex / Machine', 'Incorporator', 'Government / License', 'Other'];
let payablesReady = false;
async function ensurePayablesTable() {
  if (payablesReady) return;
  await exec(`CREATE TABLE IF NOT EXISTS running_payables (
    id SERIAL PRIMARY KEY,
    check_date DATE NULL,
    payee TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'Other',
    amount NUMERIC(14,2) NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'Unpaid',
    note TEXT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  // the name picked under the account title (e.g. which supplier); added later, so older tables get it here
  await exec('ALTER TABLE running_payables ADD COLUMN IF NOT EXISTS title_name TEXT NULL');
  // check release tracking (separate from Paid / Unpaid): Pending Release | Released; cleared_at hides it from Main once the bank clears it
  await exec("ALTER TABLE running_payables ADD COLUMN IF NOT EXISTS release_status TEXT NOT NULL DEFAULT 'Pending Release'");
  await exec('ALTER TABLE running_payables ADD COLUMN IF NOT EXISTS cleared_at TIMESTAMPTZ NULL');
  // a payable made from a PDC Tracker row (the next unpaid row of a future payable): which item / month it comes from
  await exec('ALTER TABLE running_payables ADD COLUMN IF NOT EXISTS pdc_item_id TEXT NULL');
  await exec('ALTER TABLE running_payables ADD COLUMN IF NOT EXISTS pdc_year INT NULL');
  await exec('ALTER TABLE running_payables ADD COLUMN IF NOT EXISTS pdc_month INT NULL');
  await exec('CREATE UNIQUE INDEX IF NOT EXISTS running_payables_pdc_uq ON running_payables (pdc_item_id, pdc_year, pdc_month) WHERE pdc_item_id IS NOT NULL');
  payablesReady = true;
}
// PDC Tracker: a typed amount per month (Jan-Dec). The table creates itself the first time it is used.
let pdcReady = false;
async function ensurePdcTable() {
  if (pdcReady) return;
  await exec(`CREATE TABLE IF NOT EXISTS pdc_months (
    year INT NOT NULL,
    month INT NOT NULL,
    amount NUMERIC(14,2) NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (year, month)
  )`);
  // One tracker per Future payable (Cash Position): the typed PDC amount for each item, year and month
  await exec(`CREATE TABLE IF NOT EXISTS pdc_item_months (
    item_id TEXT NOT NULL,
    year INT NOT NULL,
    month INT NOT NULL,
    amount NUMERIC(14,2) NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (item_id, year, month)
  )`);
  await exec(`ALTER TABLE pdc_item_months ADD COLUMN IF NOT EXISTS pay_date DATE`); // the exact date issued
  await exec(`ALTER TABLE pdc_item_months ADD COLUMN IF NOT EXISTS paid BOOLEAN NOT NULL DEFAULT FALSE`); // the check mark: this one is already paid
  // The balance of each item is typed (amount + "as of" date), with the monthly PDC and the day of the month used to make the rows
  await exec(`CREATE TABLE IF NOT EXISTS pdc_items (
    item_id TEXT PRIMARY KEY,
    start_amount NUMERIC(14,2),
    start_date DATE,
    monthly NUMERIC(14,2),
    pay_day INT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  pdcReady = true;
}
function cleanYmd(v) { // 'YYYY-MM-DD' that is a real date, else null
  const t = trim(v ?? '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) return null;
  const d = new Date(`${t}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== t ? null : t;
}
// Account titles (the category list) are editable by the admin and stored as JSON in app_settings.
async function getAccountTitles() {
  try {
    const list = JSON.parse(await getSetting('payable_account_titles', 'null'));
    if (Array.isArray(list) && list.length) return list.map((t) => String(t));
  } catch { /* fall through to defaults */ }
  return DEFAULT_ACCOUNT_TITLES;
}
// Names saved under an account title (e.g. the suppliers under "Supplier"): { "Supplier": ["ABC Pharma", ...] }
async function getTitleNames() {
  try {
    const o = JSON.parse(await getSetting('payable_title_names', '{}'));
    if (o && typeof o === 'object' && !Array.isArray(o)) {
      const out = {};
      for (const [k, v] of Object.entries(o)) if (Array.isArray(v)) out[k] = v.map((x) => String(x));
      return out;
    }
  } catch { /* none saved yet */ }
  return {};
}
const cleanTitle = (v) => trim(v ?? '').replace(/\s+/g, ' ').slice(0, 60);
// Admin always; any other role only when Sidebar access gives it at least one of these Payables pages.
async function requirePayablesAdmin(auth, ...pages) {
  if (auth.isAdmin()) return;
  const allowed = await navPagesFor(auth.user);
  if (!pages.some((pg) => allowed.includes(pg))) jsonExit({ ok: false, error: 'You do not have access to this Payables page.' }, 403);
}

// Main: figures that come from Running Payables (unpaid total + paid-and-released checks not yet cleared)
async function mainLive() {
  const [row] = await all("SELECT COALESCE(SUM(amount),0) AS total, COUNT(*) AS n FROM running_payables WHERE status = 'Unpaid'");
  const released = await all(
    `SELECT id, check_date::text AS check_date, payee, category, title_name, amount
     FROM running_payables
     WHERE status = 'Paid' AND release_status = 'Released' AND cleared_at IS NULL
     ORDER BY check_date DESC NULLS LAST, id DESC`);
  const unpaid = await all("SELECT payee, amount, check_date::text AS check_date FROM running_payables WHERE status = 'Unpaid' ORDER BY check_date NULLS LAST, id LIMIT 400");
  return { running: toFloat(row?.total), runningN: toInt(row?.n), linked: released.map((r) => ({ ...r, amount: toFloat(r.amount) })),
    unpaid: unpaid.map((r) => ({ payee: r.payee, amount: toFloat(r.amount), check_date: r.check_date })) };
}

// Past due and "Due this month" from the Ledger, for the Main page (automatic).
// Past due = unpaid balance already past its due date (same as the Past due card). Due = unpaid balance whose due date is
// later this month (not past due yet), so the two never count the same entry twice.
async function mainDueFigures(auth) {
  const [bw, bp] = branchWhere(auth, 'c');
  const rows = await all(
    `SELECT l.id, l.balance, l.billing_date, l.period_date, l.period_from, l.period_to, l.due_date
     FROM ledger_entries l JOIN companies c ON c.id = l.company_id WHERE l.balance > 0.009 ${bw}`, bp);
  const implicit = await makeImplicitDue();
  const nowKey = currentMonthKey();
  const out = { past_due: 0, past_due_count: 0, due: 0, due_count: 0, month_label: monthLabel(nowKey) };
  for (const r of rows) {
    const bal = toFloat(r.balance);
    const dd = dueOf(r, implicit);
    const d = daysOverdue(dd);
    if (d !== null && d > 0) { out.past_due += bal; out.past_due_count++; }
    else if (dd && monthKey(dd) === nowKey) { out.due += bal; out.due_count++; }
  }
  out.past_due = Math.round(out.past_due * 100) / 100;
  out.due = Math.round(out.due * 100) / 100;
  return out;
}

// Main history: one saved row per day (date -> figures). Today's row is refreshed whenever Main is opened or saved,
// so a past day keeps the last figures it had (a static record). Kept in app_settings, no database change needed.
async function readMainHistory() {
  try { const h = JSON.parse(await getSetting('main_history', '[]')); return Array.isArray(h) ? h : []; } catch { return []; }
}
async function recordMainSnapshot(data, live) {
  const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
  const d = {
    passbook: toFloat(data.passbook), deposit: toFloat(data.deposit), aub: toFloat(data.aub),
    pull: (data.pull || []).map((p) => ({ amount: toFloat(p.amount) })),
    checks: (data.checks || []).map((c) => ({ id: c.id, name: c.name, amount: toFloat(c.amount) })),
    receivables: toFloat(data.receivables),
    run_extra: toFloat(data.run_extra), run_extra_add: !!data.run_extra_add,
  };
  const dueFig = live.dueFig || { past_due: 0, due: 0 };
  const c = computeMain(d, live.linked, live.running, dueFig.past_due + dueFig.due);
  const row = {
    d: todayYmd(), total: r2(c.total), excess: r2(c.excess), after: r2(c.after), available: r2(c.available),
    passbook: r2(d.passbook), deposit: r2(d.deposit), aub: r2(d.aub), pulls: r2(c.pulls), receivables: r2(d.receivables),
    checks: r2(c.checksTotal), checks_n: c.checksCount, running: r2(live.running), running_n: live.runningN,
    past_due: r2(dueFig.past_due), due: r2(dueFig.due), run_extra: r2(c.runExtra),
  };
  const hist = (await readMainHistory()).filter((x) => x && x.d && x.d !== row.d);
  hist.push(row);
  hist.sort((a, b) => (a.d < b.d ? -1 : 1));
  const keep = hist.slice(-400);
  await setSetting('main_history', JSON.stringify(keep));
  // what was inside the totals that day (which payables were running, which checks were out): kept for the last 60 days
  try {
    let det = {};
    try { det = JSON.parse(await getSetting('main_history_detail', '{}')) || {}; } catch { det = {}; }
    det[row.d] = {
      running: (live.unpaid || []).map((u) => ({ p: u.payee, a: u.amount, d: u.check_date })),
      released: live.linked.map((u) => ({ p: u.payee, a: u.amount, d: u.check_date })),
      manual: d.checks.filter((x) => !c.dupIds.has(x.id)).map((x) => ({ p: x.name, a: x.amount })),
      pull: (data.pull || []).map((p) => ({ l: p.label || '', a: toFloat(p.amount) })).filter((p) => p.l || p.a),
      aub_label: data.aub_label || '', receivables_date: data.receivables_date || '', run_extra_date: data.run_extra_date || '',
    };
    const dates = Object.keys(det).sort();
    for (const k of dates.slice(0, Math.max(0, dates.length - 60))) delete det[k];
    await setSetting('main_history_detail', JSON.stringify(det));
  } catch (e) { console.error('main history detail', e); }
  return keep;
}

// ---------------------------------------------------------------- MAIN (cash fund) -- hand-typed figures live in app_settings
const PULL_LABELS = ['Funding for upcoming payables', 'Owners / profit pull out', ''];
const money2 = (v) => Math.round(toFloat(v) * 100) / 100;
function cleanMainFund(src) {
  const o = src && typeof src === 'object' ? src : {};
  const checks = (Array.isArray(o.checks) ? o.checks : []).slice(0, 300).map((c, i) => ({
    id: trim(c?.id ?? '').slice(0, 40) || `c${Date.now().toString(36)}${i}`,
    name: trim(c?.name ?? '').replace(/\s+/g, ' ').slice(0, 160),
    amount: money2(c?.amount),
  })).filter((c) => c.name || c.amount);
  const pullIn = Array.isArray(o.pull) ? o.pull : [];
  const pull = PULL_LABELS.map((def, i) => ({
    label: trim(pullIn[i]?.label ?? def).slice(0, 80) || def,
    amount: money2(pullIn[i]?.amount),
  }));
  return {
    passbook: money2(o.passbook), deposit: money2(o.deposit), aub: money2(o.aub),
    aub_label: trim(o.aub_label ?? '').replace(/\s+/g, ' ').slice(0, 60),
    pull, checks,
    receivables_label: trim(o.receivables_label ?? '').slice(0, 80),
    receivables_date: /^\d{4}-\d{2}-\d{2}$/.test(String(o.receivables_date ?? '')) ? o.receivables_date : '',
    receivables: money2(o.receivables),
    run_extra: money2(o.run_extra), // typed running payables (the Main page line under Receivables)
    run_extra_date: /^\d{4}-\d{2}-\d{2}$/.test(String(o.run_extra_date ?? '')) ? o.run_extra_date : '',
    run_extra_add: o.run_extra_add === true || o.run_extra_add === 1 || o.run_extra_add === '1', // false = Less (default)
    updated_at: trim(o.updated_at ?? '').slice(0, 40) || null,
  };
}
async function getMainFund() {
  try { return cleanMainFund(JSON.parse(await getSetting('main_fund', '{}'))); } catch { return cleanMainFund({}); }
}

// ---------------------------------------------------------------- CASH POSITION -- future payables are hand-typed and live in app_settings
function cleanFuture(list) {
  return (Array.isArray(list) ? list : []).slice(0, 100).map((x, i) => ({
    id: trim(x?.id ?? '').slice(0, 40) || `f${Date.now().toString(36)}${i}`,
    label: trim(x?.label ?? '').replace(/\s+/g, ' ').slice(0, 120),
    amount: money2(x?.amount), // may be negative (a deduction)
  })).filter((x) => x.label || x.amount);
}
async function getCashPositionSettings() {
  try { const o = JSON.parse(await getSetting('cash_position', '{}')); return { future: cleanFuture(o?.future) }; } catch { return { future: [] }; }
}

// Cash Position -> Future payables are not typed any more: each PDC Tracker item shows its next unpaid row (date, name, PDC amount).
// When that row is checked paid, the next month's row takes its place. Rows dated before the item's "as of" date are not counted.
// The same balance chain as the PDC Tracker page: the typed balance (else the item's amount), less every row dated on / after the "as of" date, in order.
// Each item: its rows (with the balance after each one) and its next unpaid row (the "target").
async function pdcState() {
  await ensurePdcTable();
  const future = (await getCashPositionSettings()).future;
  const rows = await all('SELECT item_id, year, month, amount, pay_date::text AS pay_date, paid FROM pdc_item_months WHERE pay_date IS NOT NULL OR amount > 0');
  const setups = await all('SELECT item_id, start_amount, start_date::text AS start_date FROM pdc_items');
  const r2 = (n) => Math.round(n * 100) / 100;
  return future.map((f) => {
    const su = setups.find((x) => x.item_id === f.id);
    const sd = su?.start_date || '';
    let run = su && su.start_amount !== null && su.start_amount !== undefined ? toFloat(su.start_amount) : f.amount;
    const mine = rows.filter((r) => r.item_id === f.id)
      .map((r) => ({ year: toInt(r.year), month: toInt(r.month), amount: toFloat(r.amount), date: r.pay_date || '', paid: r.paid === true }))
      .sort((a, b) => a.year - b.year || a.month - b.month);
    for (const r of mine) {
      r.eff = r.date || `${r.year}-${String(r.month).padStart(2, '0')}-01`;
      r.counted = !sd || r.eff >= sd;
      if (r.counted) { run = r2(run - r.amount); r.balance = run; } else r.balance = null;
    }
    const target = mine.filter((r) => !r.paid && r.amount > 0 && r.counted).sort((a, b) => (a.eff < b.eff ? -1 : a.eff > b.eff ? 1 : 0))[0] || null;
    return { id: f.id, label: f.label || '(no name)', rows: mine, target };
  });
}
// Cash Position -> Future payables: for each item, its next unpaid PDC (date, name) and the OUTSTANDING BALANCE left after it.
// The next PDC itself is already in Running Payables, so the two together are the whole balance still to pay.
async function pdcNextDue() {
  const out = (await pdcState()).filter((it) => it.target).map((it) => ({
    id: it.id, label: it.label, amount: it.target.amount, balance: it.target.balance, date: it.target.date, year: it.target.year, month: it.target.month, eff: it.target.eff }));
  return out.sort((a, b) => (a.eff < b.eff ? -1 : a.eff > b.eff ? 1 : 0)).map(({ eff, ...x }) => x);
}

// Running Payables <- PDC Tracker: the next unpaid row of every future payable is also an (Unpaid) payable. When it is checked paid
// in the PDC Tracker it turns Paid and the next month's row takes its place. These rows are only changed from the PDC Tracker.
const PDC_NOTE = 'Future payable · from the PDC Tracker';
let pdcSyncAt = 0;
async function syncPdcToRunning(force = true) {
  if (!force && Date.now() - pdcSyncAt < 60000) return;
  await ensurePayablesTable();
  const items = await pdcState();
  const linked = await all('SELECT id, pdc_item_id, pdc_year, pdc_month, status FROM running_payables WHERE pdc_item_id IS NOT NULL');
  const seen = new Set();
  await transaction(async (client) => {
    for (const L of linked) {
      const it = items.find((x) => x.id === L.pdc_item_id);
      const r = it?.rows.find((x) => x.year === toInt(L.pdc_year) && x.month === toInt(L.pdc_month));
      if (!it || !r || !(r.amount > 0)) { // its source is gone: keep a paid record as a normal payable, drop the rest
        if (L.status === 'Paid') await exec('UPDATE running_payables SET pdc_item_id = NULL, pdc_year = NULL, pdc_month = NULL, updated_at = NOW() WHERE id = ?', [L.id], client);
        else await exec('DELETE FROM running_payables WHERE id = ?', [L.id], client);
        continue;
      }
      const date = r.date || r.eff;
      const isTarget = it.target && it.target.year === r.year && it.target.month === r.month;
      if (r.paid) {
        seen.add(`${L.pdc_item_id}|${r.year}|${r.month}`);
        await exec("UPDATE running_payables SET check_date = ?::date, payee = ?, amount = ?, status = 'Paid', note = ?, updated_at = NOW() WHERE id = ?", [date, it.label, r.amount, PDC_NOTE, L.id], client);
      } else if (isTarget) {
        seen.add(`${L.pdc_item_id}|${r.year}|${r.month}`);
        await exec(
          `UPDATE running_payables SET check_date = ?::date, payee = ?, amount = ?, note = ?,
             release_status = CASE WHEN status = 'Paid' THEN 'Pending Release' ELSE release_status END,
             cleared_at = CASE WHEN status = 'Paid' THEN NULL ELSE cleared_at END,
             status = 'Unpaid', updated_at = NOW() WHERE id = ?`, [date, it.label, r.amount, PDC_NOTE, L.id], client);
      } else {
        await exec('DELETE FROM running_payables WHERE id = ?', [L.id], client);
      }
    }
    for (const it of items) {
      const t = it.target;
      if (!t || seen.has(`${it.id}|${t.year}|${t.month}`)) continue;
      await exec(
        `INSERT INTO running_payables (check_date, payee, category, amount, status, note, release_status, pdc_item_id, pdc_year, pdc_month)
         VALUES (?::date, ?, 'Other', ?, 'Unpaid', ?, 'Pending Release', ?, ?, ?)
         ON CONFLICT (pdc_item_id, pdc_year, pdc_month) WHERE pdc_item_id IS NOT NULL DO NOTHING`,
        [t.date || t.eff, it.label, t.amount, PDC_NOTE, it.id, t.year, t.month], client);
    }
  });
  pdcSyncAt = Date.now();
}
// A payable that comes from the PDC Tracker is changed there, not on the Running Payables page.
async function payableFromPdc(id) {
  const [r] = await all('SELECT pdc_item_id FROM running_payables WHERE id = ?', [toInt(id)]);
  return !!r?.pdc_item_id;
}
const PDC_LOCK = 'This is a Future payable from the PDC Tracker. Change it there (check it paid, or change its date or amount).';

const actions = {

  // ---------------------------------------------------------------- DASHBOARD
  async get_dashboard(input, auth) {
    const [bw, bp] = branchWhere(auth, 'c');
    const [bws, bps] = branchWhereStandalone(auth, 'c');
    const due = await makeImplicitDue();

    const totalBilled = toFloat(await scalar(`SELECT COALESCE(SUM(l.amount),0) FROM ledger_entries l JOIN companies c ON c.id = l.company_id WHERE 1=1 ${bw}`, bp));
    const totalPaid = toFloat(await scalar(`SELECT COALESCE(SUM(l.paid_amount),0) FROM ledger_entries l JOIN companies c ON c.id = l.company_id WHERE 1=1 ${bw}`, bp));
    const totalBalance = toFloat(await scalar(`SELECT COALESCE(SUM(l.balance),0) FROM ledger_entries l JOIN companies c ON c.id = l.company_id WHERE 1=1 ${bw}`, bp));
    const totalCompanies = toInt(await scalar(`SELECT COUNT(*) FROM companies c${bws}`, bps));
    const activeCompanies = toInt(await scalar(`SELECT COUNT(*) FROM companies c WHERE c.status='ACTIVE'${bw}`, bp));

    let pastDueTotal = 0;
    let pastDueCount = 0;
    const open = await all(`SELECT l.billing_date, l.period_from, l.period_date, l.due_date, l.balance FROM ledger_entries l JOIN companies c ON c.id = l.company_id WHERE l.balance > 0 ${bw}`, bp);
    for (const r of open) {
      const d = daysOverdue(dueOf(r, due));
      if (d !== null && d > 0) {
        pastDueTotal += toFloat(r.balance);
        pastDueCount++;
      }
    }

    const topOutstanding = await all(
      `SELECT c.id, c.name, c.status, COALESCE(SUM(l.balance),0) as outstanding
       FROM companies c LEFT JOIN ledger_entries l ON l.company_id = c.id
       WHERE 1=1 ${bw}
       GROUP BY c.id ORDER BY outstanding DESC, c.id DESC LIMIT 10`, bp);

    const recent = await all(
      `SELECT l.*, c.name as company_name FROM ledger_entries l
       JOIN companies c ON c.id = l.company_id
       WHERE 1=1 ${bw}
       ORDER BY l.created_at DESC, l.id DESC LIMIT 10`, bp);

    return { ok: true, data: {
      total_billed: totalBilled,
      total_paid: totalPaid,
      total_balance: totalBalance,
      total_companies: totalCompanies,
      active_companies: activeCompanies,
      collection_rate: totalBilled > 0 ? round((totalPaid / totalBilled) * 100, 1) : 0,
      past_due_total: pastDueTotal,
      past_due_count: pastDueCount,
      top_outstanding: topOutstanding,
      recent,
    } };
  },

  // ---------------------------------------------------------------- COMPANY DASHBOARD
  // The evolving dashboard: one company (or all of them), viewed per month or per year.
  //   billed      = amounts billed, placed by billing date
  //   collected   = payments received, placed by payment date
  //   outstanding = unpaid balance of the entries billed in that period
  //   past_due    = the part of that balance that is already past its due date
  async get_company_dashboard(input, auth) {
    const companyId = isSet(input.company_id) && input.company_id !== '' ? toInt(input.company_id) : null;
    if (companyId) await requireCompanyAccess(auth, companyId);

    const todayKey = todayYmd();
    const nowYear = toInt(todayKey.slice(0, 4));
    const nowMonth = toInt(todayKey.slice(5, 7));
    const view = input.view === 'year' ? 'year' : input.view === 'all' ? 'all' : 'month';
    const type = ['HMO', 'COMPANY', 'CHARGE'].includes(input.type) ? input.type : null; // null = everything (CHARGE = Company Charges accounts)
    let year = toInt(input.year);
    if (year < 2000 || year > 2100) year = nowYear;
    const allMonths = String(input.month) === 'all'; // "All months" chip: the whole year in the monthly view
    let month = toInt(input.month);
    if (allMonths) month = 0;
    else if (month < 1 || month > 12) month = year === nowYear ? nowMonth : 12;

    // Yearly / All time views can be narrowed to one month (1-12): that month of the chosen year, or that month in every year.
    const fm = toInt(input.fm) >= 1 && toInt(input.fm) <= 12 ? toInt(input.fm) : 0;
    const [bw, bp] = branchWhere(auth, 'c');
    let sql = `SELECT l.id, l.company_id, l.billing_date, l.period_date, l.period_from, l.period_to, l.due_date, l.payment_date, l.soa_number,
                      l.amount, l.paid_amount, l.balance, c.name AS company_name, c.status AS company_status, c.account_type
               FROM ledger_entries l JOIN companies c ON c.id = l.company_id
               WHERE 1=1 ${bw}`;
    let params = bp;
    if (type) { sql += ' AND c.account_type = ?'; params = [...params, type]; }
    if (companyId) { sql += ' AND l.company_id = ?'; params = [...params, companyId]; }
    const rows = await all(sql, params);
    const due = await makeImplicitDue();
    const terms = await paymentTermsMonths();
    const dueMonth = await makeDueMonth(); // same due rule as Reports by Month (Billing Date switch or payment terms)
    const payMap = await paymentsByEntry(); // each payment counts in the month it was received

    const blank = () => ({ billed: 0, collected: 0, outstanding: 0, past_due: 0, past_due_count: 0, entries: 0, open_count: 0 });
    const ymOf = (v) => {
      const ms = parseDate(v);
      if (ms === null) return null;
      const d = new Date(ms);
      return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1 };
    };
    const inPeriod = (ym) => {
      if (view === 'all') return fm ? (!!ym && ym.m === fm) : true;
      if (!ym || ym.y !== year) return false;
      if (view === 'year') return fm ? ym.m === fm : true;
      return allMonths || ym.m === month;
    };

    const yearAgg = new Map();
    const monthAgg = Array.from({ length: 12 }, (_, i) => ({ month: i + 1, ...blank() }));
    const yAgg = (y) => { if (!yearAgg.has(y)) yearAgg.set(y, { year: y, ...blank() }); return yearAgg.get(y); };

    const period = blank();
    // the entries behind the "Past due" card (what the Dashboard shows when you click it), with the reason for each
    const pdList = []; const pdSeen = new Set();
    // the entries behind the other cards (Billed / Collected / Outstanding / Due): same rows the card adds up
    const billedList = []; const openList = []; const dueList = []; const collList = [];
    const whyRow = (r, bal) => {
      const bk = billingMonthKey(r);
      const dd = dueOf(r, due);
      return {
        id: toInt(r.id), company_id: toInt(r.company_id), company_name: r.company_name, account_type: r.account_type,
        soa_number: r.soa_number || '', period_from: r.period_from, period_to: r.period_to, billing_date: r.billing_date,
        amount: toFloat(r.amount), paid_amount: toFloat(r.paid_amount), balance: bal, due_date: dd, days: daysOverdue(dd),
        basis: dueMonth.basis(r, monthLabel),
      };
    };
    const pdAdd = (r, bal) => {
      if (pdSeen.has(r.id)) return;
      pdSeen.add(r.id);
      const bk = billingMonthKey(r);
      const dd = dueOf(r, due);
      pdList.push({
        id: toInt(r.id), company_id: toInt(r.company_id), company_name: r.company_name, account_type: r.account_type,
        soa_number: r.soa_number || '', period_from: r.period_from, period_to: r.period_to, billing_date: r.billing_date,
        balance: bal, due_date: dd, days: daysOverdue(dd),
        basis: dueMonth.basis(r, monthLabel),
      });
    };
    // unpaid balance whose DUE DATE falls in the selected month (not the covered period)
    const dueIn = { total: 0, count: 0, upcoming: 0, upcoming_count: 0, by_type: { HMO: 0, CHARGE: 0, COMPANY: 0 }, before: 0, before_count: 0, before_by_type: { HMO: 0, CHARGE: 0, COMPANY: 0 }, before_start: null, before_year_only: false };
    // overdue from EARLIER than the selected period (so Due + this = what Cash Position calls Due Receivables); only when the period has a known start
    const pad = (n) => String(n).padStart(2, '0');
    const periodStart = view === 'all' ? null
      : view === 'month' ? `${year}-${allMonths ? '01' : pad(month)}`
      : `${year}-${fm ? pad(fm) : '01'}`;
    dueIn.before_start = periodStart;
    dueIn.before_year_only = !!periodStart && ((view === 'month' && allMonths) || (view === 'year' && !fm));
    const bucketLabels = ['Not Yet Due', '0-30 days', '31-60 days', '61-90 days', 'Over 90 days', 'N/A'];
    const aging = Object.fromEntries(bucketLabels.map((l) => [l, { count: 0, total: 0 }]));
    const companies = new Map();
    const periodEntries = [];
    const undated = { billed_count: 0, billed_total: 0, collected_total: 0 };
    const byType = { COMPANY: blank(), HMO: blank(), CHARGE: blank() };

    const co = (r) => {
      let c = companies.get(r.company_id);
      if (!c) { c = { id: toInt(r.company_id), name: r.company_name, status: r.company_status, account_type: r.account_type, billed: 0, collected: 0, outstanding: 0, past_due: 0 }; companies.set(r.company_id, c); }
      return c;
    };

    for (const r of rows) {
      const amount = toFloat(r.amount);
      const paid = toFloat(r.paid_amount);
      const bal = toFloat(r.balance);
      const open = bal > 0.009;
      const d = open ? daysOverdue(dueOf(r, due)) : null;
      const late = open && d !== null && d > 0;

      // placed by the covered period (its end date), falling back to the billing date when none is set
      const coverDate = r.period_to || r.period_from || r.billing_date;
      const b = ymOf(coverDate);
      const tt = byType[r.account_type === 'HMO' ? 'HMO' : r.account_type === 'CHARGE' ? 'CHARGE' : 'COMPANY'];
      if (!b) {
        undated.billed_count++; undated.billed_total += amount;
      } else {
        const ya = yAgg(b.y);
        ya.billed += amount; ya.entries++;
        if (open) { ya.outstanding += bal; ya.open_count++; }
        if (late) { ya.past_due += bal; ya.past_due_count++; }
        if (b.y === year) {
          const ma = monthAgg[b.m - 1];
          ma.billed += amount; ma.entries++;
          if (open) { ma.outstanding += bal; ma.open_count++; }
          if (late) { ma.past_due += bal; ma.past_due_count++; }
        }
      }
      if (open) {
        // same rule as Reports by Month: its own Due Date, else its billing month + the payment terms (Settings)
        const dk = dueMonth.key(r);
        const dueYm = dk ? { y: toInt(dk.slice(0, 4)), m: toInt(dk.slice(5, 7)) } : null;
        if (inPeriod(dueYm)) {
          dueIn.total += bal; dueIn.count++;
          dueList.push(whyRow(r, bal));
          dueIn.by_type[r.account_type === 'HMO' ? 'HMO' : r.account_type === 'CHARGE' ? 'CHARGE' : 'COMPANY'] += bal;
        } else if (periodStart && dk && dk < periodStart) {
          dueIn.before += bal; dueIn.before_count++;
          dueIn.before_by_type[r.account_type === 'HMO' ? 'HMO' : r.account_type === 'CHARGE' ? 'CHARGE' : 'COMPANY'] += bal;
          pdAdd(r, bal);
        }
      }
      if (inPeriod(b)) {
        period.billed += amount; period.entries++;
        tt.billed += amount; tt.entries++;
        billedList.push(whyRow(r, bal));
        if (open) openList.push(whyRow(r, bal));
        const c = co(r); c.billed += amount;
        if (open) {
          period.outstanding += bal; period.open_count++; c.outstanding += bal; tt.outstanding += bal; tt.open_count++;
          aging[agingBucket(d)].count++; aging[agingBucket(d)].total += bal;
        }
        if (late) { period.past_due += bal; period.past_due_count++; c.past_due += bal; tt.past_due += bal; tt.past_due_count++; pdAdd(r, bal); }
        periodEntries.push({
          id: toInt(r.id), company_id: toInt(r.company_id), company_name: r.company_name, account_type: r.account_type,
          billing_date: r.billing_date, period_from: r.period_from, period_to: r.period_to, soa_number: r.soa_number, amount, paid_amount: paid, balance: bal,
          overdue_days: late ? d : 0, _t: b ? parseDate(coverDate) : null,
        });
      }

      // placed by payment date: one payment per piece when the row has a payment history, else the row's own Paid
      const pieces = payMap.get(String(r.id)) || (paid > 0 ? [{ payment_date: r.payment_date, amount: paid }] : []);
      for (const pc of pieces) {
        if (!(pc.amount > 0)) continue;
        const p = ymOf(pc.payment_date);
        if (!p) {
          undated.collected_total += pc.amount;
        } else {
          yAgg(p.y).collected += pc.amount;
          if (p.y === year) monthAgg[p.m - 1].collected += pc.amount;
        }
        if (inPeriod(p)) {
          period.collected += pc.amount; co(r).collected += pc.amount; tt.collected += pc.amount;
          collList.push({
            id: toInt(r.id), company_id: toInt(r.company_id), company_name: r.company_name, account_type: r.account_type,
            soa_number: r.soa_number || '', period_from: r.period_from, period_to: r.period_to, payment_date: pc.payment_date, amount: pc.amount,
          });
        }
      }
    }

    // make sure the selected / current year is always in the list
    yAgg(year); yAgg(nowYear);
    const withRate = (o) => ({ ...o, collection_rate: o.billed > 0 ? round((o.collected / o.billed) * 100, 1) : 0 });

    periodEntries.sort((a, b) => (b._t ?? 0) - (a._t ?? 0) || b.id - a.id);
    const companyList = [...companies.values()]
      .filter((c) => c.billed > 0 || c.collected > 0 || c.outstanding > 0)
      .sort((a, b) => b.outstanding - a.outstanding || b.billed - a.billed);

    return { ok: true, data: {
      today: todayKey,
      company_id: companyId,
      type,
      view, year, month, fm,
      period: withRate(period),
      due_in: dueIn,
      payment_terms: terms, follow_billing_date: dueMonth.followBilling,
      past_due_list: pdList.sort((a, b) => (b.days ?? 0) - (a.days ?? 0) || b.balance - a.balance).slice(0, 500),
      billed_list: billedList.sort((a, b) => b.amount - a.amount).slice(0, 500),
      collected_list: collList.sort((a, b) => (parseDate(b.payment_date) ?? 0) - (parseDate(a.payment_date) ?? 0) || b.amount - a.amount).slice(0, 500),
      open_list: openList.sort((a, b) => b.balance - a.balance).slice(0, 500),
      due_list: dueList.sort((a, b) => (parseDate(a.due_date) ?? 9e15) - (parseDate(b.due_date) ?? 9e15) || b.balance - a.balance).slice(0, 500),
      by_type: { COMPANY: withRate(byType.COMPANY), HMO: withRate(byType.HMO), CHARGE: withRate(byType.CHARGE) },
      years: [...yearAgg.values()].sort((a, b) => a.year - b.year).map(withRate),
      months: monthAgg.map(withRate),
      aging,
      companies: companyList.slice(0, 300), // the page shows the top 15 when combined, all of them in separate blocks
      companies_total: companyList.length,
      entries: periodEntries.slice(0, 100).map(({ _t, ...e }) => e),
      entries_total: periodEntries.length,
      undated,
    } };
  },

  // ---------------------------------------------------------------- EXECUTIVE DASHBOARD
  // The owner / accounting overview: where the money is, how old it is, how
  // collections are trending, and who to chase first.
  async get_exec_dashboard(input, auth) {
    const [bw, bp] = branchWhere(auth, 'c');
    const due = await makeImplicitDue();
    const rows = await all(
      `SELECT l.id, l.company_id, l.billing_date, l.period_from, l.period_to, l.due_date, l.payment_date, l.amount, l.paid_amount, l.balance,
              l.soa_number, c.name AS company_name, c.account_type
       FROM ledger_entries l JOIN companies c ON c.id = l.company_id
       WHERE 1=1 ${bw}`, bp);

    const labels = ['Not Yet Due', '0-30 days', '31-60 days', '61-90 days', 'Over 90 days', 'N/A'];
    const buckets = Object.fromEntries(labels.map((l) => [l, { count: 0, total: 0 }]));
    let billed = 0, collected = 0, outstanding = 0, pastDueTotal = 0, pastDueCount = 0, openCount = 0;
    let overpaidTotal = 0, overpaidCount = 0;
    const byCompany = new Map();
    const typeOf = (t) => (t === 'HMO' ? 'HMO' : t === 'CHARGE' ? 'CHARGE' : 'COMPANY');
    const byType = Object.fromEntries(['HMO', 'CHARGE', 'COMPANY'].map((k) => [k, { billed: 0, collected: 0, outstanding: 0, past_due: 0, past_due_count: 0, open_count: 0, accounts: new Set() }]));

    // Month keys for the last 12 months (Manila time), oldest first
    const today = new Date(todayMs());
    const months = [];
    for (let i = 11; i >= 0; i--) {
      const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - i, 1));
      months.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
    }
    const trend = Object.fromEntries(months.map((m) => [m, { month: m, billed: 0, collected: 0 }]));
    const monthOf = (v) => {
      const ms = parseDate(v);
      if (ms === null) return null;
      const d = new Date(ms);
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    };
    const recentPayments = [];
    const payMap = await paymentsByEntry(); // one piece per payment received (falls back to the row's own Paid)

    for (const r of rows) {
      const amount = toFloat(r.amount);
      const paid = toFloat(r.paid_amount);
      const bal = toFloat(r.balance);
      billed += amount;
      collected += paid;
      const tg = byType[typeOf(r.account_type)];
      tg.billed += amount; tg.collected += paid; tg.accounts.add(r.company_id);
      const bm = monthOf(r.period_to || r.period_from || r.billing_date); // covered period month
      if (bm && trend[bm]) trend[bm].billed += amount;
      const pieces = payMap.get(String(r.id)) || (paid > 0 ? [{ payment_date: r.payment_date, amount: paid }] : []);
      for (const pc of pieces) {
        if (!(pc.amount > 0)) continue;
        const pm = monthOf(pc.payment_date);
        if (pm && trend[pm]) trend[pm].collected += pc.amount;
        if (pc.payment_date && parseDate(pc.payment_date) !== null) {
          recentPayments.push({ id: r.id, company_id: r.company_id, company_name: r.company_name,
            payment_date: pc.payment_date, paid_amount: pc.amount, soa_number: r.soa_number, _t: parseDate(pc.payment_date) });
        }
      }
      if (bal < -0.009) { overpaidTotal += -bal; overpaidCount++; }
      if (bal <= 0.009) continue;

      outstanding += bal;
      openCount++;
      tg.outstanding += bal; tg.open_count++;
      const d = daysOverdue(dueOf(r, due));
      const bucket = agingBucket(d);
      buckets[bucket].count++;
      buckets[bucket].total += bal;
      if (d !== null && d > 0) {
        pastDueTotal += bal;
        pastDueCount++;
        tg.past_due += bal; tg.past_due_count++;
        const c = byCompany.get(r.company_id) || { id: toInt(r.company_id), name: r.company_name, account_type: typeOf(r.account_type), past_due: 0, entries: 0, oldest_days: 0 };
        c.past_due += bal;
        c.entries++;
        c.oldest_days = Math.max(c.oldest_days, d);
        byCompany.set(r.company_id, c);
      }
    }

    recentPayments.sort((a, b) => b._t - a._t || b.id - a.id);

    return { ok: true, data: {
      today: todayYmd(),
      totals: {
        billed, collected, outstanding, past_due: pastDueTotal, past_due_count: pastDueCount,
        open_count: openCount,
        collection_rate: billed > 0 ? round((collected / billed) * 100, 1) : 0,
        past_due_share: outstanding > 0 ? round((pastDueTotal / outstanding) * 100, 1) : 0,
        companies_past_due: byCompany.size,
        overpaid_total: overpaidTotal, overpaid_count: overpaidCount,
      },
      buckets,
      top_past_due: [...byCompany.values()].sort((a, b) => b.past_due - a.past_due).slice(0, 8),
      past_due_accounts: [...byCompany.values()].sort((a, b) => b.past_due - a.past_due).slice(0, 300),
      by_type: Object.fromEntries(Object.entries(byType).map(([k, v]) => [k, { ...v, accounts: v.accounts.size, collection_rate: v.billed > 0 ? round((v.collected / v.billed) * 100, 1) : 0 }])),
      trend: Object.values(trend),
      recent_payments: recentPayments.slice(0, 8).map(({ _t, ...p }) => p),
    } };
  },

  // ---------------------------------------------------------------- SUMMARY
  async get_summary(input, auth) {
    const companyId = isSet(input.company_id) && input.company_id !== '' ? toInt(input.company_id) : null;
    if (companyId) await requireCompanyAccess(auth, companyId);
    const bucketFilterMap = {
      not_yet_due: 'Not Yet Due', '0-30': '0-30 days', '31-60': '31-60 days', '61-90': '61-90 days', over90: 'Over 90 days',
    };
    let agingFilter = input.aging ?? '';
    if (typeof agingFilter !== 'string' || !Object.hasOwn(bucketFilterMap, agingFilter)) agingFilter = '';
    const showAll = truthy(input.show_all) && !auth.isExecutive();
    const searchQuery = trim(input.q ?? '');

    let sql = 'SELECT l.*, c.name as company_name, c.account_type FROM ledger_entries l JOIN companies c ON c.id = l.company_id';
    const where = [];
    let params = [];
    if (!showAll) where.push('l.balance > 0.009');
    if (companyId) {
      where.push('l.company_id = ?');
      params.push(companyId);
    } else {
      const [bs, bp] = branchWhereStandalone(auth, 'c');
      if (bs !== '') {
        where.push(bs.replace(/^\s*WHERE\s*/i, ''));
        params = params.concat(bp);
      }
    }
    if (where.length) sql += ' WHERE ' + where.join(' AND ');
    sql += ' ORDER BY UPPER(l.billing_date) COLLATE "C" ASC NULLS FIRST, l.id ASC';
    const rows = await all(sql, params);
    const due = await makeImplicitDue();

    let summary = rows.map((r) => {
      const d = daysOverdue(dueOf(r, due));
      const sinceBilling = daysOverdue(r.billing_date);
      const isPaid = toFloat(r.balance) <= 0.009;
      r.deduction = toFloat(r.balance);
      r.is_paid = isPaid;
      r.is_overdue = !isPaid && d !== null && d > 0;
      r.days = r.is_overdue ? d : sinceBilling;
      r.aging_bucket = isPaid ? 'Paid' : agingBucket(d);
      return r;
    });

    // Owner / accounting accounts only see entries that are past due.
    if (auth.isExecutive()) summary = summary.filter((r) => r.is_overdue);

    if (agingFilter) summary = summary.filter((r) => r.aging_bucket === bucketFilterMap[agingFilter]);

    if (searchQuery !== '') {
      const needle = searchQuery.toLowerCase();
      summary = summary.filter((r) =>
        [r.company_name, r.deduction_remarks, r.remarks, r.soa_number, r.billing_date, r.amount]
          .map((x) => x ?? '').join(' ').toLowerCase().includes(needle)
      );
    }
    return { ok: true, data: summary };
  },

  // ---------------------------------------------------------------- COMPANIES
  async get_companies(input, auth) {
    const [w, p] = branchWhereStandalone(auth, 'c');
    const data = await all(
      `SELECT c.*, COALESCE(SUM(l.balance),0) as outstanding, COUNT(l.id) as entry_count
       FROM companies c LEFT JOIN ledger_entries l ON l.company_id = c.id
       ${w}
       GROUP BY c.id ORDER BY UPPER(c.name) COLLATE "C" ASC, c.id ASC`, p);
    return { ok: true, data };
  },

  async get_company(input, auth) {
    const id = toInt(input.id);
    await requireCompanyAccess(auth, id);
    const row = await one('SELECT * FROM companies WHERE id = ?', [id]);
    if (!row) jsonExit({ ok: false, error: 'Not found.' }, 404);
    return { ok: true, data: row };
  },

  async create_company(input, auth) { return saveCompany(input, auth, 'create_company'); },
  async update_company(input, auth) { return saveCompany(input, auth, 'update_company'); },

  async delete_company(input, auth) {
    const id = toInt(input.id);
    await requireCompanyAccess(auth, id);
    const name = await scalar('SELECT name FROM companies WHERE id=?', [id]);
    // Billing transactions already posted into this company's ledger go with its entries.
    await exec('DELETE FROM billing_transactions WHERE ledger_entry_id IN (SELECT id FROM ledger_entries WHERE company_id = ?)', [id]);
    await exec('DELETE FROM companies WHERE id=?', [id]);
    return { ok: true, message: `Company "${name ?? ''}" and its ledger entries were deleted.` };
  },

  async update_company_status(input, auth) {
    const id = toInt(input.id);
    const newStatus = input.status ?? '';
    if (!STATUSES.includes(newStatus)) jsonExit({ ok: false, error: 'Invalid status value.' }, 400);
    await requireCompanyAccess(auth, id);
    await exec('UPDATE companies SET status=? WHERE id=?', [newStatus, id]);
    return { ok: true, message: `Status updated to ${newStatus}.` };
  },

  async get_branches(input, auth) {
    const branches = await all(`SELECT username, full_name FROM users WHERE role = 'branch' ORDER BY UPPER(username) COLLATE "C" ASC`);
    const stats = {};
    if (auth.isAdmin() || auth.isAccounting()) {
      const rows = await all(
        `SELECT c.branch, COUNT(DISTINCT c.id) AS company_count, COALESCE(SUM(l.balance),0) AS outstanding
         FROM companies c LEFT JOIN ledger_entries l ON l.company_id = c.id
         GROUP BY c.branch ORDER BY c.branch NULLS FIRST`);
      for (const r of rows) stats[r.branch ?? ''] = r;
    }
    // PHP encoded an empty array as [] (not {}).
    return { ok: true, data: { branches, stats: Object.keys(stats).length ? stats : [] } };
  },

  // ---------------------------------------------------------------- LEDGER
  async get_ledger(input, auth) {
    const companyId = isSet(input.company_id) && input.company_id !== '' ? toInt(input.company_id) : null;
    if (companyId) await requireCompanyAccess(auth, companyId);
    await ensureTaxOffColumn();
    let sql = 'SELECT l.*, c.name as company_name, c.status as company_status, c.account_type as account_type, h.name as via_hmo_name FROM ledger_entries l JOIN companies c ON c.id = l.company_id LEFT JOIN companies h ON h.id = l.via_hmo_id';
    let params = [];
    if (companyId) {
      sql += ' WHERE l.company_id = ?';
      params.push(companyId);
    } else {
      const [bs, bp] = branchWhereStandalone(auth, 'c');
      sql += bs;
      params = bp;
    }
    sql += ' ORDER BY UPPER(l.billing_date) COLLATE "C" DESC NULLS LAST, l.id DESC';
    const entries = await all(sql, params);
    const due = await makeImplicitDue();

    const selectedCompany = companyId ? await one('SELECT * FROM companies WHERE id=?', [companyId]) : null;

    // how many payments each row has (the "+ Payment" button shows it); 0 everywhere until the payments table exists
    const payCounts = new Map();
    const paymentsOn = await paymentsEnabled();
    if (paymentsOn && entries.length) {
      const counts = await all('SELECT ledger_entry_id, COUNT(*) AS n FROM ledger_payments GROUP BY ledger_entry_id');
      counts.forEach((c) => payCounts.set(String(c.ledger_entry_id), toInt(c.n)));
    }
    const payTaxes = new Map();
    if (paymentsOn && entries.length) {
      const sums = await all('SELECT ledger_entry_id, COUNT(*) AS n, COALESCE(SUM(tax_amount), 0) AS t, COALESCE(SUM(amount), 0) AS a, COALESCE(SUM(net_amount - pe_amount - ca_amount - dc_amount), 0) AS b FROM ledger_payments WHERE net_amount IS NOT NULL GROUP BY ledger_entry_id');
      sums.forEach((c) => payTaxes.set(String(c.ledger_entry_id), { n: toInt(c.n), t: toFloat(c.t), a: toFloat(c.a), b: toFloat(c.b) }));
    }
    // the amount received by each payment of a row, oldest first (the Ledger's "Amount Received" column)
    // ...and the net amount processed of each payment (never added together: one value per payment)
    const payAmounts = new Map();
    const payNets = new Map();
    if (paymentsOn && entries.length) {
      const pct = await taxWithheldPercent();
      const list = await all("SELECT ledger_entry_id, amount, net_amount, tax_amount, pe_amount, ca_amount, dc_amount FROM ledger_payments ORDER BY COALESCE(payment_date, '') ASC, id ASC");
      const grouped = new Map();
      for (const x of list) {
        const k = String(x.ledger_entry_id);
        if (!grouped.has(k)) grouped.set(k, []);
        grouped.get(k).push(x);
      }
      for (const ent of entries) {
        const k = String(ent.id);
        const mine = grouped.get(k);
        if (!mine) continue;
        payAmounts.set(k, mine.map((x) => toFloat(x.amount)));
        payNets.set(k, paymentBreakdown(ent, mine, pct, false).map((line) => line.net));
      }
    }
    for (const r of entries) {
      r.pay_amounts = payAmounts.get(String(r.id)) || [];
      r.pay_nets = payNets.get(String(r.id)) || [];
      const pt = payTaxes.get(String(r.id));
      r.pay_net = pt ? pt.n : 0; // payments entered with a net amount (their taxes replace the automatic Tax W/H)
      r.pay_tax = pt ? pt.t : 0;
      r.pay_recv = pt ? pt.a : 0; // what those payments received
      r.pay_base = pt ? pt.b : 0; // the part of the SOA they cover after deductions
    }
    for (const r of entries) r.payment_count = payCounts.get(String(r.id)) || 0;
    // entries whose payment has a Tax W/H typed by the user (the Ledger shows a "manual" tag)
    const manualTax = new Map();
    if (paymentsOn && entries.length) {
      (await all('SELECT ledger_entry_id, COALESCE(SUM(tax_amount), 0) AS t FROM ledger_payments WHERE tax_manual GROUP BY ledger_entry_id')).forEach((x) => manualTax.set(String(x.ledger_entry_id), round(toFloat(x.t), 2)));
    }
    for (const r of entries) { r.pay_manual = manualTax.has(String(r.id)); r.pay_manual_total = manualTax.get(String(r.id)) || 0; }
    // proof of payment files of each row (names only; the file itself opens through get_payment_proof)
    for (const r of entries) r.proofs = [];
    if (paymentsOn && entries.length) {
      await ensureProofTable();
      const pf = await all('SELECT f.id, f.file_name, f.mime, f.size, p.ledger_entry_id FROM payment_proofs f JOIN ledger_payments p ON p.id = f.payment_id ORDER BY f.id');
      const byEntry = new Map();
      for (const f of pf) {
        const k = String(f.ledger_entry_id);
        if (!byEntry.has(k)) byEntry.set(k, []);
        byEntry.get(k).push({ id: toInt(f.id), file_name: f.file_name, mime: f.mime, size: toInt(f.size) });
      }
      for (const r of entries) r.proofs = byEntry.get(String(r.id)) || [];
    }

    const agingTally = {};
    for (const r of entries) {
      if (toFloat(r.balance) <= 0.009) continue;
      const bucket = agingBucket(daysOverdue(dueOf(r, due)));
      agingTally[bucket] = (agingTally[bucket] ?? 0) + toFloat(r.balance);
    }

    for (const r of entries) {
      if (toFloat(r.balance) <= 0.009) {
        r.is_paid = true;
        r.is_overdue = false;
        r.days_overdue = null;
        r.aging_bucket = 'Paid';
        continue;
      }
      const d = daysOverdue(dueOf(r, due));
      r.is_paid = false;
      r.is_overdue = d !== null && d > 0;
      r.days_overdue = d;
      r.aging_bucket = agingBucket(d);
    }

    let companySummary = [];
    if (!companyId) {
      const [bws, bps] = branchWhereStandalone(auth, 'c');
      const rows = await all(
        `SELECT c.id, c.name, c.status, c.account_type, COUNT(l.id) as entry_count, COALESCE(SUM(l.balance),0) as outstanding
         FROM companies c LEFT JOIN ledger_entries l ON l.company_id = c.id
         ${bws}
         GROUP BY c.id ORDER BY c.id`, bps);
      const byCompany = new Map();
      for (const row of rows) {
        if (toInt(row.entry_count) === 0) continue; // no ledger entries at all -- nothing to show
        byCompany.set(toInt(row.id), {
          id: toInt(row.id),
          name: row.name,
          status: row.status,
          account_type: row.account_type,
          outstanding: toFloat(row.outstanding),
          worst_days_overdue: null,
          soonest_days_until_due: null,
        });
      }
      for (const r of entries) {
        if (r.is_paid) continue;
        const c = byCompany.get(toInt(r.company_id));
        if (!c) continue;
        const d = r.days_overdue;
        if (d === null) continue;
        if (d > 0) {
          if (c.worst_days_overdue === null || d > c.worst_days_overdue) c.worst_days_overdue = d;
        } else {
          const untilDue = -d;
          if (c.soonest_days_until_due === null || untilDue < c.soonest_days_until_due) c.soonest_days_until_due = untilDue;
        }
      }
      companySummary = [...byCompany.values()].sort((a, b) => b.outstanding - a.outstanding);
    }

    return { ok: true, data: {
      entries,
      company: selectedCompany,
      totals: { amount: sum(entries, 'amount'), paid: sum(entries, 'paid_amount'), balance: sum(entries, 'balance') },
      tax_percent: await taxWithheldPercent(),
      payments_enabled: paymentsOn,
      aging_tally: Object.keys(agingTally).length ? agingTally : [],
      company_summary: companySummary,
    } };
  },

  async quick_add_ledger(input, auth) {
    const cid = toInt(input.company_id);
    await requireCompanyAccess(auth, cid);
    const cName = await scalar('SELECT name FROM companies WHERE id = ?', [cid]);
    const billingDate = todayYmd();
    const cp = (await autoCoveredPeriodEnabled()) ? coveredPeriodForBilling(billingDate, await coveredPeriodRules()) : null; // follows the billing date when the Settings switch is ON
    const id = await insertId(
      `INSERT INTO ledger_entries (company_id, company_name, billing_date, period_from, period_to, period_date, amount, tax_withheld, surcharge, rebate, paid_amount, receivable_amount, balance)
       VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 0, 0, 0)`,
      [cid, cName || null, billingDate, cp?.from ?? null, cp?.to ?? null, cp ? normalizePeriod(cp.from) : null]
    );
    return { ok: true, id };
  },

  // Switch the automatic Tax W/H off (or back on) for the chosen ledger entries only.
  // Off = Tax W/H 0, so Receivable = Amount + Surcharge - Rebate. Nothing else on the entry changes.
  async set_tax_off(input, auth) {
    if (auth.isStaff()) jsonExit({ ok: false, error: 'Staff accounts cannot change Tax W/H.' }, 403);
    const ids = [...new Set((Array.isArray(input.ids) ? input.ids : []).map(toInt).filter((n) => n > 0))];
    if (!ids.length) jsonExit({ ok: false, error: 'Choose at least one ledger entry.' }, 400);
    if (ids.length > 1000) jsonExit({ ok: false, error: 'Please choose 1,000 entries or fewer at a time.' }, 400);
    const off = truthy(input.off);
    await ensureTaxOffColumn();
    const pct = await taxWithheldPercent();
    const done = {};
    let changed = 0;
    let who = '';
    for (const id of ids) {
      const row = await one('SELECT l.*, c.account_type AS acct_type, c.name AS co_name FROM ledger_entries l JOIN companies c ON c.id = l.company_id WHERE l.id = ?', [id]);
      if (!row) continue;
      await requireCompanyAccess(auth, toInt(row.company_id));
      if (!who) who = row.co_name || row.company_name || '';
      const tax = await entryTaxFor({ ...row, id, tax_off: off }, false, pct);
      row.tax_withheld = tax;
      const [receivable, balance] = recalcRow(row);
      await exec(
        `UPDATE ledger_entries SET tax_off = ?, tax_withheld = ?, receivable_amount = ?, balance = ?, updated_at = (now() AT TIME ZONE 'Asia/Manila') WHERE id = ?`,
        [off, tax, receivable, balance, id]);
      done[id] = { tax_off: off, tax_withheld: tax, receivable_amount: receivable, balance };
      changed++;
    }
    if (!changed) jsonExit({ ok: false, error: 'Nothing to change: Charge to Company entries never have Tax W/H.' }, 400);
    return { ok: true, count: changed, off, who, rows: done, message: `Tax W/H turned ${off ? 'OFF' : 'ON'} for ${changed} entr${changed === 1 ? 'y' : 'ies'}.` };
  },


  // ---- several payments on one ledger row
  async get_payments(input, auth) {
    const id = toInt(input.ledger_entry_id);
    const cid = await scalar('SELECT company_id FROM ledger_entries WHERE id = ?', [id]);
    if (!cid) jsonExit({ ok: false, error: 'Entry not found.' }, 404);
    await requireCompanyAccess(auth, toInt(cid));
    if (!(await paymentsEnabled())) {
      const e = await one('SELECT id, soa_number, amount, receivable_amount, paid_amount, balance, payment_date FROM ledger_entries WHERE id = ?', [id]);
      return { ok: true, data: { enabled: false, entry: e, payments: [], payment_count: 0 } };
    }
    return { ok: true, data: await paymentsReply(id) };
  },

  async add_payment(input, auth) {
    const id = toInt(input.ledger_entry_id);
    const cid = await scalar('SELECT company_id FROM ledger_entries WHERE id = ?', [id]);
    if (!cid) jsonExit({ ok: false, error: 'Entry not found.' }, 404);
    await requireCompanyAccess(auth, toInt(cid));
    if (!(await paymentsEnabled())) jsonExit({ ok: false, error: 'Payments are not set up yet. Run database/add_ledger_payments.sql in Supabase first.' }, 400);
    const p = cleanPayment(input);
    // a row that still has Paid typed in directly (no payment record yet) keeps that amount as its first payment
    await mirrorRowToPayments(id);
    const math = await paymentMath(id, p);
    await exec(
      `INSERT INTO ledger_payments (ledger_entry_id, payment_date, amount, check_ref, check_date, payment_method, payment_method_bank, payment_method_other, remarks, pe_amount, ca_amount, dc_amount, tax_amount, net_amount, tax_manual)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, p.payment_date, math.received, p.check_ref, p.check_date, p.payment_method, p.payment_method_bank, p.payment_method_other, p.remarks, p.pe_amount, p.ca_amount, p.dc_amount, math.tax, math.net, !!p.tax_manual]);
    await shiftEntryDeductions(id, p.pe_amount, p.ca_amount, p.dc_amount);
    const newId = toInt(await scalar('SELECT id FROM ledger_payments WHERE ledger_entry_id = ? ORDER BY id DESC LIMIT 1', [id]));
    const row = await syncRowFromPayments(id);
    return { ok: true, row, payment_id: newId, data: await paymentsReply(id) };
  },

  // Type the Tax W/H of an entry that has ONE payment straight in the Ledger (tax = null / empty: back to Auto).
  // With two or more payments the tax is set on each payment in the payments window.
  async set_payment_tax(input, auth) {
    const id = toInt(input.ledger_entry_id);
    const cid = await scalar('SELECT company_id FROM ledger_entries WHERE id = ?', [id]);
    if (!cid) jsonExit({ ok: false, error: 'Entry not found.' }, 404);
    await requireCompanyAccess(auth, toInt(cid));
    if (!(await paymentsEnabled())) jsonExit({ ok: false, error: 'Payments are not set up yet.' }, 400);
    const manual = !(input.tax === null || input.tax === undefined || trim(String(input.tax)) === '');
    const typed = manual ? Math.max(0, round(toFloat(input.tax), 2)) : 0;
    let pays = await all('SELECT * FROM ledger_payments WHERE ledger_entry_id = ?', [id]);
    if (pays.length === 0) { // Paid typed straight in the row: it becomes the payment first
      await mirrorRowToPayments(id);
      pays = await all('SELECT * FROM ledger_payments WHERE ledger_entry_id = ?', [id]);
    }
    if (pays.length === 0) jsonExit({ ok: false, error: 'Enter the Paid amount first. Tax W/H is withheld on what was paid.' }, 400);
    if (pays.length > 1) jsonExit({ ok: false, error: 'This entry has more than one payment. Open its payments (the × button) and set the tax on each payment.' }, 400);
    const pay = pays[0];
    const math = await paymentMath(id, {
      amount: toFloat(pay.amount), pe_amount: toFloat(pay.pe_amount), ca_amount: toFloat(pay.ca_amount), dc_amount: toFloat(pay.dc_amount),
      pay_tax: true, recv: true, tax_manual: manual, manual_tax: typed,
    });
    await exec('UPDATE ledger_payments SET amount = ?, tax_amount = ?, net_amount = ?, tax_manual = ? WHERE id = ?', [math.received, math.tax, math.net, manual, pay.id]);
    const row = await syncRowFromPayments(id);
    const now = await one('SELECT tax_withheld FROM ledger_entries WHERE id = ?', [id]);
    return { ok: true, row: { ...row, tax_withheld: toFloat(now?.tax_withheld), pay_manual: manual, pay_manual_total: manual ? math.tax : 0 } };
  },

  // Proof of payment: attach / remove a photo or PDF on one payment (opened with get_payment_proof)
  async add_payment_proof(input, auth) {
    let pid = toInt(input.payment_id);
    if (!pid && toInt(input.ledger_entry_id)) {
      // uploaded straight from the Ledger row: attach to the latest payment of that entry (a typed Paid amount becomes a payment first)
      const eid = toInt(input.ledger_entry_id);
      await requireCompanyAccess(auth, toInt(await scalar('SELECT company_id FROM ledger_entries WHERE id = ?', [eid])));
      if (await paymentsEnabled()) await mirrorRowToPayments(eid);
      const latest = await scalar("SELECT id FROM ledger_payments WHERE ledger_entry_id = ? ORDER BY COALESCE(payment_date, '') DESC, id DESC LIMIT 1", [eid]);
      if (!latest) jsonExit({ ok: false, error: 'Add a payment first (type the Paid amount), then attach the proof.' }, 400);
      pid = toInt(latest);
    }
    const pay = await one('SELECT id, ledger_entry_id FROM ledger_payments WHERE id = ?', [pid]);
    if (!pay) jsonExit({ ok: false, error: 'Payment not found. Save the payment first.' }, 404);
    await requireCompanyAccess(auth, toInt(await scalar('SELECT company_id FROM ledger_entries WHERE id = ?', [pay.ledger_entry_id])));
    await ensureProofTable();
    const buf = Buffer.from(String(input.data ?? '').replace(/^data:[^,]*,/, ''), 'base64');
    if (!buf.length) jsonExit({ ok: false, error: 'The file is empty.' }, 400);
    if (buf.length > PROOF_MAX_BYTES) jsonExit({ ok: false, error: `That file is too big (max ${PROOF_MAX_BYTES / 1024 / 1024} MB). Photos are shrunk automatically; for a PDF, send a smaller one.` }, 400);
    const mime = sniffProof(buf);
    if (!mime) jsonExit({ ok: false, error: 'Only photos (JPG, PNG, WebP, GIF) and PDF files are allowed.' }, 400);
    if (toInt(await scalar('SELECT COUNT(*) FROM payment_proofs WHERE payment_id = ?', [pid])) >= PROOF_MAX_FILES) {
      jsonExit({ ok: false, error: `A payment can have up to ${PROOF_MAX_FILES} proof files. Remove one first.` }, 400);
    }
    const name = trim(input.file_name ?? '').replace(/[\\/:*?"<>|\r\n]+/g, '-').slice(0, 120) || (mime === 'application/pdf' ? 'proof.pdf' : 'proof');
    await exec('INSERT INTO payment_proofs (payment_id, file_name, mime, size, data, uploaded_by) VALUES (?, ?, ?, ?, ?, ?)',
      [pid, name, mime, buf.length, buf, auth.user?.username ?? null]);
    return { ok: true, data: await paymentsReply(toInt(pay.ledger_entry_id)) };
  },

  async delete_payment_proof(input, auth) {
    await ensureProofTable();
    const f = await one('SELECT f.id, p.ledger_entry_id FROM payment_proofs f JOIN ledger_payments p ON p.id = f.payment_id WHERE f.id = ?', [toInt(input.id)]);
    if (!f) jsonExit({ ok: false, error: 'File not found.' }, 404);
    await requireCompanyAccess(auth, toInt(await scalar('SELECT company_id FROM ledger_entries WHERE id = ?', [f.ledger_entry_id])));
    await exec('DELETE FROM payment_proofs WHERE id = ?', [toInt(f.id)]);
    return { ok: true, data: await paymentsReply(toInt(f.ledger_entry_id)) };
  },

  async update_payment(input, auth) {
    const pid = toInt(input.id);
    if (!(await paymentsEnabled())) jsonExit({ ok: false, error: 'Payments are not set up yet.' }, 400);
    const pay = await one('SELECT * FROM ledger_payments WHERE id = ?', [pid]);
    if (!pay) jsonExit({ ok: false, error: 'Payment not found.' }, 404);
    const cid = await scalar('SELECT company_id FROM ledger_entries WHERE id = ?', [pay.ledger_entry_id]);
    await requireCompanyAccess(auth, toInt(cid));
    const p = cleanPayment(input);
    const math = await paymentMath(toInt(pay.ledger_entry_id), p);
    await exec(
      `UPDATE ledger_payments SET payment_date = ?, amount = ?, check_ref = ?, check_date = ?, payment_method = ?,
              payment_method_bank = ?, payment_method_other = ?, remarks = ?, pe_amount = ?, ca_amount = ?, dc_amount = ?, tax_amount = ?, net_amount = ?, tax_manual = ? WHERE id = ?`,
      [p.payment_date, math.received, p.check_ref, p.check_date, p.payment_method, p.payment_method_bank, p.payment_method_other, p.remarks, p.pe_amount, p.ca_amount, p.dc_amount, math.tax, math.net, !!p.tax_manual, pid]);
    await shiftEntryDeductions(toInt(pay.ledger_entry_id), p.pe_amount - toFloat(pay.pe_amount), p.ca_amount - toFloat(pay.ca_amount), p.dc_amount - toFloat(pay.dc_amount));
    const row = await syncRowFromPayments(toInt(pay.ledger_entry_id));
    return { ok: true, row, data: await paymentsReply(toInt(pay.ledger_entry_id)) };
  },

  async delete_payment(input, auth) {
    const pid = toInt(input.id);
    if (!(await paymentsEnabled())) jsonExit({ ok: false, error: 'Payments are not set up yet.' }, 400);
    const pay = await one('SELECT * FROM ledger_payments WHERE id = ?', [pid]);
    if (!pay) jsonExit({ ok: false, error: 'Payment not found.' }, 404);
    const cid = await scalar('SELECT company_id FROM ledger_entries WHERE id = ?', [pay.ledger_entry_id]);
    await requireCompanyAccess(auth, toInt(cid));
    await exec('DELETE FROM ledger_payments WHERE id = ?', [pid]);
    await shiftEntryDeductions(toInt(pay.ledger_entry_id), -toFloat(pay.pe_amount), -toFloat(pay.ca_amount), -toFloat(pay.dc_amount));
    const row = await syncRowFromPayments(toInt(pay.ledger_entry_id));
    return { ok: true, row, data: await paymentsReply(toInt(pay.ledger_entry_id)) };
  },

  async inline_update_ledger(input, auth) {
    const allowed = ['billing_date', 'period_date', 'covered_period', 'soa_number', 'amount', 'tax_withheld', 'surcharge',
      'payment_date', 'check_ref', 'check_date', 'paid_amount', 'due_date', 'remarks', 'deduction_remarks',
      'payment_method', 'payment_method_bank', 'payment_method_other',
      'provider_excess', 'concern_amount', 'disc_amount', 'pe_on', 'ca_on', 'dc_on'];
    const id = toInt(input.id);
    const field = input.field ?? '';
    let value = input.value ?? null;

    if (!id || !allowed.includes(field)) jsonExit({ ok: false, error: 'Invalid field.' }, 400);
    await ensureTaxOffColumn();
    if (field === 'tax_withheld') jsonExit({ ok: false, error: 'Tax W/H is calculated automatically (Amount x tax %).' }, 400);
    if (auth.isStaff() && !STAFF_EDITABLE_FIELDS.includes(field)) {
      jsonExit({ ok: false, error: 'Staff accounts can only edit Payment Date, Check Ref and Paid.' }, 403);
    }

    const row = await one('SELECT * FROM ledger_entries WHERE id = ?', [id]);
    if (!row) jsonExit({ ok: false, error: 'Entry not found.' }, 404);
    await requireCompanyAccess(auth, toInt(row.company_id));

    if (field === 'covered_period') {
      // "2026-09-18|2026-09-30" (or '' to clear). period_date keeps the month so Reports by Month still works.
      const [pf, pt] = String(value ?? '').split('|').map((x) => x.trim());
      const ymd = /^\d{4}-\d{2}-\d{2}$/;
      if (!pf && !pt) {
        await exec(`UPDATE ledger_entries SET period_from=NULL, period_to=NULL, period_date=NULL, updated_at=(now() AT TIME ZONE 'Asia/Manila') WHERE id=?`, [id]);
      } else {
        if (!ymd.test(pf || '') || !ymd.test(pt || '')) jsonExit({ ok: false, error: 'Enter both dates for the covered period.' }, 400);
        if (pf > pt) jsonExit({ ok: false, error: 'The covered period "to" date cannot be before the "from" date.' }, 400);
        await exec(`UPDATE ledger_entries SET period_from=?, period_to=?, period_date=?, updated_at=(now() AT TIME ZONE 'Asia/Manila') WHERE id=?`, [pf, pt, normalizePeriod(pf), id]);
      }
      return { ok: true, receivable_amount: row.receivable_amount, balance: row.balance };
    }

    if (['amount', 'tax_withheld', 'surcharge', 'paid_amount', 'provider_excess', 'concern_amount', 'disc_amount'].includes(field)) {
      value = value === '' || value === null ? 0 : toFloat(value);
    } else if (['pe_on', 'ca_on', 'dc_on'].includes(field)) {
      value = truthy(value);
    } else if (field === 'period_date') {
      // Always stored as the 1st of the month: "2026-06-01" = June 2026.
      if (value === '' || value === null) {
        value = null;
      } else {
        value = normalizePeriod(value);
        if (value === null) jsonExit({ ok: false, error: 'Choose a month and a year for the Period Date.' }, 400);
      }
    } else if (['billing_date', 'payment_date', 'due_date', 'check_date'].includes(field)) {
      value = value === '' ? null : value === null ? null : String(value);
    } else if (field === 'soa_number') {
      value = elvis(trim(value).toUpperCase(), null);
    } else if (field === 'payment_method') {
      value = trim(value);
      value = PAYMENT_METHODS.includes(value) ? value : null;
    } else if (field === 'payment_method_bank') {
      value = trim(value);
      value = PAYMENT_BANKS.includes(value) ? value : null;
    } else {
      value = elvis(trim(value), null);
    }

    let sharedSoa = false;
    if (field === 'soa_number' && value) {
      const holder = await soaNumberHolder(value, id);
      if (holder && holder.where === 'ledger' && truthy(input.allow_shared)) {
        sharedSoa = true; // confirmed: two payments use the same SOA
      } else if (holder && holder.where === 'ledger') {
        // The browser asks "use the same SOA on both payments?" and retries with allow_shared.
        jsonExit({ ok: false, code: 'SOA_SHARED', error: `SOA number "${String(value).toUpperCase()}" is already in use — ${holder.text}.` }, 409);
      } else if (holder) {
        jsonExit({ ok: false, error: `SOA number "${value}" is already in use — ${holder.text}. Add a letter like A or B for a supplementary copy, or use a different number.` }, 409);
      }
    }

    const payLinked = field === 'paid_amount' || PAY_FIELDS.includes(field);
    const payOn = payLinked && (await paymentsEnabled());
    if (payOn) {
      const n = toInt(await scalar('SELECT COUNT(*) FROM ledger_payments WHERE ledger_entry_id = ?', [id]));
      if (n > 1) jsonExit({ ok: false, code: 'MULTI_PAYMENT', error: `This entry has ${n} payments. Use the + Payment button to change them.` }, 409);
    }

    row[field] = value;
    // Tax W/H is automatic (view only in the Ledger): Amount x the tax % (Settings, 2 by default), none for
    // Charge to Company accounts. It is re-derived on every edit so every row follows the same formula.
    // Rebate is NOT calculated: only a rebate that someone actually enters reduces the balance. An unpaid
    // difference stays outstanding until it is paid.
    const acctType = await scalar('SELECT account_type FROM companies WHERE id = ?', [toInt(row.company_id)]);
    const autoTax = await entryTaxFor(row, false, await taxWithheldPercent());
    row.tax_withheld = autoTax;
    const [receivable, balance] = recalcRow(row);

    // `field` is checked against the allow-list above, so it's safe to put in the SQL.
    await exec(
      `UPDATE ledger_entries SET ${field} = ?, receivable_amount = ?, balance = ?, updated_at = (now() AT TIME ZONE 'Asia/Manila') WHERE id = ?`,
      [value, receivable, balance, id]
    );
    await exec('UPDATE ledger_entries SET tax_withheld = ? WHERE id = ?', [autoTax, id]);
    if (payOn) await mirrorRowToPayments(id);

    if (field === 'soa_number') {
      if (value) {
        await recordSoaNumberUsed(value, row.company_id, id, sharedSoa);
      } else {
        await releaseSoaForEntry(id);
      }
    }

    const due = await makeImplicitDue();
    return {
      ok: true,
      receivable_amount: receivable,
      balance,
      tax_withheld: autoTax,
      deduction: balance,
      aging_bucket: agingBucket(daysOverdue(dueOf(row, due))),
    };
  },

  async delete_ledger(input, auth) {
    // Only Admin and Executive accounts may delete ledger data. Staff and Branch accounts may not.
    if (!auth.isAdmin() && !auth.isExecutive() && !auth.isAccounting()) {
      jsonExit({ ok: false, error: 'Only Admin, Accounting and Executive accounts can delete ledger entries.' }, 403);
    }
    const id = toInt(input.id);
    const cid = await scalar('SELECT company_id FROM ledger_entries WHERE id=?', [id]);
    if (!cid) jsonExit({ ok: false, error: 'Entry not found.' }, 404);
    await requireCompanyAccess(auth, toInt(cid));
    // Free the SOA number first; otherwise the tracker row stays USED forever and blocks the number.
    await releaseSoaForEntry(id);
    // The Billing transaction that was posted into this entry goes too, so it doesn't stay "POSTED" with nothing behind it.
    await exec('DELETE FROM billing_transactions WHERE ledger_entry_id = ?', [id]);
    await exec('DELETE FROM ledger_entries WHERE id=?', [id]);
    return { ok: true, message: 'Ledger entry deleted.' };
  },

  // Move a charge from an HMO's ledger onto the company that HMO is linked to.
  async charge_entry_to_company(input, auth) {
    const id = toInt(input.id);
    const entry = await one('SELECT id, company_id FROM ledger_entries WHERE id=?', [id]);
    if (!entry) jsonExit({ ok: false, error: 'Entry not found.' }, 404);
    await requireCompanyAccess(auth, toInt(entry.company_id));
    const hmo = await one('SELECT id, account_type, linked_company_id FROM companies WHERE id=?', [toInt(entry.company_id)]);
    if (!hmo || hmo.account_type !== 'HMO') jsonExit({ ok: false, error: 'Only HMO charges can be charged to a company.' }, 400);
    if (!hmo.linked_company_id) jsonExit({ ok: false, error: 'This HMO is not linked to a company yet. Edit the HMO under Companies and choose its company.' }, 400);
    const target = await one('SELECT id, name FROM companies WHERE id=?', [toInt(hmo.linked_company_id)]);
    if (!target) jsonExit({ ok: false, error: 'The linked company no longer exists.' }, 400);
    await requireCompanyAccess(auth, toInt(target.id));
    await exec('UPDATE ledger_entries SET company_id=?, company_name=?, via_hmo_id=? WHERE id=?', [toInt(target.id), target.name, toInt(hmo.id), id]);
    return { ok: true, message: `Charged to ${target.name}.` };
  },

  // Undo the above: send the charge back to the HMO it came from.
  async return_entry_to_hmo(input, auth) {
    const id = toInt(input.id);
    const entry = await one('SELECT id, company_id, via_hmo_id FROM ledger_entries WHERE id=?', [id]);
    if (!entry) jsonExit({ ok: false, error: 'Entry not found.' }, 404);
    if (!entry.via_hmo_id) jsonExit({ ok: false, error: 'This entry was not charged through an HMO.' }, 400);
    await requireCompanyAccess(auth, toInt(entry.company_id));
    await requireCompanyAccess(auth, toInt(entry.via_hmo_id));
    const hmoName = await scalar('SELECT name FROM companies WHERE id=?', [toInt(entry.via_hmo_id)]);
    await exec('UPDATE ledger_entries SET company_id=?, company_name=?, via_hmo_id=NULL WHERE id=?', [toInt(entry.via_hmo_id), hmoName, id]);
    return { ok: true, message: `Returned to ${hmoName}.` };
  },

  // ---------------------------------------------------------------- BILLING (POS-style)
  // A billing transaction is opened with patient / service / amount, an HMO and
  // a company. "Bill to" says which of the two gets charged. Posting it adds a
  // charge to that account's ledger; voiding it removes that charge again.
  async get_billing(input, auth) {
    const b = auth.branch();
    const w = b === null ? '' : ' WHERE (LOWER(h.branch) = LOWER(?) OR LOWER(c.branch) = LOWER(?))';
    const p = b === null ? [] : [b, b];
    const data = await all(
      `SELECT t.*, h.name AS hmo_name, c.name AS company_name
       FROM billing_transactions t
       LEFT JOIN companies h ON h.id = t.hmo_id
       LEFT JOIN companies c ON c.id = t.company_id
       ${w}
       ORDER BY t.id DESC LIMIT 500`, p);
    return { ok: true, data };
  },

  async save_billing(input, auth) {
    const id = toInt(input.id);
    const billTo = input.bill_to === 'COMPANY' ? 'COMPANY' : 'HMO';
    // One account per transaction: an HMO, or a "Charge to company" account
    const hmoId = billTo === 'HMO' ? toInt(input.hmo_id) || null : null;
    const companyId = billTo === 'COMPANY' ? toInt(input.company_id) || null : null;
    const amount = toFloat(input.amount);
    const patient = trim(input.patient_name ?? '');
    const service = trim(input.service ?? '');
    const remarks = elvis(trim(input.remarks ?? ''), null);
    const txnDate = elvis(trim(input.txn_date ?? ''), todayYmd());
    let periodFrom = trim(input.period_from ?? '') || null;
    let periodTo = trim(input.period_to ?? '') || null;
    if (!periodFrom && !periodTo && (await autoCoveredPeriodEnabled())) {
      // No covered period given: work it out from the billing date (Settings switch).
      const cp = coveredPeriodForBilling(txnDate, await coveredPeriodRules());
      if (cp) { periodFrom = cp.from; periodTo = cp.to; }
    }
    const soa = trim(input.soa_number ?? '').toUpperCase() || null;

    if (!hmoId && !companyId) jsonExit({ ok: false, error: 'Choose an HMO.' }, 400);
    if (billTo === 'HMO' && !hmoId) jsonExit({ ok: false, error: 'Billing the HMO needs an HMO selected.' }, 400);
    if (billTo === 'COMPANY' && !companyId) jsonExit({ ok: false, error: 'Charge to company needs a charge account selected.' }, 400);
    if (amount < 0) jsonExit({ ok: false, error: 'Amount cannot be negative.' }, 400);
    if ((periodFrom && !periodTo) || (!periodFrom && periodTo)) jsonExit({ ok: false, error: 'Enter both dates for the covered period.' }, 400);
    if (periodFrom && periodTo && periodFrom > periodTo) jsonExit({ ok: false, error: 'The covered period "to" date cannot be before the "from" date.' }, 400);

    if (soa) {
      const holder = await soaNumberHolder(soa);
      if (holder) {
        jsonExit({ ok: false, error: `SOA number \"${soa}\" is already in use — ${holder.text}. Use a different number (or add A/B for a supplementary copy).` }, 409);
      }
    }

    if (hmoId) {
      const t = await scalar('SELECT account_type FROM companies WHERE id=?', [hmoId]);
      if (t !== 'HMO') jsonExit({ ok: false, error: 'The HMO you chose is not an HMO account.' }, 400);
      await requireCompanyAccess(auth, hmoId);
    }
    if (companyId) {
      const t = await scalar('SELECT account_type FROM companies WHERE id=?', [companyId]);
      if (t !== 'CHARGE') jsonExit({ ok: false, error: 'Choose a "Charge to company" account (add one under Companies).' }, 400);
      await requireCompanyAccess(auth, companyId);
    }

    if (!id) {
      const newId = await insertId(
        `INSERT INTO billing_transactions (txn_date, patient_name, service, amount, hmo_id, company_id, bill_to, status, remarks, period_from, period_to, soa_number)
         VALUES (?,?,?,?,?,?,?,'OPEN',?,?,?,?)`,
        [txnDate, patient, service, amount, hmoId, companyId, billTo, remarks, periodFrom, periodTo, soa]
      );
      return { ok: true, id: newId, message: 'Transaction opened.' };
    }

    const cur = await one('SELECT status FROM billing_transactions WHERE id=?', [id]);
    if (!cur) jsonExit({ ok: false, error: 'Transaction not found.' }, 404);
    if (cur.status !== 'OPEN') jsonExit({ ok: false, error: 'Only open transactions can be edited. Void it and open a new one.' }, 409);
    await exec(
      `UPDATE billing_transactions SET txn_date=?, patient_name=?, service=?, amount=?, hmo_id=?, company_id=?, bill_to=?, remarks=?, period_from=?, period_to=?, soa_number=? WHERE id=?`,
      [txnDate, patient, service, amount, hmoId, companyId, billTo, remarks, periodFrom, periodTo, soa, id]
    );
    return { ok: true, id, message: 'Transaction updated.' };
  },

  // Reads an uploaded SOA .xlsx (sent as base64) and returns what Billing needs to open a
  // transaction: the HMO it matches, billing date, SOA number, amounts and covered period.
  // It only reads the file; nothing is saved until the person confirms the import.
  async parse_soa(input, auth) {
    const name = trim(input.file_name ?? '') || 'SOA.xlsx';
    const b64 = String(input.data ?? '').replace(/^data:[^,]*,/, '');
    if (!b64) jsonExit({ ok: false, error: 'No file received.' }, 400);
    if (b64.length > 6_000_000) jsonExit({ ok: false, error: 'That file is too large (limit about 4 MB).' }, 413);
    const parsed = await parseSoa(Buffer.from(b64, 'base64'), name);
    if (parsed.error) return { ok: true, data: parsed };

    const [bw, bp] = branchWhere(auth, 'h');
    const hmos = await all(`SELECT h.id, h.name, h.code FROM companies h WHERE h.account_type = 'HMO' ${bw} ORDER BY UPPER(h.name) COLLATE "C" ASC`, bp);
    const { hmo, how } = matchHmo(parsed.company_name, hmos);
    let duplicate = null;
    if (parsed.soa_number) {
      const holder = await soaNumberHolder(parsed.soa_number);
      if (holder) duplicate = holder.text;
    }
    return { ok: true, data: { ...parsed, hmo_id: hmo ? String(hmo.id) : '', hmo_name: hmo ? hmo.name : '', hmo_match: how, duplicate } };
  },

  async post_billing(input, auth) {
    const id = toInt(input.id);
    const t = await one('SELECT * FROM billing_transactions WHERE id=?', [id]);
    if (!t) jsonExit({ ok: false, error: 'Transaction not found.' }, 404);
    if (t.status !== 'OPEN') jsonExit({ ok: false, error: 'This transaction is already posted or voided.' }, 409);
    const amount = toFloat(t.amount);
    if (amount <= 0) jsonExit({ ok: false, error: 'Enter an amount greater than zero before posting.' }, 400);

    const chargeId = toInt(t.bill_to === 'COMPANY' ? t.company_id : t.hmo_id);
    if (!chargeId) jsonExit({ ok: false, error: 'The account to bill no longer exists. Edit the transaction first.' }, 400);
    await requireCompanyAccess(auth, chargeId);

    const hmoName = t.hmo_id ? await scalar('SELECT name FROM companies WHERE id=?', [toInt(t.hmo_id)]) : null;
    const coName = t.company_id ? await scalar('SELECT name FROM companies WHERE id=?', [toInt(t.company_id)]) : null;
    const chargeName = t.bill_to === 'COMPANY' ? coName : hmoName;
    if (t.soa_number) {
      const holder = await soaNumberHolder(t.soa_number);
      if (holder) {
        jsonExit({ ok: false, error: `Can't post: SOA number "${t.soa_number}" is already in use — ${holder.text}. Edit the transaction and use a different number (or add A/B for a supplementary copy).` }, 409);
      }
    }
    const note = `${t.remarks ? `${trim(t.remarks)} ` : ''}[Billing #${id}]`;
    const periodMonth = t.period_from ? normalizePeriod(t.period_from) : null;

    const postTax = 0; // Tax W/H is withheld on what gets paid, so a new entry starts with none
    const entryId = await transaction(async (client) => {
      const eid = await insertId(
        `INSERT INTO ledger_entries (company_id, company_name, billing_date, soa_number, period_from, period_to, period_date, amount, tax_withheld, surcharge, rebate, paid_amount, receivable_amount, balance, remarks)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?)`,
        [chargeId, chargeName, t.txn_date || todayYmd(), t.soa_number || null, t.period_from || null, t.period_to || null, periodMonth, amount, postTax, amount - postTax, amount - postTax, note], client
      );
      await exec(
        `UPDATE billing_transactions SET status='POSTED', ledger_entry_id=?, posted_at=(now() AT TIME ZONE 'Asia/Manila') WHERE id=?`,
        [eid, id], client
      );
      return eid;
    });
    if (t.soa_number) await recordSoaNumberUsed(t.soa_number, chargeId, entryId);
    return { ok: true, id, ledger_entry_id: entryId, company_id: chargeId, message: `Posted to ${chargeName}'s ledger.` };
  },

  async void_billing(input, auth) {
    const id = toInt(input.id);
    const t = await one('SELECT * FROM billing_transactions WHERE id=?', [id]);
    if (!t) jsonExit({ ok: false, error: 'Transaction not found.' }, 404);
    if (t.status === 'VOID') jsonExit({ ok: false, error: 'Already voided.' }, 409);

    if (t.status === 'POSTED' && t.ledger_entry_id) {
      const e = await one('SELECT id, company_id, paid_amount FROM ledger_entries WHERE id=?', [toInt(t.ledger_entry_id)]);
      if (e) {
        await requireCompanyAccess(auth, toInt(e.company_id));
        if (toFloat(e.paid_amount) > 0) {
          jsonExit({ ok: false, error: 'This charge already has a payment recorded. Remove the payment in the Ledger first, then void it.' }, 409);
        }
        await exec("UPDATE soa_tracker SET ledger_entry_id = NULL, status = 'UNUSED' WHERE ledger_entry_id = ?", [toInt(e.id)]);
        await exec('DELETE FROM ledger_entries WHERE id=?', [toInt(e.id)]);
      }
    }
    await exec(`UPDATE billing_transactions SET status='VOID', ledger_entry_id=NULL WHERE id=?`, [id]);
    return { ok: true, message: 'Transaction voided.' };
  },

  // ---------------------------------------------------------------- HMO PROVIDERS
  // One row per HMO account with what the clinic has charged through it.
  // "Billed to HMO" / "Billed to partners" come from posted Billing transactions;
  // "Account balance" is whatever sits on the HMO's own ledger.
  async get_hmos(input, auth) {
    const [bw, bp] = branchWhere(auth, 'h');
    const data = await all(
      `SELECT h.id, h.name, h.code, h.status, h.contact_person, h.contact_number, h.email_address, h.remarks, h.branch,
         COALESCE((SELECT SUM(l.balance) FROM ledger_entries l WHERE l.company_id = h.id), 0) AS account_balance,
         (SELECT COUNT(*) FROM hmo_partners p WHERE p.hmo_id = h.id) AS partner_count,
         COALESCE((SELECT SUM(t.amount) FROM billing_transactions t WHERE t.hmo_id = h.id AND t.status = 'OPEN'), 0) AS open_amount,
         (SELECT COUNT(*) FROM billing_transactions t WHERE t.hmo_id = h.id AND t.status = 'OPEN') AS open_count,
         COALESCE((SELECT SUM(t.amount) FROM billing_transactions t WHERE t.hmo_id = h.id AND t.status = 'POSTED' AND t.bill_to = 'HMO'), 0) AS billed_hmo,
         COALESCE((SELECT SUM(l.balance) FROM billing_transactions t JOIN ledger_entries l ON l.id = t.ledger_entry_id
                   WHERE t.hmo_id = h.id AND t.status = 'POSTED' AND t.bill_to = 'HMO'), 0) AS unpaid_hmo,
         COALESCE((SELECT SUM(t.amount) FROM billing_transactions t WHERE t.hmo_id = h.id AND t.status = 'POSTED' AND t.bill_to = 'COMPANY'), 0) AS billed_partners,
         COALESCE((SELECT SUM(l.balance) FROM billing_transactions t JOIN ledger_entries l ON l.id = t.ledger_entry_id
                   WHERE t.hmo_id = h.id AND t.status = 'POSTED' AND t.bill_to = 'COMPANY'), 0) AS unpaid_partners
       FROM companies h
       WHERE h.account_type = 'HMO' ${bw}
       ORDER BY UPPER(h.name) COLLATE "C" ASC, h.id ASC`, bp);
    return { ok: true, data };
  },

  async get_hmo(input, auth) {
    const id = toInt(input.id);
    await requireCompanyAccess(auth, id);
    const hmo = await one(`SELECT * FROM companies WHERE id = ? AND account_type = 'HMO'`, [id]);
    if (!hmo) jsonExit({ ok: false, error: 'HMO not found.' }, 404);

    // Partner companies: the ones set up explicitly, plus anyone the HMO has been billed with.
    const partners = await all(
      `SELECT c.id, c.name, c.status,
         EXISTS (SELECT 1 FROM hmo_partners p WHERE p.hmo_id = ? AND p.company_id = c.id) AS is_partner,
         (SELECT COUNT(*) FROM billing_transactions t WHERE t.hmo_id = ? AND t.company_id = c.id AND t.status <> 'VOID') AS txn_count,
         COALESCE((SELECT SUM(t.amount) FROM billing_transactions t WHERE t.hmo_id = ? AND t.company_id = c.id AND t.status = 'POSTED' AND t.bill_to = 'COMPANY'), 0) AS billed_to_company,
         COALESCE((SELECT SUM(l.balance) FROM billing_transactions t JOIN ledger_entries l ON l.id = t.ledger_entry_id
                   WHERE t.hmo_id = ? AND t.company_id = c.id AND t.status = 'POSTED' AND t.bill_to = 'COMPANY'), 0) AS unpaid
       FROM companies c
       WHERE c.account_type = 'COMPANY'
         AND (c.id IN (SELECT company_id FROM hmo_partners WHERE hmo_id = ?)
              OR c.id IN (SELECT company_id FROM billing_transactions WHERE hmo_id = ? AND company_id IS NOT NULL))
       ORDER BY UPPER(c.name) COLLATE "C" ASC`, [id, id, id, id, id, id]);

    const transactions = await all(
      `SELECT t.id, t.txn_date, t.patient_name, t.service, t.period_from, t.period_to, t.soa_number, t.amount, t.bill_to, t.status, t.ledger_entry_id, t.company_id,
              c.name AS company_name, l.balance AS ledger_balance, l.paid_amount AS ledger_paid
       FROM billing_transactions t
       LEFT JOIN companies c ON c.id = t.company_id
       LEFT JOIN ledger_entries l ON l.id = t.ledger_entry_id
       WHERE t.hmo_id = ?
       ORDER BY t.id DESC LIMIT 300`, [id]);

    return { ok: true, data: { hmo, partners, transactions } };
  },

  async get_hmo_partners(input, auth) {
    const data = await all('SELECT hmo_id, company_id FROM hmo_partners');
    return { ok: true, data };
  },

  async add_hmo_partner(input, auth) {
    const hmoId = toInt(input.hmo_id);
    const companyId = toInt(input.company_id);
    await requireCompanyAccess(auth, hmoId);
    await requireCompanyAccess(auth, companyId);
    const hmoType = await scalar('SELECT account_type FROM companies WHERE id=?', [hmoId]);
    const coType = await scalar('SELECT account_type FROM companies WHERE id=?', [companyId]);
    if (hmoType !== 'HMO') jsonExit({ ok: false, error: 'That account is not an HMO.' }, 400);
    if (coType !== 'COMPANY') jsonExit({ ok: false, error: 'Partners must be company accounts.' }, 400);
    await exec('INSERT INTO hmo_partners (hmo_id, company_id) VALUES (?, ?) ON CONFLICT DO NOTHING', [hmoId, companyId]);
    return { ok: true, message: 'Partner company added.' };
  },

  async remove_hmo_partner(input, auth) {
    const hmoId = toInt(input.hmo_id);
    const companyId = toInt(input.company_id);
    await requireCompanyAccess(auth, hmoId);
    await exec('DELETE FROM hmo_partners WHERE hmo_id = ? AND company_id = ?', [hmoId, companyId]);
    return { ok: true, message: 'Partner company removed.' };
  },

  // ---------------------------------------------------------------- BRANCH SITES
  // Other branches (for example Demic Jaro) run as their own separate copy of this app with their own
  // database. This list only holds their names and links so Admin / Executive can jump to them.
  async get_branch_sites(input, auth) {
    if (!auth.isAdmin() && !auth.isExecutive()) jsonExit({ ok: false, error: 'Only an admin or executive can see branches.' }, 403);
    let list = [];
    try { list = JSON.parse(await getSetting('branch_sites', '[]')) || []; } catch { list = []; }
    return { ok: true, data: Array.isArray(list) ? list : [] };
  },

  async save_branch_sites(input, auth) {
    if (!auth.isAdmin() && !auth.isExecutive()) jsonExit({ ok: false, error: 'Only an admin or executive can change branches.' }, 403);
    const raw = Array.isArray(input.sites) ? input.sites : [];
    if (raw.length > 30) jsonExit({ ok: false, error: 'Too many branches (limit 30).' }, 400);
    const sites = [];
    for (const s of raw) {
      const name = trim(s?.name ?? '').slice(0, 80);
      let url = trim(s?.url ?? '').slice(0, 300);
      const note = trim(s?.note ?? '').slice(0, 200);
      if (!name) jsonExit({ ok: false, error: 'Every branch needs a name.' }, 400);
      if (url && !/^https?:\/\//i.test(url)) url = 'https://' + url;
      if (url && !/^https?:\/\/[^\s/]+\.[^\s/]+/i.test(url)) jsonExit({ ok: false, error: `The link for "${name}" does not look right.` }, 400);
      sites.push({ name, url, note });
    }
    await setSetting('branch_sites', JSON.stringify(sites));
    return { ok: true, data: sites, message: 'Branches saved.' };
  },

  async get_settings() {
    return { ok: true, data: {
      aging_grace_enabled: await agingGraceEnabled(),
      aging_grace_days: await agingGraceSavedDays(),
      payment_terms_months: await paymentTermsMonths(),
      report_follow_billing_date: await reportFollowBillingDate(),
      report_line_level: await reportLineLevel(),
      tax_withheld_percent: await taxWithheldPercent(),
      auto_covered_period_enabled: await autoCoveredPeriodEnabled(),
      covered_period_rules: await coveredPeriodRules(),
      covered_period_default_rules: DEFAULT_COVERED_RULES,
    } };
  },

  async save_payment_terms(input, auth) {
    if (!auth.isAdmin()) jsonExit({ ok: false, error: 'Only an admin can change settings.' }, 403);
    const n = toInt(input.months);
    if (!(n >= 0 && n <= 12) || String(input.months).trim() === '') jsonExit({ ok: false, error: 'Payment terms must be a whole number of months from 0 to 12.' }, 400);
    await setSetting('payment_terms_months', String(n));
    return { ok: true, payment_terms_months: n, message: n === 0
      ? 'Payment terms: due in the billing month. Past due now follows this.'
      : `Payment terms: ${n} month${n === 1 ? '' : 's'} after the billing month. Past due now follows this.` };
  },

  async save_report_line_level(input, auth) {
    if (!auth.isAdmin()) jsonExit({ ok: false, error: 'Only an admin can change settings.' }, 403);
    const level = parseInt(input.report_line_level, 10);
    if (!(level >= 1 && level <= 5)) jsonExit({ ok: false, error: 'Line darkness must be 1 to 5.' }, 422);
    await setSetting('report_line_level', String(level));
    return { ok: true, message: 'Reports by Month line darkness saved.' };
  },

  async save_report_follow_billing_date(input, auth) {
    if (!auth.isAdmin()) jsonExit({ ok: false, error: 'Only an admin can change settings.' }, 403);
    const enabled = truthy(input.report_follow_billing_date);
    await setSetting('report_follow_billing_date', enabled ? '1' : '0');
    return {
      ok: true,
      message: enabled
        ? 'Reports by Month now follows the Billing Date: due in the billing month, past due once that month has passed.'
        : 'Reports by Month now uses the covered period + payment terms.',
    };
  },

  async save_aging_setting(input, auth) {
    if (!auth.isAdmin()) jsonExit({ ok: false, error: 'Only an admin can change settings.' }, 403);
    const enabled = truthy(input.aging_grace_enabled);
    const days = Math.max(0, toInt(input.aging_grace_days));
    if (enabled && days < 1) jsonExit({ ok: false, error: 'Enter at least 1 grace day, or switch the grace period off.' }, 400);
    await setSetting('aging_grace_enabled', enabled ? '1' : '0');
    await setSetting('aging_grace_days', String(days));
    return {
      ok: true,
      message: enabled
        ? `Grace period ON: aging starts ${days} day${days === 1 ? '' : 's'} after the billing date.`
        : 'Grace period OFF: aging counts from the billing date.',
    };
  },

  async save_covered_period_setting(input, auth) {
    if (!auth.isAdmin()) jsonExit({ ok: false, error: 'Only an admin can change settings.' }, 403);
    const enabled = truthy(input.auto_covered_period);
    await setSetting('auto_covered_period', enabled ? '1' : '0');
    return {
      ok: true,
      message: enabled
        ? 'Automatic covered period ON: it follows the billing date.'
        : 'Automatic covered period OFF: enter the covered period yourself.',
    };
  },

  async save_covered_period_rules(input, auth) {
    if (!auth.isAdmin()) jsonExit({ ok: false, error: 'Only an admin can change settings.' }, 403);
    let rules;
    try { rules = normalizeCoveredRules(input.rules); } catch (e) { jsonExit({ ok: false, error: e.message }, 400); }
    await setSetting('covered_period_rules', JSON.stringify(rules));
    return { ok: true, message: `Covered-period rules saved (${rules.length} rule${rules.length === 1 ? '' : 's'}).` };
  },

  async save_tax_setting(input, auth) {
    let percent = isSet(input.tax_withheld_percent) ? toFloat(input.tax_withheld_percent) : 2;
    percent = Math.max(0, Math.min(100, percent));
    await setSetting('tax_withheld_percent', String(percent));

    let recalcCount = 0;
    const cid = isSet(input.company_id) ? toInt(input.company_id) : null;
    if (truthy(input.recalc_existing) && cid && (await canAccessCompany(auth, cid))) {
      const recalcIsCharge = false; // Company Charges have Tax W/H like HMOs
      await ensureTaxOffColumn();
      const rows = await all('SELECT id, amount, surcharge, rebate, paid_amount, receivable_amount, tax_off, provider_excess, concern_amount, disc_amount, pe_on, ca_on, dc_on FROM ledger_entries WHERE company_id = ?', [cid]);
      for (const r of rows) {
        const amount = toFloat(r.amount);
        const tax = await entryTaxFor(r, recalcIsCharge, percent);
        const deduct = toFloat(r.provider_excess) + toFloat(r.concern_amount) + toFloat(r.disc_amount);
        const base = amount - tax - deduct + toFloat(r.surcharge) - toFloat(r.rebate);
        const paid = toFloat(r.paid_amount); // what was received stays as typed; the tax is re-derived from it
        const receivable = round(base, 2);
        const balance = Math.max(0, round(receivable - paid, 2));
        await exec(
          "UPDATE ledger_entries SET tax_withheld = ?, receivable_amount = ?, paid_amount = ?, balance = ?, updated_at = (now() AT TIME ZONE 'Asia/Manila') WHERE id = ?",
          [tax, receivable, paid, balance, r.id]
        );
        if (await paymentsEnabled()) await mirrorRowToPayments(r.id);
        recalcCount++;
      }
    }
    let msg = `Tax withheld auto-fill now set to ${percent}%.`;
    if (recalcCount > 0) msg += ` Recalculated ${recalcCount} existing entr${recalcCount === 1 ? 'y' : 'ies'} for this company.`;
    return { ok: true, message: msg };
  },

  // ---------------------------------------------------------------- AGING REPORT
  async get_aging(input, auth, query) {
    const [rangeFrom, rangeTo] = agingRangeFromRequest(query);
    const [bw, bp] = branchWhere(auth, 'c');
    const rows = await all(
      `SELECT l.*, c.name as company_name, c.status as company_status
       FROM ledger_entries l JOIN companies c ON c.id = l.company_id
       WHERE l.balance > 0.009 ${bw}
       ORDER BY UPPER(c.name) COLLATE "C" ASC, UPPER(l.billing_date) COLLATE "C" ASC NULLS FIRST, l.id ASC`, bp);
    const due = await makeImplicitDue();

    const labels = ['Not Yet Due', '0-30 days', '31-60 days', '61-90 days', 'Over 90 days', 'N/A'];
    const buckets = Object.fromEntries(labels.map((l) => [l, { count: 0, total: 0 }]));
    const byCompany = new Map();

    for (const r of rows) {
      const days = daysOverdue(dueOf(r, due));
      if (!agingInRange(days, rangeFrom, rangeTo)) continue;
      const bucket = agingBucket(days);
      const bal = toFloat(r.balance);
      buckets[bucket].count++;
      buckets[bucket].total += bal;
      if (!byCompany.has(r.company_name)) {
        byCompany.set(r.company_name, { ...Object.fromEntries(labels.map((l) => [l, 0])), total: 0 });
      }
      const c = byCompany.get(r.company_name);
      c[bucket] += bal;
      c.total += bal;
    }
    const byCompanyList = [...byCompany.entries()]
      .map(([company, b]) => ({ company, ...b }))
      .sort((a, b) => b.total - a.total);

    return { ok: true, data: {
      grace_days: await agingGraceDays(),
      payment_terms: await paymentTermsMonths(),
      range: { from: rangeFrom, to: rangeTo },
      buckets,
      by_company: byCompanyList,
    } };
  },

  // ---------------------------------------------------------------- PAST DUE
  // ---- HMO across both branches (read only): this system plus the other branch's database
  async get_combined_names(input, auth) {
    if (!combinedAllowed(auth)) jsonExit({ ok: false, error: 'Only Admin and Accounting can open this page.' }, 403);
    return { ok: true, data: await combinedNames(auth.isAdmin()) };
  },
  async save_combined_excluded(input, auth) {
    if (!auth.isAdmin()) jsonExit({ ok: false, error: 'Only an admin can change which HMOs show on this page.' }, 403);
    const scopes = await saveHmoScopes(input.scopes);
    const rows = Object.entries(scopes);
    return { ok: true, count: rows.length, hidden: rows.filter(([, m]) => m === 'none').map(([k]) => k), self_only: rows.filter(([, m]) => m === 'self').map(([k]) => k), peer_only: rows.filter(([, m]) => m === 'peer').map(([k]) => k) };
  },
  async get_combined_hmo(input, auth) {
    if (!combinedAllowed(auth)) jsonExit({ ok: false, error: 'Only Admin and Accounting can open this page.' }, 403);
    const name = trim(input.name ?? '');
    if (!name) jsonExit({ ok: false, error: 'Choose an HMO.' }, 400);
    if (await isExcludedHmo(name)) jsonExit({ ok: false, error: 'This HMO is hidden from this page.' }, 400);
    return { ok: true, data: await combinedReport(name, trim(input.from ?? ''), trim(input.to ?? '')) };
  },

  // Discounts: the Disc amounts of the ledger, per HMO / Company Charge and per day, month or year.
  // The date of a discount is the entry's payment date (its billing date while nothing is paid yet).
  async get_discounts(input, auth) {
    const [bw, bp] = branchWhere(auth, 'c');
    const rows = await all(
      `SELECT l.id, l.company_id, l.soa_number, l.disc_amount, l.payment_date, l.billing_date, c.name AS company_name, c.account_type
       FROM ledger_entries l JOIN companies c ON c.id = l.company_id
       WHERE l.disc_amount > 0.004 ${bw}`, bp);
    const iso = (v) => {
      const t = trim(v ?? '');
      if (/^\d{4}-\d{2}-\d{2}/.test(t)) return t.slice(0, 10);
      const d = t ? new Date(t) : null;
      return d && !Number.isNaN(d.getTime()) ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : '';
    };
    const from = iso(input.from), to = iso(input.to);
    const type = ['hmo', 'charge'].includes(input.type) ? input.type : 'all';
    const group = ['day', 'month', 'year'].includes(input.group) ? input.group : 'month';
    const companyId = toInt(input.company_id);
    const list = [];
    for (const r of rows) {
      const d = iso(r.payment_date) || iso(r.billing_date);
      if (from && (!d || d < from)) continue;
      if (to && (!d || d > to)) continue;
      const charge = r.account_type === 'CHARGE';
      if (type === 'hmo' && charge) continue;
      if (type === 'charge' && !charge) continue;
      if (companyId && toInt(r.company_id) !== companyId) continue;
      list.push({ id: toInt(r.id), company_id: toInt(r.company_id), company_name: r.company_name, charge, soa_number: r.soa_number, date: d, amount: toFloat(r.disc_amount) });
    }
    const byCompany = new Map();
    const bySeries = new Map();
    for (const r of list) {
      const k = String(r.company_id);
      const cur = byCompany.get(k) || { id: r.company_id, name: r.company_name, charge: r.charge, total: 0, entries: 0 };
      cur.total = round(cur.total + r.amount, 2); cur.entries += 1;
      byCompany.set(k, cur);
      const key = r.date ? (group === 'year' ? r.date.slice(0, 4) : group === 'month' ? r.date.slice(0, 7) : r.date) : 'No date';
      bySeries.set(key, round((bySeries.get(key) || 0) + r.amount, 2));
    }
    // every HMO / company charge is listed, the ones without a discount with 0 (so you can see who has none)
    const allCo = await all(`SELECT c.id, c.name, c.account_type FROM companies c WHERE 1=1 ${bw}`, bp);
    for (const co of allCo) {
      const k = String(co.id);
      if (byCompany.has(k)) continue;
      const charge = co.account_type === 'CHARGE';
      if ((type === 'hmo' && charge) || (type === 'charge' && !charge)) continue;
      if (companyId && toInt(co.id) !== companyId) continue;
      byCompany.set(k, { id: toInt(co.id), name: co.name, charge, total: 0, entries: 0 });
    }
    const cs = [...byCompany.values()].sort((a, b) => (b.total - a.total) || String(a.name).localeCompare(String(b.name)));
    const series = [...bySeries.entries()].map(([key, total]) => ({ key, total })).sort((a, b) => (a.key < b.key ? 1 : -1));
    return {
      ok: true,
      data: {
        total: round(list.reduce((t, r) => t + r.amount, 0), 2),
        count: list.length,
        hmo_total: round(cs.filter((x) => !x.charge).reduce((t, x) => t + x.total, 0), 2),
        charge_total: round(cs.filter((x) => x.charge).reduce((t, x) => t + x.total, 0), 2),
        hmos: cs.filter((x) => !x.charge),
        charges: cs.filter((x) => x.charge),
        series, group,
        entries: list.sort((a, b) => (a.date < b.date ? 1 : -1)),
      },
    };
  },

  // Deductions Report: Discount + Provider Excess + Concern Amount of the ledger, per HMO / Company Charge and per day, month or year.
  // Date basis: the entry's billing date (default, like Reports by Month) or its payment date (billing date while nothing is paid yet).
  async get_deductions(input, auth) {
    const [bw, bp] = branchWhere(auth, 'c');
    const rows = await all(
      `SELECT l.id, l.company_id, l.soa_number, l.disc_amount, l.provider_excess, l.concern_amount, l.tax_withheld, l.payment_date, l.billing_date, c.name AS company_name, c.account_type
       FROM ledger_entries l JOIN companies c ON c.id = l.company_id
       WHERE (l.disc_amount > 0.004 OR l.provider_excess > 0.004 OR l.concern_amount > 0.004 OR l.tax_withheld > 0.004) ${bw}`, bp);
    const iso = (v) => {
      const t = trim(v ?? '');
      if (/^\d{4}-\d{2}-\d{2}/.test(t)) return t.slice(0, 10);
      const d = t ? new Date(t) : null;
      return d && !Number.isNaN(d.getTime()) ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : '';
    };
    const from = iso(input.from), to = iso(input.to);
    const group = ['day', 'month', 'year'].includes(input.group) ? input.group : 'month';
    const basis = input.basis === 'payment' ? 'payment' : 'billing';
    const companyId = toInt(input.company_id);
    const zero = () => ({ disc: 0, excess: 0, concern: 0, tax: 0, total: 0 });
    const add = (t, r) => {
      t.disc = round(t.disc + r.disc, 2); t.excess = round(t.excess + r.excess, 2); t.concern = round(t.concern + r.concern, 2); t.tax = round(t.tax + r.tax, 2);
      t.total = round(t.disc + t.excess + t.concern + t.tax, 2);
    };
    const list = [];
    for (const r of rows) {
      const d = basis === 'payment' ? (iso(r.payment_date) || iso(r.billing_date)) : iso(r.billing_date);
      if (from && (!d || d < from)) continue;
      if (to && (!d || d > to)) continue;
      if (companyId && toInt(r.company_id) !== companyId) continue;
      list.push({ company_id: toInt(r.company_id), company_name: r.company_name, charge: r.account_type === 'CHARGE', date: d,
        disc: toFloat(r.disc_amount), excess: toFloat(r.provider_excess), concern: toFloat(r.concern_amount), tax: toFloat(r.tax_withheld) });
    }
    const byCompany = new Map();
    const bySeries = new Map();
    const grand = zero(); const hmoT = zero(); const chargeT = zero();
    for (const r of list) {
      const k = String(r.company_id);
      const cur = byCompany.get(k) || { id: r.company_id, name: r.company_name, charge: r.charge, entries: 0, ...zero() };
      add(cur, r); cur.entries += 1; byCompany.set(k, cur);
      const key = r.date ? (group === 'year' ? r.date.slice(0, 4) : group === 'month' ? r.date.slice(0, 7) : r.date) : 'No date';
      const ser = bySeries.get(key) || zero(); add(ser, r); bySeries.set(key, ser);
      add(grand, r); add(r.charge ? chargeT : hmoT, r);
    }
    // every HMO / company charge is listed, the ones without a deduction with 0
    const allCo = await all(`SELECT c.id, c.name, c.account_type FROM companies c WHERE 1=1 ${bw}`, bp);
    for (const co of allCo) {
      const k = String(co.id);
      if (byCompany.has(k)) continue;
      if (companyId && toInt(co.id) !== companyId) continue;
      byCompany.set(k, { id: toInt(co.id), name: co.name, charge: co.account_type === 'CHARGE', entries: 0, ...zero() });
    }
    const cs = [...byCompany.values()].sort((a, b) => (b.total - a.total) || String(a.name).localeCompare(String(b.name)));
    const series = [...bySeries.entries()].map(([key, t]) => ({ key, ...t })).sort((a, b) => (a.key < b.key ? 1 : -1));
    return { ok: true, data: { group, basis, count: list.length, total: grand, hmo_total: hmoT, charge_total: chargeT,
      hmos: cs.filter((x) => !x.charge), charges: cs.filter((x) => x.charge), series } };
  },

  async get_past_due(input, auth) {
    const [bw, bp] = branchWhere(auth, 'c');
    const rows = await all(
      `SELECT l.*, c.name as company_name, c.status as company_status
       FROM ledger_entries l JOIN companies c ON c.id = l.company_id
       WHERE l.balance > 0.009 ${bw}
       ORDER BY UPPER(l.billing_date) COLLATE "C" ASC NULLS FIRST, l.id ASC`, bp);
    const due = await makeImplicitDue();

    const pastDue = [];
    const byCompany = {};
    for (const r of rows) {
      const dueDate = dueOf(r, due);
      const d = daysOverdue(dueDate);
      if (d !== null && d > 0) {
        r.due = dueDate;
        r.days = d;
        pastDue.push(r);
        byCompany[r.company_name] = (byCompany[r.company_name] ?? 0) + toFloat(r.balance);
      }
    }
    pastDue.sort((a, b) => b.days - a.days);
    const sortedByCompany = Object.fromEntries(Object.entries(byCompany).sort((a, b) => b[1] - a[1]));

    return { ok: true, data: {
      entries: pastDue,
      total: sum(pastDue, 'balance'),
      by_company: Object.keys(sortedByCompany).length ? sortedByCompany : [],
    } };
  },

  // ---------------------------------------------------------------- REPORTS BY MONTH
  async get_monthly_report(input, auth) {
    return { ok: true, data: await buildMonthlyReport(auth, input) };
  },

  // ---------------------------------------------------------------- SOA TRACKER
  async get_soa_tracker(input, auth) {
    const prefix = elvis(trim(input.prefix ?? 'SN-C'), 'SN-C');
    const suggested = await nextSoaNumber(prefix);
    const [bw, bp] = branchWhere(auth, 'c');
    const entries = await all(
      `SELECT t.*, c.name as company_name,
         (SELECT COUNT(*) FROM ledger_entries l WHERE UPPER(l.soa_number) = UPPER(t.soa_number)) AS share_count
       FROM soa_tracker t LEFT JOIN companies c ON c.id = t.company_id
       WHERE 1=1 ${bw}
       ORDER BY t.issued_date DESC NULLS LAST, t.id DESC`, bp);
    return { ok: true, data: { entries, suggested, prefix } };
  },

  async soa_generate(input, auth) {
    const companyId = elvis(toInt(input.company_id), null);
    if (companyId) await requireCompanyAccess(auth, companyId);
    const soa = trim(input.soa_number ?? '').toUpperCase();
    if (soa === '') jsonExit({ ok: false, error: 'SOA number is required.' }, 400);
    if (await soaNumberConflicts(soa)) jsonExit({ ok: false, error: `SOA number "${soa}" is already in use.` }, 409);
    const status = (input.status ?? 'UNUSED') === 'USED' ? 'USED' : 'UNUSED';

    const existingId = await scalar("SELECT id FROM soa_tracker WHERE UPPER(soa_number) = ? AND status <> 'USED' ORDER BY id LIMIT 1", [soa]);
    if (existingId) {
      await exec('UPDATE soa_tracker SET company_id = ?, status = ? WHERE id = ?', [companyId, status, existingId]);
    } else {
      await exec('INSERT INTO soa_tracker (soa_number, company_id, status) VALUES (?, ?, ?)', [soa, companyId, status]);
    }
    return { ok: true, message: `Saved SOA number: ${soa}` };
  },

  async soa_update_entry(input, auth) {
    const entryId = toInt(input.id);
    const companyId = elvis(toInt(input.company_id), null);
    if (companyId) await requireCompanyAccess(auth, companyId);
    const soa = trim(input.soa_number ?? '').toUpperCase();
    if (soa === '') jsonExit({ ok: false, error: 'SOA number is required.' }, 400);
    if (await soaNumberConflicts(soa, null, entryId)) jsonExit({ ok: false, error: `SOA number "${soa}" is already in use.` }, 409);
    const status = (input.status ?? 'UNUSED') === 'USED' ? 'USED' : 'UNUSED';
    let issued = trim(input.issued_date ?? '');
    issued = issued !== '' ? issued.replace(/T/g, ' ') + ':00' : null;

    if (issued) {
      await exec('UPDATE soa_tracker SET soa_number = ?, company_id = ?, status = ?, issued_date = ? WHERE id = ?', [soa, companyId, status, issued, entryId]);
    } else {
      await exec('UPDATE soa_tracker SET soa_number = ?, company_id = ?, status = ? WHERE id = ?', [soa, companyId, status, entryId]);
    }
    return { ok: true, message: 'SOA entry updated.' };
  },

  // Delete an SOA number from the tracker (even one marked USED), so it can be issued again.
  // If it is attached to a ledger entry and clear_ledger is set, that entry's SOA # is cleared too
  // (the entry and its amounts stay) -- otherwise the ledger entry would keep holding the number.
  async soa_delete(input, auth) {
    const id = toInt(input.id);
    const row = await one('SELECT id, soa_number, company_id, ledger_entry_id FROM soa_tracker WHERE id = ?', [id]);
    if (!row) jsonExit({ ok: false, error: 'SOA entry not found.' }, 404);
    if (row.company_id) await requireCompanyAccess(auth, toInt(row.company_id));
    let cleared = false;
    if (truthy(input.clear_ledger)) {
      // every ledger entry using this number (more than one when two payments share it)
      const users = await all('SELECT id, company_id FROM ledger_entries WHERE UPPER(soa_number) = UPPER(?)', [row.soa_number]);
      for (const e of users) {
        await requireCompanyAccess(auth, toInt(e.company_id));
        await exec(`UPDATE ledger_entries SET soa_number = NULL, updated_at=(now() AT TIME ZONE 'Asia/Manila') WHERE id = ?`, [toInt(e.id)]);
        cleared = true;
      }
    }
    await exec('DELETE FROM soa_tracker WHERE id = ?', [id]);
    return { ok: true, message: `SOA number ${row.soa_number} deleted${cleared ? ' and removed from its ledger entry' : ''}.` };
  },

  async soa_check(input) {
    const number = trim(input.number ?? '').toUpperCase();
    if (number === '') return { ok: true, data: { tracker: [], ledger: [] } };
    const tracker = await all('SELECT t.*, c.name as company_name FROM soa_tracker t LEFT JOIN companies c ON c.id = t.company_id WHERE UPPER(t.soa_number) = ?', [number]);
    const ledger = await all('SELECT l.*, c.name as company_name FROM ledger_entries l JOIN companies c ON c.id = l.company_id WHERE UPPER(l.soa_number) = ?', [number]);
    return { ok: true, data: { tracker, ledger } };
  },

  // ---------------------------------------------------------------- USERS (admin only)
  // Admins create and manage Staff accounts. Admin / branch / executive accounts
  // are listed for reference but can't be edited or deleted from here.
  async get_users(input, auth) {
    if (!auth.isAdmin() && !auth.isExecutive()) jsonExit({ ok: false, error: 'Only an admin or executive can manage users.' }, 403);
    const data = await all('SELECT id, username, full_name, role, created_at FROM users ORDER BY (role = \'staff\') DESC, UPPER(username) COLLATE "C" ASC');
    for (const u of data) if (u.role === 'accounting') u.modules = modulesOf(await navPagesFor(u));
    return { ok: true, data };
  },

  async create_user(input, auth) {
    if (!auth.isAdmin() && !auth.isExecutive()) jsonExit({ ok: false, error: 'Only an admin or executive can manage users.' }, 403);
    const username = trim(input.username ?? '');
    const password = String(input.password ?? '');
    const fullName = elvis(trim(input.full_name ?? ''), username);
    const role = ['admin', 'accounting'].includes(input.role) ? input.role : 'staff'; // admins and executives may add Admin, Accounting or Staff accounts
    if (!/^[A-Za-z0-9._-]{3,50}$/.test(username)) {
      jsonExit({ ok: false, error: 'Username must be 3-50 characters: letters, numbers, dot, dash or underscore.' }, 400);
    }
    if (password.length < 6) jsonExit({ ok: false, error: 'Password must be at least 6 characters.' }, 400);
    if (await scalar('SELECT id FROM users WHERE LOWER(username) = LOWER(?)', [username])) {
      jsonExit({ ok: false, error: `The username "${username}" is already taken.` }, 409);
    }
    const hash = await bcrypt.hash(password, 10);
    const id = await insertId('INSERT INTO users (username, password_hash, full_name, role) VALUES (?, ?, ?, ?)', [username, hash, fullName, role]);
    return { ok: true, id, message: `${role === 'admin' ? 'Admin' : role === 'accounting' ? 'Accounting' : 'Staff'} account "${username}" created.` };
  },

  async update_user(input, auth) {
    if (!auth.isAdmin() && !auth.isExecutive()) jsonExit({ ok: false, error: 'Only an admin or executive can manage users.' }, 403);
    const id = toInt(input.id);
    const row = await one('SELECT id, username, role FROM users WHERE id = ?', [id]);
    if (!row) jsonExit({ ok: false, error: 'User not found.' }, 404);
    if (!['staff', 'accounting'].includes(row.role)) jsonExit({ ok: false, error: 'Only Staff and Accounting accounts can be edited here.' }, 403);
    const fullName = elvis(trim(input.full_name ?? ''), row.username);
    const password = String(input.password ?? '');
    if (password !== '') {
      if (password.length < 6) jsonExit({ ok: false, error: 'Password must be at least 6 characters.' }, 400);
      await exec('UPDATE users SET full_name = ?, password_hash = ? WHERE id = ?', [fullName, await bcrypt.hash(password, 10), id]);
    } else {
      await exec('UPDATE users SET full_name = ? WHERE id = ?', [fullName, id]);
    }
    return { ok: true, message: `Account "${row.username}" updated.` };
  },

  async delete_user(input, auth) {
    if (!auth.isAdmin() && !auth.isExecutive()) jsonExit({ ok: false, error: 'Only an admin or executive can manage users.' }, 403);
    const id = toInt(input.id);
    const row = await one('SELECT id, username, role FROM users WHERE id = ?', [id]);
    if (!row) jsonExit({ ok: false, error: 'User not found.' }, 404);
    if (!['staff', 'accounting'].includes(row.role)) jsonExit({ ok: false, error: 'Only Staff and Accounting accounts can be deleted here.' }, 403);
    await exec('DELETE FROM users WHERE id = ?', [id]);
    return { ok: true, message: `Account "${row.username}" deleted.` };
  },

  // Change an account's role: Staff / Accounting / Admin. Executive and Branch accounts are never changed here,
  // nobody changes their own role, and only an Admin may touch an Admin account.
  async change_user_role(input, auth) {
    if (!auth.isAdmin() && !auth.isExecutive()) jsonExit({ ok: false, error: 'Only an admin or executive can change roles.' }, 403);
    const id = toInt(input.id);
    const role = String(input.role ?? '');
    if (!['staff', 'accounting', 'admin'].includes(role)) jsonExit({ ok: false, error: 'Choose Staff, Accounting or Admin.' }, 400);
    const row = await one('SELECT id, username, role FROM users WHERE id = ?', [id]);
    if (!row) jsonExit({ ok: false, error: 'User not found.' }, 404);
    if (String(row.id) === String(auth.user?.id)) jsonExit({ ok: false, error: 'You cannot change your own role.' }, 403);
    if (!['staff', 'accounting', 'admin'].includes(row.role)) jsonExit({ ok: false, error: 'The role of Executive and Branch accounts cannot be changed here.' }, 403);
    if (row.role === 'admin' && !auth.isAdmin()) jsonExit({ ok: false, error: 'Only an admin can change an Admin account.' }, 403);
    if (row.role === role) return { ok: true, message: 'No change.' };
    await exec('UPDATE users SET role = ? WHERE id = ?', [role, id]);
    const label = { staff: 'Staff', accounting: 'Accounting', admin: 'Admin' }[role];
    return { ok: true, message: `"${row.username}" is now ${label}. They are signed out and use the new role the next time they log in.` };
  },

  // One Accounting person: may they open Receivables and / or Payables? Only Admin and Executive can change it.
  async save_user_modules(input, auth) {
    if (!auth.isAdmin() && !auth.isExecutive()) jsonExit({ ok: false, error: 'Only an admin or executive can change this.' }, 403);
    const id = toInt(input.id);
    const row = await one('SELECT id, username, role FROM users WHERE id = ?', [id]);
    if (!row) jsonExit({ ok: false, error: 'User not found.' }, 404);
    if (row.role !== 'accounting') jsonExit({ ok: false, error: 'This setting is for Accounting users.' }, 400);
    const receivables = input.receivables === true || input.receivables === 'true';
    const payables = input.payables === true || input.payables === 'true';
    const mods = await getUserModules();
    mods[String(id)] = { receivables, payables };
    await setSetting('user_modules', JSON.stringify(mods));
    return { ok: true, username: row.username, receivables, payables, message: `${row.username}: Receivables ${receivables ? 'on' : 'off'}, Payables ${payables ? 'on' : 'off'}. It applies the next time they open or refresh the page.` };
  },

  // Which sidebar pages each role may open. Only Admin and Executive can read / change it.
  // Settings -> Backup: when the last backup was taken, who took it, and what is in the database.
  // Audit log: only Admin and Executive accounts (not Accounting, Staff or Branch).
  async get_audit(input, auth) {
    if (!auth.isAdmin() && !auth.isExecutive()) jsonExit({ ok: false, error: 'Only an admin or executive can see the audit log.' }, 403);
    return { ok: true, ...(await readAudit({
      user: trim(input.user ?? ''), area: trim(input.area ?? ''), kind: trim(input.kind ?? ''), from: trim(input.from ?? ''), to: trim(input.to ?? ''),
      search: trim(input.search ?? ''), before: toInt(input.before), limit: toInt(input.limit) || 100,
    })) };
  },

  // Recently deleted (undo): Admin and Executive see everything, an Accounting user sees what they deleted themselves.
  async get_deleted(input, auth) {
    if (!auth.isAdmin() && !auth.isExecutive() && !auth.isAccounting()) jsonExit({ ok: false, error: 'You do not have access to Recently deleted.' }, 403);
    return { ok: true, rows: await listDeleted({ id: auth.user?.id, role: auth.user?.role }), keep_days: 30 };
  },

  async restore_deleted(input, auth) {
    if (!auth.isAdmin() && !auth.isExecutive() && !auth.isAccounting()) jsonExit({ ok: false, error: 'You do not have access to Recently deleted.' }, 403);
    const item = await loadItem(toInt(input.id));
    if (!item) jsonExit({ ok: false, error: 'That item is no longer in Recently deleted (already restored or older than 30 days).' }, 404);
    if (!auth.isAdmin() && !auth.isExecutive() && String(item.by_id) !== String(auth.user?.id)) jsonExit({ ok: false, error: 'You can only restore what you deleted yourself.' }, 403);
    if (item.area === 'Payables') await requirePayablesAdmin(auth, '/payables/running');
    else if (item.company_id && item.kind !== 'company') await requireCompanyAccess(auth, toInt(item.company_id));
    let hook;
    try { hook = await restoreItem(item, auth.user?.username || ''); } catch (e) { jsonExit({ ok: false, error: `Could not restore: ${e.message}` }, 409); }
    if (hook?.sync_entry) { try { await syncRowFromPayments(toInt(hook.sync_entry)); } catch (e) { console.error('sync after restore failed:', e?.message); } }
    return { ok: true, message: `Restored: ${item.label}` };
  },

  async get_backup_info(input, auth) {
    if (!auth.isAdmin()) jsonExit({ ok: false, error: 'Only an admin can see backups.' }, 403);
    return { ok: true, data: await backupInfo({ tables: String(input.tables ?? '') === '1' }) };
  },

  // Settings -> Name: what the top of the sidebar and the browser tab say. Admin only.
  async save_brand(input, auth) {
    if (!auth.isAdmin()) jsonExit({ ok: false, error: 'Only an admin can change the name.' }, 403);
    const name = trim(input.name ?? '').slice(0, 30);
    const mark = trim(input.mark ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
    await setSetting('brand', JSON.stringify(name ? { name, mark } : null));
    return { ok: true, brand: await getBrand(), message: name ? `Name changed to "${name}".` : 'Name reset to the default.' };
  },

  // Settings -> Theme: the sidebar colours everyone sees. Admin only.
  async save_theme(input, auth) {
    if (!auth.isAdmin()) jsonExit({ ok: false, error: 'Only an admin can change the theme.' }, 403);
    const pick = (v) => { const s = trim(v ?? '').toLowerCase(); return /^#[0-9a-f]{6}$/.test(s) ? s : ''; };
    const sidebar = pick(input.sidebar), accent = pick(input.accent);
    await setSetting('theme', JSON.stringify(sidebar || accent ? { sidebar, accent } : null));
    return { ok: true, theme: await getTheme(), message: sidebar || accent ? 'Theme saved. Everyone sees the new colours the next time they open or refresh the page.' : 'Theme reset to the default colours.' };
  },

  async save_maintenance(input, auth) {
    if (!auth.isAdmin()) jsonExit({ ok: false, error: 'Only an admin can change maintenance mode.' }, 403);
    const on = truthy(input.on);
    const title = trim(input.title ?? '').slice(0, 80);
    const message = trim(input.message ?? '').slice(0, 600);
    const back = trim(input.back ?? '').slice(0, 80);
    await setSetting('maintenance', JSON.stringify({ on, title, message, back }));
    maintCache = { at: 0, v: null };
    return { ok: true, maintenance: await getMaintenance(), message: on ? 'Maintenance mode is ON. Everyone except admins now sees the notice.' : 'Maintenance mode is OFF. The system is open again.' };
  },

  async save_bank_name(input, auth) {
    if (!auth.isAdmin()) jsonExit({ ok: false, error: 'Only an admin can change the bank name.' }, 403);
    const name = trim(input.name ?? '').slice(0, 30);
    await setSetting('bank_name', name);
    return { ok: true, bank_name: name || null, message: name ? `Bank name changed to "${name}".` : 'Bank name reset to Security Bank.' };
  },

  async get_nav_access(input, auth) {
    if (!auth.isAdmin() && !auth.isExecutive()) jsonExit({ ok: false, error: 'Only an admin or executive can change sidebar access.' }, 403);
    return { ok: true, data: { access: await getNavAccess(), base: NAV_BASE, defaults: NAV_DEFAULT, pages: NAV_PAGES } };
  },

  async save_nav_access(input, auth) {
    if (!auth.isAdmin() && !auth.isExecutive()) jsonExit({ ok: false, error: 'Only an admin or executive can change sidebar access.' }, 403);
    const raw = input.access && typeof input.access === 'object' ? input.access : {};
    const clean = {};
    for (const role of Object.keys(NAV_BASE)) {
      const want = Array.isArray(raw[role]) ? raw[role] : NAV_DEFAULT[role];
      clean[role] = NAV_BASE[role].filter((p) => p === '/' || want.includes(p));
    }
    await setSetting('nav_access', JSON.stringify(clean));
    return { ok: true, data: { access: await getNavAccess() }, message: 'Sidebar access saved.' };
  },

  // ---------------------------------------------------------------- MONITORING
  async get_monitoring(input, auth) {
    const [bw, bp] = branchWhere(auth, 'c');
    const data = await all(
      `SELECT m.*, c.name as company_name FROM monitoring_entries m
       JOIN companies c ON c.id = m.company_id
       WHERE 1=1 ${bw}
       ORDER BY UPPER(m.due_date) COLLATE "C" ASC NULLS FIRST, m.id DESC`, bp);
    return { ok: true, data };
  },

  async create_monitoring(input, auth) { return saveMonitoring(input, auth, 'create_monitoring'); },
  async update_monitoring(input, auth) { return saveMonitoring(input, auth, 'update_monitoring'); },

  async delete_monitoring(input, auth) {
    const id = toInt(input.id);
    const cid = await scalar('SELECT company_id FROM monitoring_entries WHERE id=?', [id]);
    if (!cid) jsonExit({ ok: false, error: 'Not found.' }, 404);
    await requireCompanyAccess(auth, toInt(cid));
    await exec('DELETE FROM monitoring_entries WHERE id=?', [id]);
    return { ok: true, message: 'Monitoring entry deleted.' };
  },

  // ---------------------------------------------------------------- RUNNING PAYABLES
  async get_payables(input, auth) {
    await requirePayablesAdmin(auth, '/payables/running', '/payables/record', '/payables/titles');
    await ensurePayablesTable();
    await syncPdcToRunning(false);
    const data = await all(
      `SELECT id, check_date::text AS check_date, payee, category, title_name, amount, status, release_status, cleared_at::text AS cleared_at, note,
              (pdc_item_id IS NOT NULL) AS from_pdc
       FROM running_payables
       ORDER BY (status = 'Unpaid') DESC, check_date DESC NULLS LAST, id DESC`);
    return { ok: true, data, categories: await getAccountTitles(), title_names: await getTitleNames() };
  },

  // ---- PDC Tracker: typed monthly amounts + the unpaid running payables to compare them with
  async get_pdc_tracker(input, auth) {
    await requirePayablesAdmin(auth, '/payables/pdc');
    await ensurePdcTable();
    await ensurePayablesTable();
    const nowYear = toInt(todayYmd().slice(0, 4));
    const year = toInt(input.year) >= 2000 && toInt(input.year) <= 2100 ? toInt(input.year) : nowYear;
    const rows = await all('SELECT month, amount FROM pdc_months WHERE year = ?', [year]);
    const months = Array.from({ length: 12 }, () => 0);
    for (const r of rows) { const m = toInt(r.month); if (m >= 1 && m <= 12) months[m - 1] = toFloat(r.amount); }
    // one tracker per Future payable: beginning balance = the item's amount, less what was paid in earlier years
    const future = (await getCashPositionSettings()).future;
    const itemRows = await all('SELECT item_id, year, month, amount, pay_date::text AS pay_date, paid FROM pdc_item_months');
    const setups = await all('SELECT item_id, start_amount, start_date::text AS start_date, monthly, pay_day FROM pdc_items');
    // first and last row of each item (a row = a date or an amount), so "Add row" can continue from the last one, also into the next year
    const spans = await all(
      `SELECT item_id, MIN(COALESCE(pay_date, make_date(year, month, 1)))::text AS first_date, MAX(COALESCE(pay_date, make_date(year, month, 1)))::text AS last_date
       FROM pdc_item_months WHERE pay_date IS NOT NULL OR amount > 0 GROUP BY item_id`);
    const items = future.map((f) => {
      const su = setups.find((x) => x.item_id === f.id);
      const startAmount = su && su.start_amount !== null && su.start_amount !== undefined ? toFloat(su.start_amount) : null;
      const startDate = su?.start_date || '';
      const sk = startDate ? toInt(startDate.slice(0, 4)) * 12 + toInt(startDate.slice(5, 7)) : 0;
      // a payment counts when it is after the "as of" date of the typed balance
      const counted = (y, m, pd) => !startDate || y * 12 + m > sk || (y * 12 + m === sk && !!pd && pd > startDate);
      const m12 = Array.from({ length: 12 }, () => 0);
      const d12 = Array.from({ length: 12 }, () => '');
      let before = 0;
      for (const r of itemRows) {
        if (r.item_id !== f.id) continue;
        const ry = toInt(r.year); const rm = toInt(r.month);
        if (ry === year) { if (rm >= 1 && rm <= 12) { m12[rm - 1] = toFloat(r.amount); d12[rm - 1] = r.pay_date || ''; } }
        else if (ry < year && counted(ry, rm, r.pay_date)) before += toFloat(r.amount);
      }
      const span = spans.find((x) => x.item_id === f.id);
      // every row of this item, from every year (a row = a date or an amount), oldest first
      const allRows = itemRows.filter((r) => r.item_id === f.id && (r.pay_date || toFloat(r.amount) > 0))
        .map((r) => ({ year: toInt(r.year), month: toInt(r.month), amount: toFloat(r.amount), date: r.pay_date || '', paid: r.paid === true }))
        .sort((a, b) => a.year - b.year || a.month - b.month);
      return { id: f.id, label: f.label || '(no name)', amount: f.amount, first_date: span?.first_date || '', last_date: span?.last_date || '', rows: allRows, start_amount: startAmount, start_date: startDate,
        monthly: su ? toFloat(su.monthly) : 0, pay_day: su ? toInt(su.pay_day) : 0, months: m12, dates: d12, paid_before: Math.round(before * 100) / 100 };
    });
    const payables = await all(
      `SELECT id, check_date::text AS check_date, payee, category, title_name, amount, release_status
       FROM running_payables
       WHERE status = 'Unpaid' AND pdc_item_id IS NULL AND (check_date IS NULL OR EXTRACT(YEAR FROM check_date) = ?)
       ORDER BY check_date NULLS LAST, id`, [year]);
    const [other] = await all(
      `SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS total FROM running_payables
       WHERE status = 'Unpaid' AND pdc_item_id IS NULL AND check_date IS NOT NULL AND EXTRACT(YEAR FROM check_date) <> ?`, [year]);
    return { ok: true, data: { year, this_year: nowYear, months, items, payables: payables.map((p) => ({ ...p, amount: toFloat(p.amount) })),
      other_years: { count: toInt(other?.n), total: toFloat(other?.total) } } };
  },

  async save_pdc_amount(input, auth) {
    await requirePayablesAdmin(auth, '/payables/pdc');
    await ensurePdcTable();
    const year = toInt(input.year);
    const month = toInt(input.month);
    if (year < 2000 || year > 2100 || month < 1 || month > 12) jsonExit({ ok: false, error: 'Choose a valid month.' }, 400);
    const amount = Math.round(toFloat(input.amount) * 100) / 100;
    if (!(amount >= 0) || amount > 99999999999) jsonExit({ ok: false, error: 'Enter an amount of 0 or more.' }, 400);
    const itemId = trim(input.item_id ?? '').slice(0, 40);
    if (itemId) { // the PDC of one Future payable
      const item = (await getCashPositionSettings()).future.find((f) => f.id === itemId);
      if (!item) jsonExit({ ok: false, error: 'This future payable is not in Cash Position any more.' }, 400);
      const payDate = cleanYmd(input.pay_date);
      await exec(
        `INSERT INTO pdc_item_months (item_id, year, month, amount, pay_date, updated_at) VALUES (?, ?, ?, ?, ?::date, NOW())
         ON CONFLICT (item_id, year, month) DO UPDATE SET amount = EXCLUDED.amount, pay_date = EXCLUDED.pay_date,
           paid = CASE WHEN EXCLUDED.amount = 0 AND EXCLUDED.pay_date IS NULL THEN FALSE ELSE pdc_item_months.paid END, updated_at = NOW()`, [itemId, year, month, amount, payDate]);
      await syncPdcToRunning();
      return { ok: true, year, month, amount, item_id: itemId, label: item.label || '(no name)' };
    }
    await exec(
      `INSERT INTO pdc_months (year, month, amount, updated_at) VALUES (?, ?, ?, NOW())
       ON CONFLICT (year, month) DO UPDATE SET amount = EXCLUDED.amount, updated_at = NOW()`, [year, month, amount]);
    return { ok: true, year, month, amount };
  },

  // The typed balance of one future payable (amount + "as of" date), plus the monthly PDC and the day of the month for its rows
  async save_pdc_item(input, auth) {
    await requirePayablesAdmin(auth, '/payables/pdc');
    await ensurePdcTable();
    const itemId = trim(input.item_id ?? '').slice(0, 40);
    const item = (await getCashPositionSettings()).future.find((f) => f.id === itemId);
    if (!item) jsonExit({ ok: false, error: 'This future payable is not in Cash Position any more.' }, 400);
    const hasStart = input.start_amount !== null && input.start_amount !== undefined && String(input.start_amount).trim() !== '';
    const startAmount = hasStart ? Math.round(toFloat(input.start_amount) * 100) / 100 : null;
    const monthly = Math.round(Math.max(0, toFloat(input.monthly)) * 100) / 100;
    const payDay = toInt(input.pay_day);
    if (Math.abs(startAmount ?? 0) > 99999999999 || monthly > 99999999999) jsonExit({ ok: false, error: 'That amount is too large.' }, 400);
    await exec(
      `INSERT INTO pdc_items (item_id, start_amount, start_date, monthly, pay_day, updated_at) VALUES (?, ?, ?::date, ?, ?, NOW())
       ON CONFLICT (item_id) DO UPDATE SET start_amount = EXCLUDED.start_amount, start_date = EXCLUDED.start_date, monthly = EXCLUDED.monthly, pay_day = EXCLUDED.pay_day, updated_at = NOW()`,
      [itemId, startAmount, cleanYmd(input.start_date), monthly, payDay >= 1 && payDay <= 31 ? payDay : null]);
    await syncPdcToRunning();
    return { ok: true, item_id: itemId, label: item.label || '(no name)', start_amount: startAmount, start_date: cleanYmd(input.start_date) };
  },

  // The check mark of one row: it is already paid
  async set_pdc_paid(input, auth) {
    await requirePayablesAdmin(auth, '/payables/pdc');
    await ensurePdcTable();
    const itemId = trim(input.item_id ?? '').slice(0, 40);
    const item = (await getCashPositionSettings()).future.find((f) => f.id === itemId);
    if (!item) jsonExit({ ok: false, error: 'This future payable is not in Cash Position any more.' }, 400);
    const year = toInt(input.year); const month = toInt(input.month);
    if (year < 2000 || year > 2100 || month < 1 || month > 12) jsonExit({ ok: false, error: 'Choose a valid row.' }, 400);
    const paid = input.paid === true || input.paid === 'true' || input.paid === 1 || input.paid === '1';
    const [row] = await all('SELECT pay_date::text AS pay_date FROM pdc_item_months WHERE item_id = ? AND year = ? AND month = ?', [itemId, year, month]);
    if (!row) jsonExit({ ok: false, error: 'This row is not saved yet.' }, 400);
    await exec('UPDATE pdc_item_months SET paid = ?, updated_at = NOW() WHERE item_id = ? AND year = ? AND month = ?', [paid, itemId, year, month]);
    await syncPdcToRunning();
    return { ok: true, item_id: itemId, label: item.label || '(no name)', year, month, date: row.pay_date || '', paid };
  },

  // Many months of one future payable at once (generated rows, or rows pasted from Excel)
  async save_pdc_bulk(input, auth) {
    await requirePayablesAdmin(auth, '/payables/pdc');
    await ensurePdcTable();
    const itemId = trim(input.item_id ?? '').slice(0, 40);
    const item = (await getCashPositionSettings()).future.find((f) => f.id === itemId);
    if (!item) jsonExit({ ok: false, error: 'This future payable is not in Cash Position any more.' }, 400);
    const list = Array.isArray(input.entries) ? input.entries.slice(0, 600) : [];
    const byKey = new Map();
    for (const e of list) {
      const y = toInt(e?.year); const m = toInt(e?.month);
      const a = Math.round(toFloat(e?.amount) * 100) / 100;
      if (y < 2000 || y > 2100 || m < 1 || m > 12 || !(a >= 0) || a > 99999999999) continue;
      byKey.set(`${y}-${m}`, { y, m, a, d: cleanYmd(e?.pay_date) });
    }
    const rows = [...byKey.values()];
    if (!rows.length) jsonExit({ ok: false, error: 'There is nothing to save.' }, 400);
    await exec(
      `INSERT INTO pdc_item_months (item_id, year, month, amount, pay_date, updated_at) VALUES ${rows.map(() => '(?, ?, ?, ?, ?::date, NOW())').join(', ')}
       ON CONFLICT (item_id, year, month) DO UPDATE SET amount = EXCLUDED.amount, pay_date = EXCLUDED.pay_date, updated_at = NOW()`,
      rows.flatMap((r) => [itemId, r.y, r.m, r.a, r.d]));
    await syncPdcToRunning();
    return { ok: true, item_id: itemId, label: item.label || '(no name)', count: rows.length };
  },

  async save_payable(input, auth) {
    await requirePayablesAdmin(auth, '/payables/running');
    await ensurePayablesTable();
    const payee = trim(input.payee ?? '').slice(0, 200);
    if (!payee) jsonExit({ ok: false, error: 'Enter the payee name.' }, 400);
    const amount = toFloat(input.amount);
    if (!(amount > 0)) jsonExit({ ok: false, error: 'Enter an amount greater than zero.' }, 400);
    const category = cleanTitle(input.category) || 'Other';
    const titleName = elvis(trim(input.title_name ?? '').replace(/\s+/g, ' ').slice(0, 120), null);
    const status = input.status === 'Paid' ? 'Paid' : 'Unpaid';
    // only a Paid item can be Released
    const release = status === 'Paid' && input.release_status === 'Released' ? 'Released' : 'Pending Release';
    const checkDate = /^\d{4}-\d{2}-\d{2}$/.test(String(input.check_date ?? '')) ? input.check_date : null;
    const note = elvis(trim(input.note ?? '').slice(0, 300), null);
    const id = toInt(input.id);
    if (id && await payableFromPdc(id)) jsonExit({ ok: false, error: PDC_LOCK }, 400);
    if (id) {
      const n = await exec(
        `UPDATE running_payables SET check_date=?, payee=?, category=?, title_name=?, amount=?, status=?,
           cleared_at = CASE WHEN release_status = '${release}' AND '${release}' = 'Released' THEN cleared_at ELSE NULL END,
           release_status=?, note=?, updated_at=NOW() WHERE id=?`,
        [checkDate, payee, category, titleName, amount, status, release, note, id]);
      if (!n) jsonExit({ ok: false, error: 'Not found.' }, 404);
      return { ok: true, id, message: 'Payable updated.' };
    }
    const newId = await insertId(
      'INSERT INTO running_payables (check_date, payee, category, title_name, amount, status, release_status, note) VALUES (?,?,?,?,?,?,?,?)',
      [checkDate, payee, category, titleName, amount, status, release, note]);
    return { ok: true, id: newId, message: 'Payable added.' };
  },

  // ---------------------------------------------------------------- MAIN (cash fund)
  async get_main_fund(input, auth) {
    await requirePayablesAdmin(auth, '/payables/main');
    await ensurePayablesTable();
    const data = await getMainFund();
    const live = await mainLive();
    live.dueFig = await mainDueFigures(auth);
    let history = [];
    try { history = await recordMainSnapshot(data, live); } catch (e) { console.error('main history', e); } // never blocks Main
    return { ok: true, data, running_payables: live.running, running_count: live.runningN, released_payables: live.linked, receivable_due: live.dueFig, history: history.slice(-120) };
  },

  // One saved day: its figures plus what was inside them (running payables / released checks that day).
  async get_main_day(input, auth) {
    await requirePayablesAdmin(auth, '/payables/main');
    const day = String(input.date ?? '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) jsonExit({ ok: false, error: 'Pick a date.' }, 400);
    let det = {};
    try { det = JSON.parse(await getSetting('main_history_detail', '{}')) || {}; } catch { det = {}; }
    return { ok: true, date: day, detail: det[day] || null };
  },

  async save_main_fund(input, auth) {
    await requirePayablesAdmin(auth, '/payables/main');
    await ensurePayablesTable();
    const data = cleanMainFund(input.data);
    data.updated_at = todayYmd();
    await setSetting('main_fund', JSON.stringify(data));
    let history = null;
    let dueFig = null;
    try { const live = await mainLive(); dueFig = await mainDueFigures(auth); live.dueFig = dueFig; history = await recordMainSnapshot(data, live); } catch (e) { console.error('main history', e); } // never blocks saving
    return history ? { ok: true, data, receivable_due: dueFig, history: history.slice(-120) } : { ok: true, data };
  },

  // ---------------------------------------------------------------- CASH POSITION
  async get_cash_position(input, auth) {
    await requirePayablesAdmin(auth, '/payables/cash-position');
    await ensurePayablesTable();
    const [bw, bp] = branchWhere(auth, 'c');
    // receivables, split with the same due rule as Reports by Month: its own Due Date, else its billing month + the payment terms
    const terms = await paymentTermsMonths();
    const dueMonth = await makeDueMonth(); // same due rule as Reports by Month
    const rows = await all(`SELECT l.balance, l.billing_date, l.period_from, l.period_date, l.due_date FROM ledger_entries l JOIN companies c ON c.id = l.company_id WHERE l.balance > 0.009 ${bw}`, bp);
    const nowKey = currentMonthKey();
    const rec = { due: 0, due_count: 0, not_yet: 0, not_yet_count: 0, unplaced: 0, unplaced_count: 0 };
    for (const r of rows) {
      const bal = toFloat(r.balance);
      const pk = billingMonthKey(r);
      const dueKey = dueMonth.key(r);
      if (!dueKey) { rec.unplaced += bal; rec.unplaced_count++; rec.not_yet += bal; rec.not_yet_count++; continue; }
      if (dueKey <= nowKey) { rec.due += bal; rec.due_count++; } else { rec.not_yet += bal; rec.not_yet_count++; }
    }
    const [row] = await all("SELECT COALESCE(SUM(amount),0) AS total, COUNT(*) AS n FROM running_payables WHERE status = 'Unpaid'");
    const released = await all(
      `SELECT id, payee, amount FROM running_payables WHERE status = 'Paid' AND release_status = 'Released' AND cleared_at IS NULL`);
    return { ok: true, as_of: todayYmd(), payment_terms: terms, receivables: rec, main: await getMainFund(), future: await pdcNextDue(),
      running_payables: toFloat(row?.total), running_count: toInt(row?.n),
      released_payables: released.map((r) => ({ id: toInt(r.id), payee: r.payee, amount: toFloat(r.amount) })) };
  },

  async save_cash_position(input, auth) {
    await requirePayablesAdmin(auth, '/payables/cash-position');
    jsonExit({ ok: false, error: 'Future payables now come from the PDC Tracker. Add or change them there.' }, 400);
  },

  // Add, rename or remove a future payable (it lives in the PDC Tracker now)
  async manage_pdc_item(input, auth) {
    await requirePayablesAdmin(auth, '/payables/pdc');
    await ensurePdcTable();
    const op = trim(input.op ?? '');
    let future = (await getCashPositionSettings()).future;
    const label = trim(input.label ?? '').replace(/\s+/g, ' ').slice(0, 120);
    let itemId = trim(input.item_id ?? '').slice(0, 40);
    if (op === 'add') {
      if (!label) jsonExit({ ok: false, error: 'Type the name of the future payable.' }, 400);
      if (future.length >= 100) jsonExit({ ok: false, error: 'That is too many future payables.' }, 400);
      itemId = `f${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      future = [...future, { id: itemId, label, amount: money2(input.amount) }];
    } else if (op === 'rename' || op === 'delete') {
      const cur = future.find((f) => f.id === itemId);
      if (!cur) jsonExit({ ok: false, error: 'This future payable was not found.' }, 400);
      if (op === 'rename') {
        if (!label) jsonExit({ ok: false, error: 'Type the name.' }, 400);
        future = future.map((f) => (f.id === itemId ? { ...f, label } : f));
      } else {
        future = future.filter((f) => f.id !== itemId);
        await exec('DELETE FROM pdc_item_months WHERE item_id = ?', [itemId]);
        await exec('DELETE FROM pdc_items WHERE item_id = ?', [itemId]);
      }
    } else jsonExit({ ok: false, error: 'Unknown action.' }, 400);
    await setSetting('cash_position', JSON.stringify({ future }));
    await syncPdcToRunning();
    const now = future.find((f) => f.id === itemId);
    return { ok: true, op, item_id: itemId, label: now?.label || label };
  },

  async save_account_titles(input, auth) {
    await requirePayablesAdmin(auth, '/payables/titles');
    const seen = new Set();
    const titles = [];
    for (const t of Array.isArray(input.titles) ? input.titles : []) {
      const name = cleanTitle(t);
      if (name && !seen.has(name.toLowerCase())) { seen.add(name.toLowerCase()); titles.push(name); }
    }
    if (!titles.length) jsonExit({ ok: false, error: 'Keep at least one account title.' }, 400);
    if (titles.length > 60) jsonExit({ ok: false, error: 'Too many account titles (limit 60).' }, 400);
    // names under each title (only for titles that still exist)
    const names = {};
    const given = input.names && typeof input.names === 'object' ? input.names : {};
    for (const t of titles) {
      const seenN = new Set();
      const list = [];
      for (const n of Array.isArray(given[t]) ? given[t] : []) {
        const nm = trim(n ?? '').replace(/\s+/g, ' ').slice(0, 120);
        if (nm && !seenN.has(nm.toLowerCase())) { seenN.add(nm.toLowerCase()); list.push(nm); }
      }
      if (list.length > 300) jsonExit({ ok: false, error: `Too many names under "${t}" (limit 300).` }, 400);
      if (list.length) names[t] = list;
    }
    await setSetting('payable_account_titles', JSON.stringify(titles));
    await setSetting('payable_title_names', JSON.stringify(names));
    return { ok: true, data: titles, names, message: 'Account titles saved.' };
  },

  async add_payables_bulk(input, auth) {
    // released = pasted on Main (Released check monitoring): saved as Paid + Released so it shows there with a Cleared button
    const released = input.released === true;
    await requirePayablesAdmin(auth, released ? '/payables/main' : '/payables/record');
    await ensurePayablesTable();
    const raw = Array.isArray(input.items) ? input.items : [];
    if (!raw.length) jsonExit({ ok: false, error: 'Add at least one payable.' }, 400);
    if (raw.length > 100) jsonExit({ ok: false, error: 'Too many rows at once (limit 100).' }, 400);
    const items = raw.map((it, i) => {
      const payee = trim(it?.payee ?? '').slice(0, 200);
      const amount = toFloat(it?.amount);
      if (!payee) jsonExit({ ok: false, error: `Row ${i + 1}: enter the payee name.` }, 400);
      if (!(amount > 0)) jsonExit({ ok: false, error: `Row ${i + 1}: enter an amount greater than zero.` }, 400);
      return [
        /^\d{4}-\d{2}-\d{2}$/.test(String(it?.check_date ?? '')) ? it.check_date : null,
        payee,
        cleanTitle(it?.category) || 'Other',
        elvis(trim(it?.title_name ?? '').replace(/\s+/g, ' ').slice(0, 120), null),
        amount,
        released || it?.status === 'Paid' ? 'Paid' : 'Unpaid',
        elvis(trim(it?.note ?? '').slice(0, 300), null),
        released ? 'Released' : 'Pending Release',
      ];
    });
    await transaction(async (client) => {
      for (const v of items) {
        await exec('INSERT INTO running_payables (check_date, payee, category, title_name, amount, status, note, release_status) VALUES (?,?,?,?,?,?,?,?)', v, client);
      }
    });
    return { ok: true, count: items.length, message: released
      ? `${items.length} ${items.length === 1 ? 'check' : 'checks'} saved to Running Payables as Paid and Released.`
      : `${items.length} ${items.length === 1 ? 'payable' : 'payables'} added to Running Payables.` };
  },

  async set_payable_status(input, auth) {
    await requirePayablesAdmin(auth, '/payables/running');
    await ensurePayablesTable();
    const status = input.status === 'Paid' ? 'Paid' : 'Unpaid';
    if (await payableFromPdc(input.id)) jsonExit({ ok: false, error: PDC_LOCK }, 400);
    const n = await exec("UPDATE running_payables SET status=?, release_status = CASE WHEN ? = 'Paid' THEN release_status ELSE 'Pending Release' END, cleared_at = CASE WHEN ? = 'Paid' THEN cleared_at ELSE NULL END, updated_at=NOW() WHERE id=?", [status, status, status, toInt(input.id)]);
    if (!n) jsonExit({ ok: false, error: 'Not found.' }, 404);
    return { ok: true, message: `Marked ${status}.` };
  },

  // Check release status (Pending Release | Released). Only a Paid payable can be Released; marking the same one again changes nothing.
  async set_payable_release(input, auth) {
    await requirePayablesAdmin(auth, '/payables/running');
    await ensurePayablesTable();
    const id = toInt(input.id);
    const released = input.release_status === 'Released';
    const [row] = await all('SELECT status, release_status FROM running_payables WHERE id = ?', [id]);
    if (!row) jsonExit({ ok: false, error: 'Not found.' }, 404);
    if (released && row.status !== 'Paid') jsonExit({ ok: false, error: 'Mark it Paid first. Only a paid check can be released.' }, 400);
    if (released && row.release_status === 'Released') return { ok: true, message: 'Already released.' };
    await exec('UPDATE running_payables SET release_status=?, cleared_at=NULL, updated_at=NOW() WHERE id=?', [released ? 'Released' : 'Pending Release', id]);
    return { ok: true, message: released ? 'Marked Released. It now shows in Main under Released Check Monitoring.' : 'Marked Pending Release.' };
  },

  // Bank cleared a released check: it leaves Released Check Monitoring in Main (the payable keeps its Released status).
  async clear_released_payable(input, auth) {
    await requirePayablesAdmin(auth, '/payables/main');
    await ensurePayablesTable();
    const n = await exec("UPDATE running_payables SET cleared_at = NOW() WHERE id = ? AND status = 'Paid' AND release_status = 'Released' AND cleared_at IS NULL", [toInt(input.id)]);
    return { ok: true, message: n ? 'Marked cleared. Removed from Released Check Monitoring.' : 'Already cleared.' };
  },

  async delete_payable(input, auth) {
    await requirePayablesAdmin(auth, '/payables/running');
    await ensurePayablesTable();
    if (await payableFromPdc(input.id)) jsonExit({ ok: false, error: PDC_LOCK }, 400);
    await exec('DELETE FROM running_payables WHERE id=?', [toInt(input.id)]);
    return { ok: true, message: 'Payable deleted.' };
  },

  // Delete many payables at once (the rows shown under the current tab / filters on Running Payables).
  async clear_payables(input, auth) {
    await requirePayablesAdmin(auth, '/payables/running');
    await ensurePayablesTable();
    let ids = [...new Set((Array.isArray(input.ids) ? input.ids : []).map(toInt).filter((n) => n > 0))];
    if (!ids.length) jsonExit({ ok: false, error: 'Nothing to clear.' }, 400);
    // payables that come from the PDC Tracker are never cleared here
    const keep = new Set();
    for (let i = 0; i < ids.length; i += 500) {
      const part = ids.slice(i, i + 500);
      for (const r of await all(`SELECT id FROM running_payables WHERE pdc_item_id IS NOT NULL AND id IN (${part.map(() => '?').join(',')})`, part)) keep.add(toInt(r.id));
    }
    ids = ids.filter((n) => !keep.has(n));
    if (!ids.length) jsonExit({ ok: false, error: PDC_LOCK }, 400);
    let count = 0;
    await transaction(async (client) => {
      for (let i = 0; i < ids.length; i += 500) {
        const part = ids.slice(i, i + 500);
        count += await exec(`DELETE FROM running_payables WHERE id IN (${part.map(() => '?').join(',')})`, part, client);
      }
    });
    return { ok: true, count, message: `${count} ${count === 1 ? 'payable' : 'payables'} deleted.${keep.size ? ` ${keep.size} Future payable${keep.size === 1 ? '' : 's'} from the PDC Tracker kept.` : ''}` };
  },
};

async function saveCompany(input, auth, action) {
  const name = trim(input.name ?? '');
  const code = trim(input.code ?? '');
  const status = STATUSES.includes(input.status ?? '') ? input.status : 'ACTIVE';
  const accountType = ['HMO', 'CHARGE'].includes(input.account_type) ? input.account_type : 'COMPANY'; // CHARGE = "Charge to company" ledger (same name as an HMO is allowed)
  const contact = trim(input.contact_person ?? '');
  const number = trim(input.contact_number ?? '');
  const email = trim(input.email_address ?? '');
  const remarks = trim(input.remarks ?? '');
  const branch = (auth.isAdmin() || auth.isAccounting()) ? elvis(trim(input.branch ?? ''), null) : auth.branch();

  if (name === '') jsonExit({ ok: false, error: 'Company name is required.' }, 400);

  // Each HMO account is linked to ONE company (the company it bills). Only an
  // HMO can have a linked company, and it must be a real COMPANY account.
  let linkedId = toInt(input.linked_company_id) || null;
  if (accountType !== 'HMO') linkedId = null;
  if (linkedId) {
    const target = await scalar(`SELECT account_type FROM companies WHERE id=?`, [linkedId]);
    if (target !== 'COMPANY' || linkedId === toInt(input.id)) {
      jsonExit({ ok: false, error: 'Please choose a valid company to link this HMO to.' }, 400);
    }
  }

  try {
    if (action === 'create_company') {
      const id = await insertId(
        'INSERT INTO companies (name, code, status, account_type, linked_company_id, branch, contact_person, contact_number, email_address, remarks) VALUES (?,?,?,?,?,?,?,?,?,?)',
        [name, code, status, accountType, linkedId, branch, contact, number, email, remarks]
      );
      return { ok: true, id, message: `Company "${name}" added.` };
    }
    const editId = toInt(input.id);
    await requireCompanyAccess(auth, editId);
    await exec(
      'UPDATE companies SET name=?, code=?, status=?, account_type=?, linked_company_id=?, branch=?, contact_person=?, contact_number=?, email_address=?, remarks=? WHERE id=?',
      [name, code, status, accountType, linkedId, branch, contact, number, email, remarks, editId]
    );
    await syncLedgerCompanyNames();
    return { ok: true, message: `Company "${name}" updated.` };
  } catch (e) {
    if (e?.code === '23505') {
      jsonExit({ ok: false, error: `A company named "${name}" already exists.` }, 409);
    }
    throw e;
  }
}

async function saveMonitoring(input, auth, action) {
  const cId = toInt(input.company_id);
  await requireCompanyAccess(auth, cId);
  const expected = elvis(input.expected_date ?? null, null);
  const amount = toFloat(input.amount);
  const remaining = toFloat(input.remaining_balance);
  const due = elvis(input.due_date ?? null, null);
  const remarks = elvis(trim(input.remarks ?? ''), null);

  if (action === 'create_monitoring') {
    const id = await insertId(
      'INSERT INTO monitoring_entries (company_id, expected_date, amount, remaining_balance, due_date, remarks) VALUES (?,?,?,?,?,?)',
      [cId, expected, amount, remaining, due, remarks]
    );
    return { ok: true, id, message: 'Monitoring entry added.' };
  }
  const editId = toInt(input.id);
  await exec(
    'UPDATE monitoring_entries SET company_id=?, expected_date=?, amount=?, remaining_balance=?, due_date=?, remarks=? WHERE id=?',
    [cId, expected, amount, remaining, due, remarks, editId]
  );
  return { ok: true, message: 'Monitoring entry updated.' };
}

// ======================================================================
// Entry point (used by api/app.js on Vercel and by dev-api.js locally)
// ======================================================================
const clientIp = (req) => String(req.headers?.['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim().slice(0, 60);

export default async function handleApi(req, res) {
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    return res.end();
  }
  try {
    const query = getQuery(req);
    const body = await getJsonBody(req);
    const input = { ...query, ...body }; // like PHP array_merge($_GET, $body)
    const action = input.action ?? '';
    const user = readSession(req);
    // Every request from a logged-in person restarts the 30-minute idle clock.
    if (user && action !== 'logout') { const c = renewCookie(req); if (c) res.setHeader('Set-Cookie', c); }

    // ---- public (no login needed)
    if (action === 'get_maintenance') return sendJson(res, 200, { ok: true, maintenance: { ...(await getMaintenance()), brand: (await getBrand())?.name || '' } });
    if (action === 'login') {
      const u = await attemptLogin(trim(input.username ?? ''), String(input.password ?? ''));
      await auditLogin(trim(input.username ?? ''), !!u, u, clientIp(req));
      if (u && u.role !== 'admin') {
        const mt = await getMaintenance();
        if (mt.on) return sendJson(res, 503, { ok: false, maintenance: true, error: 'The system is under maintenance. Only an admin can sign in right now.' });
      }
      if (u) return sendJson(res, 200, { ok: true, user: await userPayload(u) }, { 'Set-Cookie': sessionCookie(req, u) });
      return sendJson(res, 401, { ok: false, error: 'Invalid username or password.' });
    }
    if (action === 'me') {
      // A deleted staff account must not stay logged in from an old cookie.
      const checkUser = ['staff', 'accounting', 'admin'].includes(user?.role);
      const [exists, payload] = await Promise.all([
        checkUser ? scalar('SELECT COUNT(*) FROM users WHERE id = ? AND role = ?', [user.id, user.role]) : '1',
        userPayload(user),
      ]);
      if (checkUser && exists === '0') return sendJson(res, 200, { ok: true, user: null }, { 'Set-Cookie': clearCookie(req) });
      return sendJson(res, 200, { ok: true, user: payload });
    }
    if (action === 'logout') return sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearCookie(req) });

    // ---- everything else needs a login
    if (!user) return sendJson(res, 401, { ok: false, error: 'Not logged in.' });
    if (user.role !== 'admin' && !maintOpen(action)) {
      const mt = await getMaintenance();
      if (mt.on) return sendJson(res, 503, { ok: false, maintenance: true, error: 'The system is under maintenance. Please try again later.' });
    }

    if (user.role === 'executive' && !EXECUTIVE_ACTIONS.has(action) && !(await navActionAllowed('executive', action))) {
      return sendJson(res, 403, { ok: false, error: 'Your account can view reports only.' });
    }
    // Staff: re-check the account still exists as Staff (so deleting a user locks them out at once),
    // then allow only the staff actions.
    if (user.role === 'staff') {
      const current = await one('SELECT role FROM users WHERE id = ?', [user.id]);
      if (!current || current.role !== 'staff') {
        return sendJson(res, 401, { ok: false, error: 'Not logged in.' }, { 'Set-Cookie': clearCookie(req) });
      }
      if (!STAFF_ACTIONS.has(action) && !(await navActionAllowed('staff', action))) {
        return sendJson(res, 403, { ok: false, error: 'Your staff account cannot do that.' });
      }
    }
    // Accounting: re-check the account still exists (deleting it locks the person out at once).
    if (user.role === 'accounting' || user.role === 'admin') {
      const current = await one('SELECT role FROM users WHERE id = ?', [user.id]);
      if (!current || current.role !== user.role) {
        return sendJson(res, 401, { ok: false, error: 'Not logged in.' }, { 'Set-Cookie': clearCookie(req) });
      }
    }
    // Accounting with Receivables switched off (Users page) may only use Payables and the dashboard.
    if (user.role === 'accounting' && !PAYABLES_ONLY_OK.has(action) && (await getUserModules())[String(user.id)]?.receivables === false
        && !['me', 'logout'].includes(action)) {
      return sendJson(res, 403, { ok: false, error: 'Receivables is switched off for your account.' });
    }
    // The executive dashboard is for owner / accounting accounts only.
    if (action === 'get_exec_dashboard' && user.role !== 'executive' && user.role !== 'admin' && user.role !== 'accounting') {
      return sendJson(res, 403, { ok: false, error: 'Not available for this account.' });
    }

    if (action === 'get_payment_proof') return await sendProof(res, makeAuth(user), toInt(input.id));

    const fn = typeof action === 'string' && Object.hasOwn(actions, action) ? actions[action] : null;
    if (!fn) return sendJson(res, 400, { ok: false, error: 'Unknown action: ' + action });

    // Audit log: remember what is about to change, run the action, and write one line only if it worked.
    const audited = isAudited(action);
    const beforeState = audited ? await auditBefore(action, input) : null;
    // Recently deleted: copy what a delete is about to remove, and keep the copy only if the delete worked.
    const recycle = isRecyclable(action) ? await captureDelete(action, input) : null;
    const out = await fn(input, makeAuth(user), query);
    if (recycle && out?.ok !== false) {
      if (await saveDeleted(user, recycle) && typeof out?.message === 'string') out.message += ' You can undo this in Recently deleted.';
    }
    if (audited && out?.ok !== false) await auditWrite(user, action, input, out, beforeState, clientIp(req));
    return sendJson(res, 200, out);
  } catch (e) {
    if (e instanceof HttpError) return sendJson(res, e.status, e.body);
    console.error(e);
    return sendJson(res, 500, { ok: false, error: 'Server error: ' + (e?.message || 'unknown') });
  }
}