// "Reports by Month": every unpaid ledger entry, grouped by company, split into
//   OVERDUE | DUE FOR <month> | DUE FOR <next month>
// the same layout as the monthly Excel sheet.
//
// When is an entry due?
//   1. its own Due Date, if one was typed in; otherwise
//   2. its BILLING date + the payment terms (default 2 months). The billing date follows the covered period:
//        covered period 1st-15th  -> billed on the last day of that month   (Sept 1-15  -> Sept 30)
//        covered period 16th-end  -> billed on the 15th of the next month   (Sept 16-30 -> Oct 15)
//      so with 2-month terms Sept 1-15 is due in November and Sept 16-30 is due in December.
// Entries due before the chosen month are OVERDUE.
import { all } from './db.js';
import { jsonExit } from './http.js';
import { toFloat, toInt } from './php.js';
import { parseDate, monthKey, currentMonthKey, addMonthsKey, monthLabel, monthName, coveredLabelYear, billingMonthKey } from './dates.js';
import { branchWhere, paymentTermsMonths, reportFollowBillingDate, reportLineLevel } from './lib.js';

export const DEFAULT_TERMS_MONTHS = 3; // used by the Dashboard / Summary due figures (unchanged)
export const REPORT_DEFAULT_TERMS = 2; // the Reports by Month page and its Excel start on 2 months
export const REPORT_DEFAULT_MONTHS = 2; // due-month columns shown after PAST DUE: this month + the next one (3 blocks in all); 1-12

export { billingMonthKey };

/** Reads ?month=YYYY-MM and ?terms=N from the request, with safe defaults. */
export function readMonthlyParams(query, defaultTerms = REPORT_DEFAULT_TERMS) {
  const raw = String(query.month ?? '');
  // "2026-all" = the "All months" view: the whole of that year (Jan - Dec) in one report
  const allYear = /^\d{4}-all$/.test(raw) ? Number(raw.slice(0, 4)) : null;
  const month = allYear ? `${allYear}-01` : /^\d{4}-(0[1-9]|1[0-2])$/.test(raw) ? raw : currentMonthKey();
  const terms = query.terms === undefined || query.terms === '' ? defaultTerms : toInt(query.terms);
  const mRaw = query.months === undefined || query.months === '' ? REPORT_DEFAULT_MONTHS : toInt(query.months);
  return { month, terms: Math.max(0, Math.min(12, terms)), allYear, months: Math.max(1, Math.min(12, mRaw || REPORT_DEFAULT_MONTHS)) };
}

