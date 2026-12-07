const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const db = new DatabaseSync(process.env.DB_PATH || path.join(__dirname, 'data.db'));

// App-local dates for SQL (SQLite's own 'localtime' follows the host OS, not process.env.TZ)
const isoLocal = (d) => new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
// local_date(n) = today + n days, as YYYY-MM-DD
db.function('local_date', (n) => isoLocal(new Date(Date.now() + Number(n || 0) * 86_400_000)));
// local_day('YYYY-MM-DD HH:MM:SS' stored in UTC by CURRENT_TIMESTAMP) → local YYYY-MM-DD
db.function('local_day', (ts) => (ts ? isoLocal(new Date(String(ts).replace(' ', 'T') + 'Z')) : null));

// Wait (instead of failing with "database is locked") while another process holds the file,
// e.g. the previous server instance during a `node --watch` restart
db.exec('PRAGMA busy_timeout = 5000');

db.exec(`
  PRAGMA foreign_keys = ON;
  PRAGMA journal_mode = WAL;

  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY,
    name          TEXT NOT NULL,
    email         TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    level         TEXT NOT NULL DEFAULT 'beginner',
    role          TEXT NOT NULL DEFAULT 'user',
    created_at    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS courts (
    id     INTEGER PRIMARY KEY,
    name   TEXT NOT NULL,
    price  INTEGER NOT NULL,
    active INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS bookings (
    id         INTEGER PRIMARY KEY AUTOINCREMENT, -- ids are never reused (see bookingsAutoincrement)
    court_id   INTEGER NOT NULL REFERENCES courts(id),
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    date       TEXT NOT NULL,
    start_hour INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (court_id, date, start_hour)
  );

  CREATE TABLE IF NOT EXISTS matches (
    id         INTEGER PRIMARY KEY,
    booking_id INTEGER NOT NULL UNIQUE REFERENCES bookings(id) ON DELETE CASCADE,
    host_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    type       TEXT NOT NULL CHECK (type IN ('single', 'double')),
    level      TEXT NOT NULL,
    note       TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS match_players (
    match_id  INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
    user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    joined_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (match_id, user_id)
  );

  CREATE INDEX IF NOT EXISTS idx_bookings_date ON bookings(date);
`);

// Migration: phone column for databases created before it existed
if (!db.prepare('PRAGMA table_info(users)').all().some((c) => c.name === 'phone')) {
  db.exec('ALTER TABLE users ADD COLUMN phone TEXT');
}
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone ON users(phone)');

// Migration: price actually charged, captured at booking time (NULL for old rows → fall back to court price)
if (!db.prepare('PRAGMA table_info(bookings)').all().some((c) => c.name === 'price')) {
  db.exec('ALTER TABLE bookings ADD COLUMN price INTEGER');
}

// Migration: a booking covers [start_hour, end_hour) so several consecutive hours are one booking
if (!db.prepare('PRAGMA table_info(bookings)').all().some((c) => c.name === 'end_hour')) {
  db.exec('ALTER TABLE bookings ADD COLUMN end_hour INTEGER');
}
db.exec('UPDATE bookings SET end_hour = start_hour + 1 WHERE end_hour IS NULL');

