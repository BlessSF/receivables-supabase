// Date handling that matches the PHP backend (timezone Asia/Manila).
//
// Dates in this database are stored as free text (VARCHAR) -- mostly
// "YYYY-MM-DD", but a few rows hold things like "7/15/2025" or
// "January 2026". PHP read them with strtotime(); parseDate() below
// understands the same formats strtotime() accepted for your data and
// returns null for anything it couldn't read (e.g. "JULY 1-15, 2026").
//
// All values are "naive" day numbers: milliseconds as if the date were
// UTC, so no timezone shifting can creep in. "Today" is taken in Manila.

const TZ = 'Asia/Manila';
const DAY = 86400000;

const MONTHS = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3,
  may: 4, jun: 5, june: 5, jul: 6, july: 6, aug: 7, august: 7,
  sep: 8, sept: 8, september: 8, oct: 9, october: 9, nov: 10, november: 10,
  dec: 11, december: 11,
};

function utc(y, m, d, hh = 0, mm = 0, ss = 0) {
  const dt = new Date(0);
  dt.setUTCFullYear(y, m, d); // setUTCFullYear keeps years < 100 as-is
  dt.setUTCHours(hh, mm, ss, 0);
  return dt.getTime();
}

/** strtotime() equivalent for the formats used in this app. Returns ms or null. */
export function parseDate(value) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  if (s === '') return null;
  let m;

  // 2026-09-23, 2026-09-23 10:15:00, 2026-09-23T10:15
  if ((m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/))) {
    return utc(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
  }
  // 9/23/2026 or 9/23/26 (American month/day/year, like strtotime)
  if ((m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})$/))) {
    let y = +m[3];
    if (m[3].length === 2) y += y < 70 ? 2000 : 1900;
    return utc(y, +m[1] - 1, +m[2]);
  }
  // "January 2026", "Jan 2026", "July 0224"
  if ((m = s.match(/^([A-Za-z]+)\.?\s+(\d{4})$/)) && MONTHS[m[1].toLowerCase()] !== undefined) {
    return utc(+m[2], MONTHS[m[1].toLowerCase()], 1);
  }
  // "January 5, 2026", "Jan 5 2026"
  if ((m = s.match(/^([A-Za-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})$/)) && MONTHS[m[1].toLowerCase()] !== undefined) {
    return utc(+m[3], MONTHS[m[1].toLowerCase()], +m[2]);
  }
  // "5 January 2026"
  if ((m = s.match(/^(\d{1,2})\s+([A-Za-z]+)\.?,?\s+(\d{4})$/)) && MONTHS[m[2].toLowerCase()] !== undefined) {
    return utc(+m[3], MONTHS[m[2].toLowerCase()], +m[1]);
  }
  return null;
}

/** Today's date in Manila as naive ms at midnight. */
export function todayMs() {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date()); // "2026-09-23"
  const [y, mo, d] = parts.split('-').map(Number);
  return utc(y, mo - 1, d);
}

/** "YYYY-MM-DD" for today in Manila (PHP date('Y-m-d')). */
export function todayYmd() {
  return ymd(todayMs());
}