export async function buildMonthlyReport(auth, query) {
  const defaultTerms = await paymentTermsMonths(); // Settings -> Payment terms
  const followBilling = await reportFollowBillingDate(); // Settings switch: due in the billing month (no terms added)
  const { month, terms, allYear, months } = readMonthlyParams(query, defaultTerms);
  const monthIdx = (a, b) => (Number(b.slice(0, 4)) * 12 + Number(b.slice(5, 7))) - (Number(a.slice(0, 4)) * 12 + Number(a.slice(5, 7))); // months from a to b
  const next = allYear ? `${allYear + 1}-01` : addMonthsKey(month, 1); // All months: "next" = everything after that year
  const [bw, bp] = branchWhere(auth, 'c');

  let rows;
  try {
    rows = await all(
      `SELECT l.id, l.company_id, l.soa_number, l.billing_date, l.period_date, l.period_from, l.period_to, l.due_date, l.balance, l.amount, l.tax_withheld, l.surcharge, l.rebate, l.receivable_amount, l.paid_amount, c.name AS company_name
       FROM ledger_entries l JOIN companies c ON c.id = l.company_id
       WHERE l.balance > 0.009 ${bw}
       ORDER BY UPPER(c.name) COLLATE "C" ASC, l.period_date ASC NULLS LAST, UPPER(l.soa_number) COLLATE "C" ASC NULLS LAST, l.id ASC`, bp);
  } catch (e) {
    if (e?.code === '42703') { // undefined_column: the migration hasn't been run yet
      jsonExit({ ok: false, error: 'The database does not have the Period Date column yet. In Supabase, open SQL Editor and run database/add_period_date.sql once, then reload this page.' }, 500);
    }
    throw e;
  }

  // The columns of the report: normally OVERDUE | this month | next month.
  // "All months": OVERDUE | January | ... | December | AFTER the year -- every month gets its own columns.
  const blockDefs = allYear
    ? [
      { key: 'overdue', title: `PAST DUE (BEFORE ${allYear})`, total: 'PAST DUE TOTAL', cls: 'rep-red' },
      ...Array.from({ length: 12 }, (_, i) => {
        const k = `${allYear}-${String(i + 1).padStart(2, '0')}`;
        return { key: `m${String(i + 1).padStart(2, '0')}`, title: `${monthName(k).toUpperCase()} ${allYear}`, total: `${monthName(k).toUpperCase()} TOTAL:`, cls: 'rep-blue' };
      }),
      { key: 'after', title: `AFTER ${allYear}`, total: `AFTER ${allYear} TOTAL:`, cls: 'rep-blue' },
    ]
    : [
      { key: 'overdue', title: 'PAST DUE', total: 'PAST DUE TOTAL', cls: 'rep-red' },
      // PAST DUE, then the chosen month and the following ones (default: this month + next; up to 12, they may run into next year)
      ...Array.from({ length: months }, (_, i) => {
        const k = addMonthsKey(month, i);
        return { key: `due${i + 1}`, title: `DUE FOR ${monthName(k).toUpperCase()} ${k.slice(0, 4)}`, total: `${monthName(k).toUpperCase()} DUE TOTAL:`, cls: 'rep-blue' };
      }),
    ];
  const emptyBlocks = () => Object.fromEntries(blockDefs.map((d) => [d.key, []]));
  const companies = new Map();
  const totals = Object.fromEntries(blockDefs.map((d) => [d.key, 0]));
  const noPeriod = { count: 0, total: 0 }; // open balances we can't place in a month
  const later = { count: 0, total: 0 };    // due after the two months shown

  for (const r of rows) {
    const balance = toFloat(r.balance);
    const billKey = billingMonthKey(r);
    const explicitDue = r.due_date ? parseDate(r.due_date) : null;
    let dueKey = null;
    let byBilling = false;
    if (explicitDue !== null) dueKey = monthKey(r.due_date);
    else if (followBilling && r.billing_date && parseDate(r.billing_date) !== null) { dueKey = monthKey(r.billing_date); byBilling = true; } // Dec 31 billing -> due in December
    else if (billKey) dueKey = addMonthsKey(billKey, terms);

    if (!dueKey) { noPeriod.count++; noPeriod.total += balance; continue; }

    let block;
    if (allYear) {
      if (dueKey < month) block = 'overdue';           // due before the year starts
      else if (dueKey < next) block = `m${dueKey.slice(5, 7)}`; // its own month column, Jan - Dec
      else block = 'after';                            // due after the year
    } else if (dueKey < month) block = 'overdue';
    else if (monthIdx(month, dueKey) < months) block = `due${monthIdx(month, dueKey) + 1}`;
    else { later.count++; later.total += balance; continue; }

    let c = companies.get(r.company_id);
    if (!c) {
      c = { company_id: toInt(r.company_id), company: r.company_name, ...emptyBlocks() };
      companies.set(r.company_id, c);
    }
    c[block].push({
      id: toInt(r.id), soa_number: r.soa_number || '', period: coveredLabelYear(r), balance,
      // why this entry still has a balance (shown when the company's total is clicked)
      amount: toFloat(r.amount), tax: toFloat(r.tax_withheld), surcharge: toFloat(r.surcharge), rebate: toFloat(r.rebate),
      receivable: toFloat(r.receivable_amount), paid: toFloat(r.paid_amount),
      due: monthLabel(dueKey), due_basis: explicitDue !== null ? 'its Due Date' : byBilling ? `its Billing Date (${monthLabel(dueKey)})` : `Billing Date (${monthLabel(billKey)}) + ${terms} month${terms === 1 ? '' : 's'}`,
    });
    totals[block] += balance;
  }

  const titles = allYear
    ? { overdue: `PAST DUE (BEFORE ${allYear})`, due1: `DUE IN ${allYear} (JAN - DEC)`, due2: `DUE AFTER ${allYear}`,
      t_overdue: 'PAST DUE TOTAL', t_due1: `${allYear} DUE TOTAL:`, t_due2: `AFTER ${allYear} TOTAL:` }
    : { overdue: 'PAST DUE', due1: `DUE FOR ${monthName(month).toUpperCase()} ${month.slice(0, 4)}`, due2: `DUE FOR ${monthName(next).toUpperCase()} ${next.slice(0, 4)}`,
      t_overdue: 'PAST DUE TOTAL', t_due1: `${monthName(month).toUpperCase()} DUE TOTAL:`, t_due2: `${monthName(next).toUpperCase()} DUE TOTAL:` };

  return {
    all_year: allYear, titles, block_defs: blockDefs,
    month, next_month: next, months, last_month: allYear ? `${allYear}-12` : addMonthsKey(month, months - 1), last_label: allYear ? `${allYear}` : monthLabel(addMonthsKey(month, months - 1)), terms, default_terms: defaultTerms, follow_billing_date: followBilling, line_level: await reportLineLevel(),
    month_name: monthName(month), month_label: monthLabel(month),
    next_name: monthName(next), next_label: monthLabel(next),
    companies: [...companies.values()],
    totals,
    no_period: noPeriod,
    later,
  };
}