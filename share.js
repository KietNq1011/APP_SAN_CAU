// Short share links with link-preview tags (Open Graph), then a redirect into the app:
//   /s/:courtId   → court info       /k/:matchId → open match
//   /c/:courseId  → course           /r/:code    → sign-up with a referral code
// Facebook/Zalo fetch the page and read the og:* tags; people are sent on to the app.
const fs = require('node:fs');
const path = require('node:path');

module.exports = function mountShare(app, { db, getSetting, publicBaseUrl, localDate }) {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pad = (n) => String(n).padStart(2, '0');
  const money = (n) => `${Number(n).toLocaleString('vi-VN')}đ`;
  const siteName = () => getSetting('brand_name') || 'SânCầu';
  const TYPES = { single: 'Kèo đơn', double: 'Kèo đôi' };
  const MAX = { single: 2, double: 4 };
  const LEVELS = { beginner: 'Mới chơi', intermediate: 'Trung bình', advanced: 'Khá / giỏi' };
  const WEEKDAYS = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];
  const dayText = (iso) => { const d = new Date(`${iso}T00:00:00`); return `${WEEKDAYS[d.getDay()]} ${pad(d.getDate())}/${pad(d.getMonth() + 1)}`; };

  function ogTags(req, { title, description, image, url }) {
    const base = publicBaseUrl(req);
    const img = image ? `${base}${image}` : `${base}/og-default.png`;
    return [
      `<meta property="og:type" content="website">`,
      `<meta property="og:site_name" content="${esc(siteName())}">`,
      `<meta property="og:title" content="${esc(title)}">`,
      `<meta property="og:description" content="${esc(description)}">`,
      `<meta property="og:image" content="${esc(img)}">`,
      ...(image ? [] : ['<meta property="og:image:width" content="1200">', '<meta property="og:image:height" content="630">']),
      `<meta property="og:url" content="${esc(base + url)}">`,
      '<meta name="twitter:card" content="summary_large_image">',
      `<meta name="description" content="${esc(description)}">`,
    ].join('\n  ');
  }

  function sharePage(req, res, info, target) {
    // own CSP: this tiny page needs its inline redirect script
    res.set({ 'Cache-Control': 'public, max-age=300', 'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; frame-ancestors 'none'" })
      .type('html').send(`<!doctype html>
<html lang="vi"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(info.title)}</title>
  ${ogTags(req, info)}
  <meta http-equiv="refresh" content="0;url=${esc(target)}">
</head><body style="font-family:system-ui,sans-serif;padding:2rem">
  <p>Đang mở <a href="${esc(target)}">${esc(info.title)}</a>…</p>
  <script>location.replace(${JSON.stringify(target)})</script>
</body></html>`);
  }

  const fallback = (url) => ({ title: `${siteName()} – Đặt sân & ghép kèo cầu lông`, description: 'Xem sân trống, giá theo giờ, ghép kèo theo trình độ.', url });
  const cover = (courtId) => {
    const p = db.prepare('SELECT id FROM court_photos WHERE court_id = ? ORDER BY sort, id LIMIT 1').get(courtId);
    return p ? `/api/court-photos/${p.id}/file` : null;
  };
  const place = (c) => [c.district, c.city].filter(Boolean).join(', ');

  app.get('/s/:id', (req, res) => {
    const id = Number(req.params.id);
    const c = db.prepare('SELECT id, name, price, open_hour, close_hour, address, district, city FROM courts WHERE id = ? AND active = 1').get(id);
    if (!c) return sharePage(req, res, fallback(req.originalUrl), '/');
    const r = db.prepare('SELECT ROUND(AVG(stars), 1) AS avg, COUNT(*) AS n FROM court_reviews WHERE court_id = ? AND hidden = 0').get(id);
    const low = db.prepare('SELECT MIN(price) AS p FROM court_prices WHERE court_id = ?').get(id).p ?? c.price;
    sharePage(req, res, {
      title: `🏸 ${c.name}${place(c) ? ` · ${place(c)}` : ''}`,
      description: [r.n ? `⭐ ${r.avg}/5 (${r.n} đánh giá)` : '', `Từ ${money(low)}/giờ`, `Mở ${pad(c.open_hour)}h–${pad(c.close_hour)}h`, c.address].filter(Boolean).join(' · '),
      image: cover(id), url: req.originalUrl,
    }, `/#court=${id}`);
  });

  app.get('/k/:id', (req, res) => {
    const id = Number(req.params.id);
    const m = db.prepare(`
      SELECT m.id, m.type, m.level, m.note, b.date, b.start_hour, b.end_hour, b.status, COALESCE(b.price, c.price) AS price,
             c.id AS court_id, c.name AS court, c.district, c.city, u.name AS host,
             (SELECT COUNT(*) FROM match_players mp WHERE mp.match_id = m.id) AS players
      FROM matches m JOIN bookings b ON b.id = m.booking_id JOIN courts c ON c.id = b.court_id JOIN users u ON u.id = m.host_id
      WHERE m.id = ?`).get(id);
    if (!m || m.status !== 'confirmed') return sharePage(req, res, fallback(req.originalUrl), '/#view=matches');
    const left = MAX[m.type] - m.players;
    const past = m.date < localDate();
    sharePage(req, res, {
      title: past ? `${TYPES[m.type]} đã diễn ra – ${m.court}` : `🏸 ${TYPES[m.type]} ${left > 0 ? `thiếu ${left} người` : 'đã đủ người'} · ${dayText(m.date)} ${pad(m.start_hour)}:00`,
      description: [`${m.court}${place(m) ? ` (${place(m)})` : ''}`, `${pad(m.start_hour)}:00–${pad(m.end_hour)}:00`, `Trình độ ${LEVELS[m.level]}`,
        `~${money(Math.round(m.price / MAX[m.type]))}/người`, m.note ? `“${m.note}”` : '', `Chủ kèo: ${m.host.split(/\s+/).pop()}`].filter(Boolean).join(' · '),
      image: cover(m.court_id), url: req.originalUrl,
    }, `/#match=${id}`);
  });

  app.get('/c/:id', (req, res) => {
    const id = Number(req.params.id);
    const c = db.prepare(`
      SELECT co.id, co.title, co.description, co.level, co.weekdays, co.start_hour, co.end_hour, co.fee, co.status, co.court_id, u.name AS teacher
      FROM courses co JOIN users u ON u.id = co.teacher_id WHERE co.id = ?`).get(id);
    if (!c || c.status !== 'open') return sharePage(req, res, fallback(req.originalUrl), '/#view=learn');
    const days = String(c.weekdays).split(',').filter(Boolean).map((d) => WEEKDAYS[Number(d)]).join(', ');
    sharePage(req, res, {
      title: `🎓 ${c.title} – HLV ${c.teacher}`,
      description: [`${days} · ${pad(c.start_hour)}:00–${pad(c.end_hour)}:00`, `Trình độ ${LEVELS[c.level] || c.level}`, `Học phí ${money(c.fee)}`, c.description].filter(Boolean).join(' · ').slice(0, 280),
      image: cover(c.court_id), url: req.originalUrl,
    }, `/#course=${id}`);
  });

  app.get('/r/:code', (req, res) => {
    const code = String(req.params.code || '').trim().toUpperCase().slice(0, 16);
    const u = db.prepare('SELECT name FROM users WHERE ref_code = ? AND disabled_at IS NULL').get(code);
    const on = getSetting('referral_enabled') === '1';
    const gift = Number(getSetting('referral_friend_amount')) || 0;
    if (!u || !on) return sharePage(req, res, fallback(req.originalUrl), '/');
    sharePage(req, res, {
      title: `${u.name.split(/\s+/).pop()} mời bạn đặt sân cầu lông trên ${siteName()}`,
      description: `${gift ? `Đăng ký qua link này nhận mã giảm ${money(gift)} cho lượt đặt sân đầu tiên. ` : ''}Xem sân trống, giá theo giờ, ghép kèo theo trình độ.`,
      url: req.originalUrl,
    }, `/?ref=${encodeURIComponent(code)}`);
  });

  // Home page with absolute og:image (crawlers need a full URL)
  const INDEX = path.join(__dirname, 'public', 'index.html');
  app.get(['/', '/index.html'], (req, res) => {
    const html = fs.readFileSync(INDEX, 'utf8')
      .replace('<!--og-->', ogTags(req, { ...fallback('/'), image: null }));
    res.set('Cache-Control', 'no-cache').type('html').send(html);
  });
};
