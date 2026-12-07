// Periodic housekeeping: deletes rows that have expired or are too old to be shown anywhere,
// so tables that only ever grow (sessions, analytics, notification logs) stay small.
// Business records (bookings, payments, enrollments, reviews, vouchers...) are never touched.
const { db } = require('./db');

const HOUR = 3600_000;
const DAY = 24 * HOUR;

// Days to keep, overridable by env; never below what the app itself still reads
function keepDays(name, dflt, min) {
  const n = Number(process.env[name]);
  return Math.max(min, Number.isInteger(n) && n > 0 ? n : dflt);
}
const KEEP = {
  // admin analytics report reaches back 90 days + the previous 90 for comparison
  analytics: keepDays('KEEP_ANALYTICS_DAYS', 400, 180),
  // Telegram/webhook log: admin sees the latest 40, retries after a restart look back 1 day
  notifyLog: keepDays('KEEP_NOTIFY_LOG_DAYS', 90, 2),
  // bell icon lists the newest 30; read ones go first, unread ones eventually
  readNotices: keepDays('KEEP_READ_NOTICES_DAYS', 90, 7),
  notices: keepDays('KEEP_NOTICES_DAYS', 365, 30),
};

// local YYYY-MM-DD n days ago (analytics_events.day is a local date)
const localDaysAgo = (n) => { const d = new Date(Date.now() - n * DAY); return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };
// CURRENT_TIMESTAMP columns hold UTC 'YYYY-MM-DD HH:MM:SS'
const utcDaysAgo = (n) => new Date(Date.now() - n * DAY).toISOString().slice(0, 19).replace('T', ' ');

function runCleanup() {
  const now = Date.now();
  const del = (sql, ...args) => db.prepare(sql).run(...args).changes;
  const removed = {
    // expired logins (the auth check already ignores them)
    sessions: del('DELETE FROM sessions WHERE expires_at < ?', now),
    // codes live 5 minutes, Firebase proofs 10; a day keeps the "too many codes per hour" check working
    otp_codes: del('DELETE FROM otp_codes WHERE created_at < ?', now - DAY),
    analytics_events: del('DELETE FROM analytics_events WHERE day < ?', localDaysAgo(KEEP.analytics)),
    analytics_visitors: del(`DELETE FROM analytics_visitors WHERE first_seen < ?
                               AND NOT EXISTS (SELECT 1 FROM analytics_events e WHERE e.visitor_id = analytics_visitors.visitor_id)`,
    utcDaysAgo(KEEP.analytics)),
    notifications: del('DELETE FROM notifications WHERE created_at < ?', utcDaysAgo(KEEP.notifyLog)),
    user_notifications: del('DELETE FROM user_notifications WHERE (read_at IS NOT NULL AND created_at < ?) OR created_at < ?',
      utcDaysAgo(KEEP.readNotices), utcDaysAgo(KEEP.notices)),
  };
  db.exec('PRAGMA optimize'); // refresh query-planner statistics (cheap; recommended by SQLite to run periodically)
  const summary = Object.entries(removed).filter(([, n]) => n).map(([t, n]) => `${t} ${n}`).join(', ');
  if (summary) console.log(`[cleanup] đã xóa: ${summary}`);
  return removed;
}

// First pass shortly after start (not during it), then every 6 hours
function startCleanup() {
  const every = Number(process.env.CLEANUP_EVERY_MS) || 6 * HOUR;
  const safeRun = () => { try { runCleanup(); } catch (err) { console.error('[cleanup]', err); } };
  setTimeout(safeRun, Number(process.env.CLEANUP_FIRST_MS ?? 30_000)).unref();
  setInterval(safeRun, every).unref();
}

module.exports = { runCleanup, startCleanup, KEEP };