export function ymd(ms) {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${y < 0 ? '-' : ''}${pad(Math.abs(y), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/** Days between a date and today. Positive = overdue. null if unreadable. */
export function daysOverdue(dueDate) {
  if (!dueDate) return null;
  const due = parseDate(dueDate);
  if (due === null) return null;
  const diff = (todayMs() - due) / DAY;
  return Math.sign(diff) * Math.round(Math.abs(diff));
}

/** billing date + grace days, as YYYY-MM-DD (null if unreadable). */
export function addDaysYmd(dateStr, days) {
  const ms = parseDate(dateStr);
  if (ms === null) return null;
  const d = new Date(ms);
  d.setUTCDate(d.getUTCDate() + days);
  return ymd(d.getTime());
}

/** Excel serial date number (days since 1899-12-30) or null. */
export function excelSerial(dateStr) {
  const ms = parseDate(dateStr);
  if (ms === null) return null;
  const epoch = utc(1899, 11, 30);
  return Math.round((ms - epoch) / DAY);
}

// ---------------------------------------------------------------- months / periods
// A ledger entry's "Period Date" is stored as the 1st of the month it covers
// (e.g. "2026-06-01" = June 2026). Months are compared as "YYYY-MM" keys.

export const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];

/** "2026-06-01" (or any readable date) -> "2026-06", else null. */
export function monthKey(value) {
  const ms = parseDate(value);
  if (ms === null) return null;
  const d = new Date(ms);
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** This month in Manila time as "YYYY-MM". */
export function currentMonthKey() {
  return monthKey(ymd(todayMs()));
}

/** "2026-11" + 3 -> "2027-02". */
export function addMonthsKey(key, n) {
  const [y, m] = key.split('-').map(Number);
  const total = y * 12 + (m - 1) + n;
  return `${String(Math.floor(total / 12)).padStart(4, '0')}-${String((total % 12) + 1).padStart(2, '0')}`;
}

/** "2026-06" -> "June 2026" */
export function monthLabel(key) {
  if (!key) return '';
  const [y, m] = key.split('-').map(Number);
  return `${MONTH_NAMES[m - 1]} ${y}`;
}

/** "2026-06" -> "June" */
export function monthName(key) {
  return key ? MONTH_NAMES[Number(key.split('-')[1]) - 1] : '';
}

/** Period Date value as text, e.g. "June 2026" ('' when empty/unreadable). */
export function periodLabel(value) {
  return monthLabel(monthKey(value));
}

/** Covered period as text: "Sept 18 to Sept 30" (adds the year only when the dates are in different years). */
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sept', 'Oct', 'Nov', 'Dec'];
export function coveredLabel(row) {
  const p = (v) => { const m = String(v ?? '').match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? { y: +m[1], m: +m[2], d: +m[3] } : null; };
  const a = p(row.period_from), b = p(row.period_to);
  if (!a || !b) return periodLabel(row.period_date);
  const f = (x, withYear) => `${SHORT_MONTHS[x.m - 1]} ${x.d}${withYear ? `, ${x.y}` : ''}`;
  const yr = a.y !== b.y;
  return `${f(a, yr)} to ${f(b, yr)}`;
}

/** Covered period WITH the year: "Nov 1 to Nov 15 2026" (each date gets its year when the years differ). Used by Reports by Month. */
export function coveredLabelYear(row) {
  const p = (v) => { const m = String(v ?? '').match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? { y: +m[1], m: +m[2], d: +m[3] } : null; };
  const a = p(row.period_from), b = p(row.period_to);
  if (!a || !b) return periodLabel(row.period_date);
  const f = (x, withYear) => `${SHORT_MONTHS[x.m - 1]} ${x.d}${withYear ? ` ${x.y}` : ''}`;
  return a.y !== b.y ? `${f(a, true)} to ${f(b, true)}` : `${f(a, false)} to ${f(b, false)} ${b.y}`;
}

/** Normalizes "2026-06" or "2026-06-17" to "2026-06-01"; null if it isn't a real month. */
export function normalizePeriod(value) {
  const m = String(value ?? '').trim().match(/^(\d{4})-(0[1-9]|1[0-2])(?:-\d{1,2})?$/);
  return m ? `${m[1]}-${m[2]}-01` : null;
}

/**
 * Covered-period rules (editable in Settings). Each rule says: when the billing date is in `month`
 * (0 = every month) and its day is day_from..day_to, the covered period runs from
 * (from_offset months away, from_day) to (to_offset months away, to_day). Offsets: -1 previous month,
 * 0 same month, 1 next month. A day of 0 means "last day of that month". A rule for one month wins over an
 * "every month" rule.
 */
export const DEFAULT_COVERED_RULES = [
  { month: 0, day_from: 16, day_to: 31, from_offset: 0, from_day: 1, to_offset: 0, to_day: 15 },
  { month: 0, day_from: 1, day_to: 15, from_offset: -1, from_day: 16, to_offset: -1, to_day: 0 },
];

/** Checks a rules list from Settings; returns the cleaned list or throws an Error with a plain message. */
export function normalizeCoveredRules(raw) {
  if (!Array.isArray(raw)) throw new Error('Rules must be a list.');
  if (raw.length > 60) throw new Error('Too many rules (limit 60).');
  const int = (v) => (Number.isInteger(Number(v)) && String(v).trim() !== '' ? Number(v) : NaN);
  return raw.map((r, i) => {
    const n = i + 1;
    const x = {
      month: int(r?.month ?? 0), day_from: int(r?.day_from), day_to: int(r?.day_to),
      from_offset: int(r?.from_offset), from_day: int(r?.from_day), to_offset: int(r?.to_offset), to_day: int(r?.to_day),
    };
    if (!(x.month >= 0 && x.month <= 12)) throw new Error(`Rule ${n}: pick a month.`);
    if (!(x.day_from >= 1 && x.day_from <= 31 && x.day_to >= 1 && x.day_to <= 31)) throw new Error(`Rule ${n}: billing days must be between 1 and 31.`);
    if (x.day_from > x.day_to) throw new Error(`Rule ${n}: the first billing day is after the last one.`);
    if (![-1, 0, 1].includes(x.from_offset) || ![-1, 0, 1].includes(x.to_offset)) throw new Error(`Rule ${n}: pick the month of the covered period.`);
    if (!(x.from_day >= 0 && x.from_day <= 31 && x.to_day >= 0 && x.to_day <= 31)) throw new Error(`Rule ${n}: covered days must be between 1 and 31 (or the last day).`);
    return x;
  });
}

/**
 * Covered period for a billing date under the rules (default: the two semi-monthly rules).
 * Default: billed 16th-31st -> 1st-15th of the same month; billed 1st-15th -> 16th-end of the previous month.
 * Returns { from, to } as "YYYY-MM-DD", or null when the date is invalid or no rule matches.
 */
export function coveredPeriodForBilling(billingDate, rules = DEFAULT_COVERED_RULES) {
  const m = String(billingDate ?? '').match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const hits = (rules || []).filter((r) => d >= r.day_from && d <= r.day_to && (!r.month || r.month === mo));
  const rule = hits.find((r) => r.month === mo) || hits[0];
  if (!rule) return null;
  const p2 = (n) => String(n).padStart(2, '0');
  const at = (offset, day) => {
    let yy = y, mm = mo + offset;
    if (mm < 1) { mm = 12; yy -= 1; } else if (mm > 12) { mm = 1; yy += 1; }
    const last = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
    return `${yy}-${p2(mm)}-${p2(day === 0 ? last : Math.min(day, last))}`;
  };
  return { from: at(rule.from_offset, rule.from_day), to: at(rule.to_offset, rule.to_day) };
}

/** The month an entry is billed in, from its covered period (second half of a month is billed the month after). */
export function billingMonthKey(r) {
  const fromMs = r.period_from ? parseDate(r.period_from) : null;
  const fromKey = fromMs !== null ? monthKey(r.period_from) : null;
  if (fromKey) return new Date(fromMs).getUTCDate() >= 16 ? addMonthsKey(fromKey, 1) : fromKey;
  return monthKey(r.billing_date) || monthKey(r.period_date) || null;
}

/** Last day of a month key: "2026-11" -> "2026-11-30". */
export function monthEndYmd(key) {
  const [y, m] = key.split('-').map(Number);
  return ymd(Date.UTC(y, m, 0));
}