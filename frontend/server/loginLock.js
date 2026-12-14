// Sign-in lockout: after too many wrong passwords the username (and the network address) is
// blocked for 3 minutes. State lives in the database (Vercel functions keep no memory),
// in one small table that creates itself. A correct sign-in clears the counter.
import { one, exec } from './db.js';

const LOCK_SECONDS = 3 * 60;       // how long the block lasts
const USER_MAX_FAILS = 5;          // wrong passwords for one username before it is blocked
const IP_MAX_FAILS = 20;           // wrong passwords from one address (offices share one address, so this is higher)
const RESET_SECONDS = 15 * 60;     // failures older than this are forgotten

let ready = false;
async function ensureTable() {
  if (ready) return;
  await exec(`CREATE TABLE IF NOT EXISTS login_lock (
    key TEXT PRIMARY KEY,
    fails INTEGER NOT NULL DEFAULT 0,
    last_fail TIMESTAMPTZ,
    locked_until TIMESTAMPTZ
  )`);
  ready = true;
}

const keysFor = (username, ip) => [
  { key: 'u:' + String(username || '').trim().toLowerCase().slice(0, 80), max: USER_MAX_FAILS },
  ...(ip ? [{ key: 'i:' + String(ip).slice(0, 60), max: IP_MAX_FAILS }] : []),
];

/** Seconds left on a block for this username / address, or 0 when sign-in is allowed. Never throws. */
export async function lockSecondsLeft(username, ip) {
  try {
    await ensureTable();
    let left = 0;
    for (const { key } of keysFor(username, ip)) {
      const r = await one('SELECT GREATEST(0, CEIL(EXTRACT(EPOCH FROM (locked_until - NOW())))) AS s FROM login_lock WHERE key = ? AND locked_until > NOW()', [key]);
      left = Math.max(left, Number(r?.s || 0));
    }
    return left;
  } catch (e) { console.error('login lock check failed:', e?.message); return 0; }
}

/** Count one wrong password. Returns the seconds the person is now blocked for (0 = not blocked yet). */
export async function recordFailure(username, ip) {
  try {
    await ensureTable();
    let blocked = 0;
    for (const { key, max } of keysFor(username, ip)) {
      const r = await one(
        `INSERT INTO login_lock (key, fails, last_fail) VALUES (?, 1, NOW())
         ON CONFLICT (key) DO UPDATE SET
           fails = CASE WHEN login_lock.last_fail IS NULL OR login_lock.last_fail < NOW() - (? || ' seconds')::interval THEN 1 ELSE login_lock.fails + 1 END,
           last_fail = NOW()
         RETURNING fails`, [key, String(RESET_SECONDS)]);
      if (Number(r?.fails) >= max) {
        await exec("UPDATE login_lock SET fails = 0, locked_until = NOW() + (? || ' seconds')::interval WHERE key = ?", [String(LOCK_SECONDS), key]);
        blocked = LOCK_SECONDS;
      }
    }
    return blocked;
  } catch (e) { console.error('login lock record failed:', e?.message); return 0; }
}

/** A correct sign-in: forget the failures for that username. */
export async function clearFailures(username) {
  try {
    await ensureTable();
    await exec('DELETE FROM login_lock WHERE key = ?', ['u:' + String(username || '').trim().toLowerCase().slice(0, 80)]);
  } catch (e) { console.error('login lock clear failed:', e?.message); }
}

export const lockMessage = (seconds) => {
  const m = Math.max(1, Math.ceil(seconds / 60));
  return `Too many wrong password attempts. Please wait ${m} minute${m === 1 ? '' : 's'} and try again.`;
};