// Migration: per-court opening hours (close_hour is exclusive, max 24)
const courtCols = db.prepare('PRAGMA table_info(courts)').all().map((c) => c.name);
if (!courtCols.includes('open_hour')) db.exec('ALTER TABLE courts ADD COLUMN open_hour INTEGER NOT NULL DEFAULT 6');
if (!courtCols.includes('close_hour')) db.exec('ALTER TABLE courts ADD COLUMN close_hour INTEGER NOT NULL DEFAULT 22');
// Migration: public court info shown to players (photos live in court_photos)
if (!courtCols.includes('description')) db.exec("ALTER TABLE courts ADD COLUMN description TEXT NOT NULL DEFAULT ''");
if (!courtCols.includes('address')) db.exec("ALTER TABLE courts ADD COLUMN address TEXT NOT NULL DEFAULT ''");
if (!courtCols.includes('map_url')) db.exec("ALTER TABLE courts ADD COLUMN map_url TEXT NOT NULL DEFAULT ''");
if (!courtCols.includes('amenities')) db.exec("ALTER TABLE courts ADD COLUMN amenities TEXT NOT NULL DEFAULT '[]'"); // JSON array of keys
// Area players search by (free text: people still say "Quận 7" even after administrative changes)
if (!courtCols.includes('district')) db.exec("ALTER TABLE courts ADD COLUMN district TEXT NOT NULL DEFAULT ''");
if (!courtCols.includes('city')) db.exec("ALTER TABLE courts ADD COLUMN city TEXT NOT NULL DEFAULT ''");
// Coordinates for "near me" (distance is computed in the player's browser)
if (!courtCols.includes('lat')) db.exec('ALTER TABLE courts ADD COLUMN lat REAL');
if (!courtCols.includes('lng')) db.exec('ALTER TABLE courts ADD COLUMN lng REAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS court_photos (
    id         INTEGER PRIMARY KEY,
    court_id   INTEGER NOT NULL REFERENCES courts(id) ON DELETE CASCADE,
    filename   TEXT NOT NULL,
    mime       TEXT NOT NULL,
    size       INTEGER NOT NULL,
    sort       INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_court_photos_court ON court_photos(court_id, sort, id);
`);

// Migration: per-court notification targets (in addition to the global ones in settings)
if (!courtCols.includes('telegram_chat_id')) db.exec('ALTER TABLE courts ADD COLUMN telegram_chat_id TEXT');
if (!courtCols.includes('webhook_url')) db.exec('ALTER TABLE courts ADD COLUMN webhook_url TEXT');

// Migration: remember which bookings already got their "starting soon" reminder
if (!db.prepare('PRAGMA table_info(bookings)').all().some((c) => c.name === 'reminded_at')) {
  db.exec('ALTER TABLE bookings ADD COLUMN reminded_at TEXT');
}

// Migration: payment state per booking, prompt-to-rate marker, terms consent
{
  const bookingCols = db.prepare('PRAGMA table_info(bookings)').all().map((c) => c.name);
  // 'confirmed' = slot is the customer's; 'pending' = held while waiting for online payment
  if (!bookingCols.includes('status')) db.exec("ALTER TABLE bookings ADD COLUMN status TEXT NOT NULL DEFAULT 'confirmed'");
  if (!bookingCols.includes('hold_until')) db.exec('ALTER TABLE bookings ADD COLUMN hold_until INTEGER');
  if (!bookingCols.includes('deposit')) db.exec('ALTER TABLE bookings ADD COLUMN deposit INTEGER NOT NULL DEFAULT 0');
  if (!bookingCols.includes('paid_amount')) db.exec('ALTER TABLE bookings ADD COLUMN paid_amount INTEGER NOT NULL DEFAULT 0');
  if (!bookingCols.includes('rate_prompted_at')) db.exec('ALTER TABLE bookings ADD COLUMN rate_prompted_at TEXT');
  const userCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!userCols.includes('terms_accepted_at')) db.exec('ALTER TABLE users ADD COLUMN terms_accepted_at TEXT');
  if (!userCols.includes('phone_verified_at')) db.exec('ALTER TABLE users ADD COLUMN phone_verified_at TEXT');
  // set = account locked by an admin (cannot sign in)
  if (!userCols.includes('disabled_at')) db.exec('ALTER TABLE users ADD COLUMN disabled_at TEXT');
}

db.exec(`
  -- players rate each other after a match (1–5), used to show a real skill level
  CREATE TABLE IF NOT EXISTS ratings (
    id         INTEGER PRIMARY KEY,
    match_id   INTEGER NOT NULL,
    rater_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    ratee_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    score      INTEGER NOT NULL CHECK (score BETWEEN 1 AND 5),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (match_id, rater_id, ratee_id)
  );
  CREATE INDEX IF NOT EXISTS idx_ratings_ratee ON ratings(ratee_id);

  -- online payments (VNPay); booking_id is not a FK so the record survives a cancelled booking
  CREATE TABLE IF NOT EXISTS payments (
    id          INTEGER PRIMARY KEY,
    booking_id  INTEGER NOT NULL,
    provider    TEXT NOT NULL,
    txn_ref     TEXT NOT NULL UNIQUE,
    amount      INTEGER NOT NULL,
    status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'failed')),
    provider_txn TEXT,
    bank_code   TEXT,
    response    TEXT,
    created_at  TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    paid_at     TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_payments_booking ON payments(booking_id);
