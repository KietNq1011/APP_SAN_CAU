// Court reviews: only players who actually played on a court (booker or match member) can review it.
module.exports = function mountReviews(app, deps) {
  const { db, fail, requireAuth, requireAdmin, notify, localDate } = deps;
  const clean = (v, max) => String(v ?? '').trim().replace(/\s+\n/g, '\n').slice(0, max);

  // "Nguyễn Văn An" → "An N." (reviews are public, full names are not)
  function shortName(name) {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return 'Người chơi';
    return parts.length === 1 ? parts[0] : `${parts[parts.length - 1]} ${parts[0][0].toUpperCase()}.`;
  }

  // A confirmed booking on this court that has already ended, where the user was the booker or a player
  function hasPlayed(userId, courtId) {
    const now = new Date();
    const hour = now.getHours();
    return !!db.prepare(`
      SELECT 1 FROM bookings b
      LEFT JOIN matches m ON m.booking_id = b.id
      WHERE b.court_id = ? AND b.status = 'confirmed' AND b.purpose = 'play'
        AND (b.date < ? OR (b.date = ? AND b.end_hour <= ?))
        AND (b.user_id = ? OR EXISTS (SELECT 1 FROM match_players mp WHERE mp.match_id = m.id AND mp.user_id = ?))
      LIMIT 1`).get(courtId, localDate(now), localDate(now), hour, userId, userId);
  }

  const summaryOf = (courtId) => {
    const rows = db.prepare('SELECT stars, COUNT(*) AS n FROM court_reviews WHERE court_id = ? AND hidden = 0 GROUP BY stars').all(courtId);
    const dist = [1, 2, 3, 4, 5].map((s) => rows.find((r) => r.stars === s)?.n || 0);
    const count = dist.reduce((a, b) => a + b, 0);
    const avg = count ? Math.round((dist.reduce((a, n, i) => a + n * (i + 1), 0) / count) * 10) / 10 : null;
    return { avg, count, dist };
  };

  app.get('/api/courts/:id/reviews', (req, res) => {
    const courtId = Number(req.params.id);
    if (!db.prepare('SELECT 1 FROM courts WHERE id = ?').get(courtId)) return fail(res, 404, 'Sân không tồn tại');
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 10));
    const items = db.prepare(`
      SELECT r.id, r.stars, r.comment, r.reply, r.created_at, r.updated_at, r.user_id, u.name
      FROM court_reviews r JOIN users u ON u.id = r.user_id
      WHERE r.court_id = ? AND r.hidden = 0 ORDER BY r.updated_at DESC, r.id DESC LIMIT ?`).all(courtId, limit)
      .map(({ name, user_id, ...r }) => ({ ...r, name: shortName(name), mine: user_id === req.user?.id }));
    const mine = req.user ? db.prepare('SELECT id, stars, comment, hidden FROM court_reviews WHERE court_id = ? AND user_id = ?').get(courtId, req.user.id) : null;
    res.json({ ...summaryOf(courtId), items, mine: mine || null, can_review: !!req.user && hasPlayed(req.user.id, courtId) });
  });

  app.post('/api/courts/:id/reviews', requireAuth, (req, res) => {
    const courtId = Number(req.params.id);
    const court = db.prepare('SELECT id, name FROM courts WHERE id = ?').get(courtId);
    if (!court) return fail(res, 404, 'Sân không tồn tại');
    const stars = Number(req.body?.stars);
    if (!Number.isInteger(stars) || stars < 1 || stars > 5) return fail(res, 400, 'Hãy chọn từ 1 đến 5 sao');
    const comment = clean(req.body?.comment, 500);
    if (!hasPlayed(req.user.id, courtId)) return fail(res, 403, 'Bạn cần chơi ở sân này (lượt đặt đã diễn ra) trước khi đánh giá');
    const existed = db.prepare('SELECT id FROM court_reviews WHERE court_id = ? AND user_id = ?').get(courtId, req.user.id);
    db.prepare(`
      INSERT INTO court_reviews (court_id, user_id, stars, comment) VALUES (?, ?, ?, ?)
      ON CONFLICT (court_id, user_id) DO UPDATE SET stars = excluded.stars, comment = excluded.comment, updated_at = CURRENT_TIMESTAMP`)
      .run(courtId, req.user.id, stars, comment);
    res.status(existed ? 200 : 201).json({ ok: true, ...summaryOf(courtId) });
    notify.broadcast({ event: 'review.changed', court_id: courtId });
    if (!existed && stars <= 2) {
      const admins = db.prepare("SELECT id FROM users WHERE role = 'admin'").all().map((r) => r.id);
      notify.notifyUsers(admins, { type: 'review.low', view: 'admin', title: `⚠️ Đánh giá ${stars}★ cho ${court.name}`, body: comment || '(không có nhận xét)' });
    }
  });

  app.delete('/api/courts/:id/reviews/mine', requireAuth, (req, res) => {
    db.prepare('DELETE FROM court_reviews WHERE court_id = ? AND user_id = ?').run(Number(req.params.id), req.user.id);
    res.json({ ok: true });
  });

  // Courts this player has already reviewed (to hide the "review" button)
  app.get('/api/me/reviewed', requireAuth, (req, res) => {
    res.json(db.prepare('SELECT court_id FROM court_reviews WHERE user_id = ?').all(req.user.id).map((r) => r.court_id));
  });

  // ---------- admin ----------
  app.get('/api/admin/reviews', requireAdmin, (req, res) => {
    res.json(db.prepare(`
      SELECT r.id, r.stars, r.comment, r.reply, r.hidden, r.created_at, r.updated_at, c.name AS court, u.name AS user, u.phone
      FROM court_reviews r JOIN courts c ON c.id = r.court_id JOIN users u ON u.id = r.user_id
      ORDER BY r.updated_at DESC, r.id DESC LIMIT 200`).all());
  });

  app.put('/api/admin/reviews/:id', requireAdmin, (req, res) => {
    const r = db.prepare('SELECT * FROM court_reviews WHERE id = ?').get(Number(req.params.id));
    if (!r) return fail(res, 404, 'Không tìm thấy đánh giá');
    const hidden = typeof req.body?.hidden === 'boolean' ? (req.body.hidden ? 1 : 0) : r.hidden;
    const reply = req.body?.reply !== undefined ? clean(req.body.reply, 500) : r.reply;
    db.prepare('UPDATE court_reviews SET hidden = ?, reply = ? WHERE id = ?').run(hidden, reply, r.id);
    if (reply && reply !== r.reply) {
      const court = db.prepare('SELECT name FROM courts WHERE id = ?').get(r.court_id);
      notify.notifyUsers([r.user_id], { type: 'review.reply', view: 'book', title: `💬 ${court.name} đã trả lời đánh giá của bạn`, body: reply });
    }
    res.json({ ok: true });
    notify.broadcast({ event: 'review.changed', court_id: r.court_id });
  });

  // ---------- "how was the court?" nudge, once per booking, shortly after it ends ----------
  function promptReviews() {
    const now = new Date();
    const rows = db.prepare(`
      SELECT b.id, b.user_id, b.court_id, b.date, b.end_hour, c.name AS court FROM bookings b JOIN courts c ON c.id = b.court_id
      WHERE b.review_prompted_at IS NULL AND b.status = 'confirmed' AND b.purpose = 'play'
        AND b.date BETWEEN local_date(-1) AND local_date(0)`).all();
    for (const b of rows) {
      if (new Date(`${b.date}T${String(b.end_hour).padStart(2, '0')}:00:00`) > now) continue;
      db.prepare('UPDATE bookings SET review_prompted_at = CURRENT_TIMESTAMP WHERE id = ?').run(b.id);
      if (db.prepare('SELECT 1 FROM court_reviews WHERE court_id = ? AND user_id = ?').get(b.court_id, b.user_id)) continue;
      // one nudge per court per player is enough
      if (db.prepare('SELECT 1 FROM bookings WHERE user_id = ? AND court_id = ? AND id <> ? AND review_prompted_at IS NOT NULL').get(b.user_id, b.court_id, b.id)) continue;
      notify.notifyUsers([b.user_id], { type: 'review.prompt', view: 'mine', title: `⭐ Bạn thấy ${b.court} thế nào?`, body: 'Đánh giá vài giây để giúp người chơi khác chọn sân.' });
    }
  }
  setInterval(promptReviews, Number(process.env.RATE_PROMPT_MS || 60_000)).unref();

  return { summaryOf };
};
