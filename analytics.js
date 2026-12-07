// Visit analytics: anonymous visitor id (random, kept in the browser), first-touch source from
// UTM tags or the referring site, and a booking funnel. No IP address or fingerprint is stored.
module.exports = function mountAnalytics(app, { db, fail, requireAdmin, localDate }) {
  const VID = /^[A-Za-z0-9]{16,40}$/;
  const CLIENT_TYPES = new Set(['pageview', 'view_court', 'start_booking', 'share']);
  const DAILY_CAP = 500; // events per visitor per day, against runaway scripts
  const clean = (v, max = 40) => String(v ?? '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, max);

  // referrer host → a readable source name
  function sourceFrom(utm, referrer, ownHost) {
    if (clean(utm)) return clean(utm);
    let host = '';
    try { host = new URL(referrer).hostname.replace(/^(www|m|l|lm)\./, ''); } catch { return 'direct'; }
    if (!host || host === ownHost) return 'direct';
    if (/(^|\.)(facebook\.com|fb\.com|fb\.me|messenger\.com)$/.test(host)) return 'facebook';
    if (/(^|\.)zalo\.(me|vn)$|zaloapp\.com$/.test(host)) return 'zalo';
    if (/(^|\.)google\./.test(host)) return 'google';
    if (/(^|\.)(tiktok\.com|instagram\.com|youtube\.com|bing\.com|coccoc\.com)$/.test(host)) return host.split('.').slice(-2)[0];
    return clean(host, 60);
  }
  const deviceOf = (ua = '') => (/Mobi|Android|iPhone|iPad/i.test(ua) ? 'mobile' : 'desktop');

  const insertVisitor = db.prepare(`INSERT OR IGNORE INTO analytics_visitors (visitor_id, source, medium, campaign, device) VALUES (?, ?, ?, ?, ?)`);
  const insertEvent = db.prepare('INSERT INTO analytics_events (visitor_id, user_id, type, ref_id, day) VALUES (?, ?, ?, ?, ?)');

  function record(req, type, refId = null, vidOverride) {
    const vid = vidOverride || req.get('x-visitor');
    if (!VID.test(vid || '')) return;
    const day = localDate();
    if (db.prepare('SELECT COUNT(*) AS n FROM analytics_events WHERE visitor_id = ? AND day = ?').get(vid, day).n >= DAILY_CAP) return;
    insertVisitor.run(vid, 'direct', '', '', deviceOf(req.get('user-agent')));
    insertEvent.run(vid, req.user?.id ?? null, type, Number.isInteger(refId) ? refId : null, day);
    if (req.user) db.prepare('UPDATE analytics_visitors SET user_id = ? WHERE visitor_id = ? AND user_id IS NULL').run(req.user.id, vid);
  }

  // Browser beacon. Body: { vid, type, ref_id?, first?: { utm_source, utm_medium, utm_campaign, referrer } }
  app.post('/api/track', (req, res) => {
    const b = req.body || {};
    if (!VID.test(b.vid || '') || !CLIENT_TYPES.has(b.type)) return res.status(204).end();
    if (b.first) {
      insertVisitor.run(b.vid, sourceFrom(b.first.utm_source, b.first.referrer, req.hostname), clean(b.first.utm_medium), clean(b.first.utm_campaign, 60), deviceOf(req.get('user-agent')));
    }
    record(req, b.type, Number(b.ref_id) || null, b.vid);
    res.status(204).end();
  });

  // ---------- admin report ----------
  const addDays = (iso, n) => { const d = new Date(`${iso}T00:00:00`); d.setDate(d.getDate() + n); return localDate(d); };

  function totals(from, to) {
    const q = (sql) => db.prepare(sql).get(from, to).n;
    const visitors = q("SELECT COUNT(DISTINCT visitor_id) AS n FROM analytics_events WHERE day BETWEEN ? AND ? AND type = 'pageview'");
    const bookers = q("SELECT COUNT(DISTINCT visitor_id) AS n FROM analytics_events WHERE day BETWEEN ? AND ? AND type = 'booking'");
    return {
      visitors,
      new_visitors: q("SELECT COUNT(*) AS n FROM analytics_visitors WHERE local_day(first_seen) BETWEEN ? AND ?"),
      pageviews: q("SELECT COUNT(*) AS n FROM analytics_events WHERE day BETWEEN ? AND ? AND type = 'pageview'"),
      signups: q("SELECT COUNT(*) AS n FROM analytics_events WHERE day BETWEEN ? AND ? AND type = 'signup'"),
      bookings: q("SELECT COUNT(*) AS n FROM analytics_events WHERE day BETWEEN ? AND ? AND type = 'booking'"),
      conversion: visitors ? Math.round((bookers / visitors) * 1000) / 10 : 0, // % of visitors who booked
    };
  }

  app.get('/api/admin/analytics', requireAdmin, (req, res) => {
    const days = [7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
    const to = localDate();
    const from = addDays(to, -(days - 1));
    const prev = totals(addDays(from, -days), addDays(from, -1));

    const byDay = new Map(db.prepare(`
      SELECT day, COUNT(DISTINCT CASE WHEN type = 'pageview' THEN visitor_id END) AS visitors, SUM(type = 'booking') AS bookings
      FROM analytics_events WHERE day BETWEEN ? AND ? GROUP BY day`).all(from, to).map((r) => [r.day, r]));
    const daily = Array.from({ length: days }, (_, i) => {
      const day = addDays(from, i);
      return { day, visitors: byDay.get(day)?.visitors || 0, bookings: byDay.get(day)?.bookings || 0 };
    });

    const reached = (types) => db.prepare(`SELECT COUNT(DISTINCT visitor_id) AS n FROM analytics_events WHERE day BETWEEN ? AND ? AND type IN (${types.map(() => '?').join(',')})`).get(from, to, ...types).n;
    const funnel = [
      { step: 'Vào trang', n: reached(['pageview']) },
      { step: 'Xem / chọn sân', n: reached(['view_court', 'start_booking', 'booking']) },
      { step: 'Mở hộp đặt sân', n: reached(['start_booking', 'booking']) },
      { step: 'Đặt sân thành công', n: reached(['booking']) },
    ];

    const sources = db.prepare(`
      SELECT v.source, v.medium, v.campaign,
             COUNT(DISTINCT e.visitor_id) AS visitors,
             COUNT(DISTINCT CASE WHEN e.type = 'signup' THEN e.visitor_id END) AS signups,
             COUNT(DISTINCT CASE WHEN e.type = 'booking' THEN e.visitor_id END) AS bookers
      FROM analytics_events e JOIN analytics_visitors v ON v.visitor_id = e.visitor_id
      WHERE e.day BETWEEN ? AND ? GROUP BY v.source, v.campaign ORDER BY visitors DESC LIMIT 12`).all(from, to);

    const devices = db.prepare(`
      SELECT v.device, COUNT(DISTINCT e.visitor_id) AS visitors FROM analytics_events e JOIN analytics_visitors v ON v.visitor_id = e.visitor_id
      WHERE e.day BETWEEN ? AND ? GROUP BY v.device`).all(from, to);

    const courts = db.prepare(`
      SELECT c.id, c.name, COUNT(DISTINCT CASE WHEN e.type IN ('view_court', 'start_booking') THEN e.visitor_id END) AS viewers,
             SUM(e.type = 'booking') AS bookings
      FROM analytics_events e JOIN courts c ON c.id = e.ref_id
      WHERE e.day BETWEEN ? AND ? AND e.type IN ('view_court', 'start_booking', 'booking') GROUP BY c.id ORDER BY viewers DESC`).all(from, to);

    res.json({ days, from, to, totals: totals(from, to), prev, daily, funnel, sources, devices, courts });
  });

  return { record };
};