`);

// ---------- coaching: teachers, students (children of a parent account), courses, lessons ----------
{
  const bookingCols = db.prepare('PRAGMA table_info(bookings)').all().map((c) => c.name);
  // 'play' = normal booking; 'class' = court held for a lesson (managed from the teaching pages)
  if (!bookingCols.includes('purpose')) db.exec("ALTER TABLE bookings ADD COLUMN purpose TEXT NOT NULL DEFAULT 'play'");
  if (!bookingCols.includes('session_id')) db.exec('ALTER TABLE bookings ADD COLUMN session_id INTEGER');
  if (!bookingCols.includes('label')) db.exec('ALTER TABLE bookings ADD COLUMN label TEXT');
  const payCols = db.prepare('PRAGMA table_info(payments)').all().map((c) => c.name);
  if (!payCols.includes('enrollment_id')) db.exec('ALTER TABLE payments ADD COLUMN enrollment_id INTEGER');
}
db.exec(`
  CREATE TABLE IF NOT EXISTS teacher_profiles (
    user_id      INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    bio          TEXT NOT NULL,
    experience   TEXT NOT NULL DEFAULT '',
    achievements TEXT NOT NULL DEFAULT '',
    status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'suspended')),
    admin_note   TEXT,
    created_at   TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    reviewed_at  TEXT
  );

  CREATE TABLE IF NOT EXISTS students (
    id         INTEGER PRIMARY KEY,
    parent_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    birth_year INTEGER,
    level      TEXT NOT NULL DEFAULT 'beginner',
    note       TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_students_parent ON students(parent_id);

  -- a course = fixed weekly schedule with N sessions
  CREATE TABLE IF NOT EXISTS courses (
    id          INTEGER PRIMARY KEY,
    teacher_id  INTEGER NOT NULL REFERENCES users(id),
    title       TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    level       TEXT NOT NULL,
    court_id    INTEGER NOT NULL REFERENCES courts(id),
    weekdays    TEXT NOT NULL,              -- e.g. "2,4" (JS getDay: 0 = CN)
    start_hour  INTEGER NOT NULL,
    end_hour    INTEGER NOT NULL,
    capacity    INTEGER NOT NULL,
    fee         INTEGER NOT NULL,           -- whole course
    status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'cancelled')),
    created_at  TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  -- every lesson; course lessons have course_id, 1-1 lessons carry their own capacity/fee
  CREATE TABLE IF NOT EXISTS class_sessions (
    id          INTEGER PRIMARY KEY,
    course_id   INTEGER REFERENCES courses(id),
    teacher_id  INTEGER NOT NULL REFERENCES users(id),
    court_id    INTEGER NOT NULL REFERENCES courts(id),
    date        TEXT NOT NULL,
    start_hour  INTEGER NOT NULL,
    end_hour    INTEGER NOT NULL,
    kind        TEXT NOT NULL CHECK (kind IN ('course', 'private')),
    title       TEXT,
    level       TEXT,
    note        TEXT NOT NULL DEFAULT '',
    capacity    INTEGER,
    fee         INTEGER,
    status      TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'cancelled')),
    reminded_at TEXT,
    created_at  TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_course ON class_sessions(course_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_date ON class_sessions(date);

  -- a student in a course, or in a single 1-1 lesson
  CREATE TABLE IF NOT EXISTS enrollments (
    id          INTEGER PRIMARY KEY,
    course_id   INTEGER REFERENCES courses(id),
    session_id  INTEGER REFERENCES class_sessions(id),
    student_id  INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    parent_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status      TEXT NOT NULL CHECK (status IN ('pending_payment', 'active', 'cancelled')),
    fee         INTEGER NOT NULL,
    paid_amount INTEGER NOT NULL DEFAULT 0,
    hold_until  INTEGER,
    created_at  TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_enroll_course ON enrollments(course_id);
  CREATE INDEX IF NOT EXISTS idx_enroll_session ON enrollments(session_id);
  CREATE INDEX IF NOT EXISTS idx_enroll_student ON enrollments(student_id);

  CREATE TABLE IF NOT EXISTS attendance (
    session_id INTEGER NOT NULL REFERENCES class_sessions(id),
    student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    status     TEXT NOT NULL CHECK (status IN ('present', 'absent', 'excused')),
    marked_at  TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (session_id, student_id)
  );

  -- certificates / proof photos uploaded by a teacher; files live in UPLOAD_DIR, not in public/
  CREATE TABLE IF NOT EXISTS teacher_documents (
    id          INTEGER PRIMARY KEY,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title       TEXT NOT NULL,
    kind        TEXT NOT NULL CHECK (kind IN ('certificate', 'achievement', 'other')),
    filename    TEXT NOT NULL,
    mime        TEXT NOT NULL,
    size        INTEGER NOT NULL,
    status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'verified', 'rejected')),
    is_public   INTEGER NOT NULL DEFAULT 1,
    admin_note  TEXT,
    created_at  TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    reviewed_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_teacher_docs_user ON teacher_documents(user_id);

  CREATE TABLE IF NOT EXISTS progress_notes (
    id         INTEGER PRIMARY KEY,
    student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    teacher_id INTEGER NOT NULL REFERENCES users(id),
    course_id  INTEGER,
    session_id INTEGER,
    comment    TEXT NOT NULL,
    skills     TEXT NOT NULL DEFAULT '{}', -- JSON {grip, footwork, serve, clear, smash, net}: 1–5
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_notes_student ON progress_notes(student_id);
`);

// ---------- growth: vouchers, referrals, weekly series ----------
{
  const cols = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
  const b = cols('bookings');
  if (!b.includes('series_id')) db.exec('ALTER TABLE bookings ADD COLUMN series_id INTEGER');
  if (!b.includes('discount')) db.exec('ALTER TABLE bookings ADD COLUMN discount INTEGER NOT NULL DEFAULT 0');
  if (!b.includes('voucher_code')) db.exec('ALTER TABLE bookings ADD COLUMN voucher_code TEXT');
  if (!cols('payments').includes('series_id')) db.exec('ALTER TABLE payments ADD COLUMN series_id INTEGER');
  const u = cols('users');
  if (!u.includes('ref_code')) db.exec('ALTER TABLE users ADD COLUMN ref_code TEXT');
  if (!u.includes('referred_by')) db.exec('ALTER TABLE users ADD COLUMN referred_by INTEGER');
  if (!cols('enrollments').includes('discount')) db.exec('ALTER TABLE enrollments ADD COLUMN discount INTEGER NOT NULL DEFAULT 0');
}
db.exec(`
  CREATE UNIQUE INDEX IF NOT EXISTS idx_users_ref_code ON users(ref_code);

  CREATE TABLE IF NOT EXISTS vouchers (
    id                 INTEGER PRIMARY KEY,
    code               TEXT NOT NULL UNIQUE,          -- stored upper-case
    description        TEXT NOT NULL DEFAULT '',
    type               TEXT NOT NULL CHECK (type IN ('percent', 'fixed')),
    value              INTEGER NOT NULL,              -- % or VND
    max_discount       INTEGER NOT NULL DEFAULT 0,    -- cap for percent, 0 = no cap
    min_amount         INTEGER NOT NULL DEFAULT 0,
    applies_to         TEXT NOT NULL DEFAULT 'booking' CHECK (applies_to IN ('booking', 'course', 'all')),
    first_booking_only INTEGER NOT NULL DEFAULT 0,
    valid_from         TEXT,                          -- YYYY-MM-DD, inclusive
    valid_to           TEXT,
    usage_limit        INTEGER NOT NULL DEFAULT 0,    -- total uses, 0 = unlimited
    per_user_limit     INTEGER NOT NULL DEFAULT 1,
    owner_id           INTEGER REFERENCES users(id) ON DELETE CASCADE, -- personal voucher (referral rewards)
    listed             INTEGER NOT NULL DEFAULT 0,    -- shown to everyone as an available offer
    active             INTEGER NOT NULL DEFAULT 1,
    source             TEXT NOT NULL DEFAULT 'admin', -- admin | referral_friend | referral_reward
    created_at         TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS voucher_redemptions (
    id            INTEGER PRIMARY KEY,
    voucher_id    INTEGER NOT NULL REFERENCES vouchers(id) ON DELETE CASCADE,
    user_id       INTEGER NOT NULL,
    booking_id    INTEGER,
    series_id     INTEGER,
    enrollment_id INTEGER,
    amount        INTEGER NOT NULL,
    created_at    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_redemptions_voucher ON voucher_redemptions(voucher_id, user_id);

  CREATE TABLE IF NOT EXISTS referrals (
    id          INTEGER PRIMARY KEY,
    referrer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    friend_id   INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
    status      TEXT NOT NULL DEFAULT 'joined' CHECK (status IN ('joined', 'rewarded')),
    created_at  TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    rewarded_at TEXT
  );

  -- a weekly repeat booked in one go (one row in bookings per week)
  CREATE TABLE IF NOT EXISTS booking_series (
    id         INTEGER PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    court_id   INTEGER NOT NULL,
    start_hour INTEGER NOT NULL,
    end_hour   INTEGER NOT NULL,
    weeks      INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  -- one review per player per court (editing replaces it); only players who actually played there
  CREATE TABLE IF NOT EXISTS court_reviews (
    id         INTEGER PRIMARY KEY,
    court_id   INTEGER NOT NULL REFERENCES courts(id) ON DELETE CASCADE,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    stars      INTEGER NOT NULL CHECK (stars BETWEEN 1 AND 5),
    comment    TEXT NOT NULL DEFAULT '',
    hidden     INTEGER NOT NULL DEFAULT 0,
    reply      TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (court_id, user_id)
  );
`);
// Web Push: one row per browser/device that allowed notifications
db.exec(`
  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id         INTEGER PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    endpoint   TEXT NOT NULL UNIQUE,
    p256dh     TEXT NOT NULL,
    auth       TEXT NOT NULL,
    user_agent TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_ok_at TEXT,
    last_error TEXT
  );
`);

// Visit analytics: an anonymous random visitor id from the browser, no IP address stored
db.exec(`
  CREATE TABLE IF NOT EXISTS analytics_visitors (
    visitor_id TEXT PRIMARY KEY,
    first_seen TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    source     TEXT NOT NULL DEFAULT 'direct', -- first touch: utm_source, referring site or "direct"
    medium     TEXT NOT NULL DEFAULT '',
    campaign   TEXT NOT NULL DEFAULT '',
    device     TEXT NOT NULL DEFAULT '',
    user_id    INTEGER
  );
  CREATE TABLE IF NOT EXISTS analytics_events (
    id         INTEGER PRIMARY KEY,
    visitor_id TEXT NOT NULL,
    user_id    INTEGER,
    type       TEXT NOT NULL, -- pageview | view_court | start_booking | share | signup | booking | enroll
    ref_id     INTEGER,
    day        TEXT NOT NULL, -- local date, for grouping
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_events_day ON analytics_events(day, type);
  CREATE INDEX IF NOT EXISTS idx_events_visitor ON analytics_events(visitor_id);
`);

if (!db.prepare('PRAGMA table_info(bookings)').all().some((c) => c.name === 'review_prompted_at')) {
  db.exec('ALTER TABLE bookings ADD COLUMN review_prompted_at TEXT');
}

// In-app notifications for players (bell icon), and one-time codes for phone verification
db.exec(`
  CREATE TABLE IF NOT EXISTS user_notifications (
    id         INTEGER PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    type       TEXT NOT NULL,
    title      TEXT NOT NULL,
    body       TEXT NOT NULL DEFAULT '',
    view       TEXT,
    read_at    TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_user_notifications_user ON user_notifications(user_id, id);

  CREATE TABLE IF NOT EXISTS otp_codes (
    id         INTEGER PRIMARY KEY,
    phone      TEXT NOT NULL,
    purpose    TEXT NOT NULL,
    code_hash  TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    attempts   INTEGER NOT NULL DEFAULT 0,
    used_at    INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_otp_phone ON otp_codes(phone, purpose, id);
`);

// Outgoing notifications (Telegram / webhook), kept for retries and the admin log
db.exec(`
  CREATE TABLE IF NOT EXISTS notifications (
    id         INTEGER PRIMARY KEY,
    event      TEXT NOT NULL,
    channel    TEXT NOT NULL CHECK (channel IN ('telegram', 'webhook')),
    target     TEXT NOT NULL,
    scope      TEXT NOT NULL,
    payload    TEXT NOT NULL,
    status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
    attempts   INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    sent_at    TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_notifications_status ON notifications(status);
`);

// Price table per court, synced from the admin's Google Sheet.
// Hours without a matching row fall back to courts.price.
db.exec(`
  CREATE TABLE IF NOT EXISTS court_prices (
    id         INTEGER PRIMARY KEY,
    court_id   INTEGER NOT NULL REFERENCES courts(id) ON DELETE CASCADE,
    days       TEXT NOT NULL CHECK (days IN ('all', 'weekday', 'weekend')),
    start_hour INTEGER NOT NULL,
    end_hour   INTEGER NOT NULL,
    price      INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_court_prices_court ON court_prices(court_id);

  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT
  );
`);

// VNPay reference(s) that paid a booking, recorded when the payment settles. Booking ids can be
// handed out again after a delete, so payments.booking_id alone cannot say which booking was paid.
if (!db.prepare('PRAGMA table_info(bookings)').all().some((c) => c.name === 'paid_txn')) {
  db.exec('ALTER TABLE bookings ADD COLUMN paid_txn TEXT');
}

// Every cancelled booking (the bookings row itself is deleted), so money already paid online
// is never lost track of: refund_status 'pending' = an admin still has to give it back.
db.exec(`
  CREATE TABLE IF NOT EXISTS booking_cancellations (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    booking_id    INTEGER NOT NULL,
    series_id     INTEGER,
    court_id      INTEGER NOT NULL,
    user_id       INTEGER NOT NULL,              -- customer who had booked
    date          TEXT NOT NULL,
    start_hour    INTEGER NOT NULL,
    end_hour      INTEGER NOT NULL,
    price         INTEGER NOT NULL,
    paid_amount   INTEGER NOT NULL DEFAULT 0,
    txn_refs      TEXT,                          -- VNPay references of the payments that covered it
    cancelled_by  INTEGER NOT NULL,              -- user id (customer or admin)
    by_admin      INTEGER NOT NULL DEFAULT 0,
    refund_status TEXT NOT NULL DEFAULT 'none' CHECK (refund_status IN ('none', 'pending', 'done')),
    refund_note   TEXT,
    refunded_by   INTEGER,
    refunded_at   TEXT,
    booked_at     TEXT,
    created_at    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_cancellations_refund ON booking_cancellations(refund_status, id);
`);

const getSetting = (key) => db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? null;
const setSetting = (key, value) =>
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  const expected = Buffer.from(hash, 'hex');
  const actual = crypto.scryptSync(password, salt, 64);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function tx(fn) {
  db.exec('BEGIN IMMEDIATE'); // take the write lock up front so overlap checks can't race
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// Bookings get ids that are never handed out again (AUTOINCREMENT). Without it SQLite reuses the id of
// a deleted highest-id booking, while payments.booking_id (kept after a cancel or an expired hold) still
// holds it: a late VNPay success would then confirm someone else's booking with this customer's money.
// Databases created before this: rebuild the table once (SQLite's documented way to change a table).
function bookingsAutoincrement() {
  // match the column definition itself, not the word anywhere (a comment in the CREATE text mentions it)
  const AUTOINC = /\bid\s+INTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT\b/i;
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bookings'").get();
  if (AUTOINC.test(table.sql)) return;
  const createNew = table.sql
    .replace(/^CREATE TABLE\s+"?bookings"?/i, 'CREATE TABLE bookings_new')
    .replace(/\bid\s+INTEGER\s+PRIMARY\s+KEY\b/i, 'id INTEGER PRIMARY KEY AUTOINCREMENT');
  if (!createNew.startsWith('CREATE TABLE bookings_new') || !AUTOINC.test(createNew)) {
    throw new Error('Không nâng cấp được bảng bookings: cấu trúc bảng không như mong đợi');
  }
  const extras = db.prepare("SELECT sql FROM sqlite_master WHERE type IN ('index', 'trigger') AND tbl_name = 'bookings' AND sql IS NOT NULL").all().map((r) => r.sql);
  const cols = db.prepare('PRAGMA table_info(bookings)').all().map((c) => `"${c.name}"`).join(', ');
  // every place a booking id is remembered, so a new booking never takes an id seen before
  const refs = [['bookings', 'id'], ['payments', 'booking_id'], ['voucher_redemptions', 'booking_id'], ['booking_cancellations', 'booking_id']]
    .filter(([t]) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t));
  const fkProblems = () => db.prepare('PRAGMA foreign_key_check').all().length;
  const before = fkProblems();
  db.exec('PRAGMA foreign_keys = OFF'); // outside the transaction; stops DROP TABLE from deleting matches
  try {
    tx(() => {
      const high = Math.max(0, ...refs.map(([t, c]) => db.prepare(`SELECT MAX(${c}) AS m FROM ${t}`).get().m || 0));
      db.exec(createNew);
      db.exec(`INSERT INTO bookings_new (${cols}) SELECT ${cols} FROM bookings`);
      db.exec('DROP TABLE bookings');
      db.exec('ALTER TABLE bookings_new RENAME TO bookings');
      for (const sql of extras) db.exec(sql);
      db.prepare("DELETE FROM sqlite_sequence WHERE name IN ('bookings', 'bookings_new')").run();
      db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('bookings', ?)").run(high);
      if (fkProblems() > before) throw new Error('Nâng cấp bảng bookings làm hỏng liên kết dữ liệu — đã hoàn tác');
    });
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
  console.log('[db] bảng bookings đã chuyển sang ID không dùng lại (AUTOINCREMENT)');
}
bookingsAutoincrement();

// Seed data
if (!db.prepare('SELECT 1 FROM courts LIMIT 1').get()) {
  const insert = db.prepare('INSERT INTO courts (name, price) VALUES (?, ?)');
  [['Sân 1', 80000], ['Sân 2', 80000], ['Sân 3', 100000], ['Sân 4 (VIP)', 150000]]
    .forEach(([name, price]) => insert.run(name, price));
}

if (!db.prepare('SELECT 1 FROM court_prices LIMIT 1').get() && !getSetting('sheet_synced_at')) {
  // Sample price table until the admin syncs a real Google Sheet
  const insert = db.prepare('INSERT INTO court_prices (court_id, days, start_hour, end_hour, price) VALUES (?, ?, ?, ?, ?)');
  for (const c of db.prepare('SELECT id, price, open_hour, close_hour FROM courts').all()) {
    const peak = Math.min(Math.max(17, c.open_hour), c.close_hour);
    if (peak > c.open_hour) {
      insert.run(c.id, 'weekday', c.open_hour, peak, c.price);
      insert.run(c.id, 'weekend', c.open_hour, peak, c.price + 10000);
    }
    if (peak < c.close_hour) {
      insert.run(c.id, 'weekday', peak, c.close_hour, c.price + 20000);
      insert.run(c.id, 'weekend', peak, c.close_hour, c.price + 30000);
    }
  }
}

if (!db.prepare("SELECT 1 FROM users WHERE role = 'admin' LIMIT 1").get()) {
  const email = process.env.ADMIN_EMAIL || 'admin@sancau.local';
  const password = process.env.ADMIN_PASSWORD || (process.env.NODE_ENV === 'production' ? '' : 'admin123');
  // a live site must never start with the well-known default password
  if (!password) throw new Error('Chạy production cần biến ADMIN_PASSWORD cho tài khoản quản trị đầu tiên');
  db.prepare("INSERT INTO users (name, email, password_hash, level, role) VALUES (?, ?, ?, 'advanced', 'admin')")
    .run('Quản trị viên', email, hashPassword(password));
  // the real password is never written to logs (Cloud Run keeps them)
  console.log(process.env.ADMIN_PASSWORD
    ? `[seed] Admin account: ${email} (mật khẩu lấy từ ADMIN_PASSWORD)`
    : `[seed] Admin account: ${email} / ${password}  (chỉ dùng khi chạy thử trên máy)`);
}

// expired sessions are removed by cleanup.js (shortly after start, then every 6 hours)

module.exports = { db, hashPassword, verifyPassword, tx, getSetting, setSetting };
