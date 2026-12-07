// Web Push (phone/desktop notifications even when the site is closed), via the `web-push` package.
// VAPID keys are generated once and kept in settings. Every in-app notice (notify.notifyUsers) is also pushed.
const webpush = require('web-push');

module.exports = function mountPush(app, { db, fail, requireAuth, requireAdmin, notify, getSetting, setSetting }) {
  function keys() {
    let pub = getSetting('vapid_public');
    let priv = getSetting('vapid_private');
    if (!pub || !priv) {
      ({ publicKey: pub, privateKey: priv } = webpush.generateVAPIDKeys());
      setSetting('vapid_public', pub);
      setSetting('vapid_private', priv);
    }
    return { pub, priv };
  }
  // Push services want a contact for the sender; admins can set a real one in settings
  const subject = () => getSetting('vapid_subject') || 'mailto:admin@sancau.local';
  const enabled = () => getSetting('push_enabled') !== '0';
  // Browsers' push services only: the server POSTs to this address, so arbitrary URLs are refused
  const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)push\.apple\.com$/, /(^|\.)notify\.windows\.com$/];
  const extraHosts = String(process.env.PUSH_EXTRA_HOSTS || '').split(',').map((h) => h.trim()).filter(Boolean); // tests only
  const isPushEndpoint = (url) => {
    try {
      const u = new URL(url);
      return u.protocol === 'https:' && (PUSH_HOSTS.some((re) => re.test(u.hostname)) || extraHosts.includes(u.host));
    } catch { return false; }
  };

  async function sendTo(userId, { title, body = '', view = 'mine' }) {
    if (!enabled()) return;
    const subs = db.prepare('SELECT * FROM push_subscriptions WHERE user_id = ?').all(userId);
    if (!subs.length) return;
    const { pub, priv } = keys();
    const payload = JSON.stringify({ title, body, url: `/#view=${view}`, tag: `sancau-${view}` });
    for (const s of subs) {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload,
          { vapidDetails: { subject: subject(), publicKey: pub, privateKey: priv }, TTL: 6 * 3600, timeout: 10_000 });
        db.prepare('UPDATE push_subscriptions SET last_ok_at = CURRENT_TIMESTAMP, last_error = NULL WHERE id = ?').run(s.id);
      } catch (err) {
        // 404/410 = the browser dropped this subscription → forget it
        if (err.statusCode === 404 || err.statusCode === 410) db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(s.id);
        else db.prepare('UPDATE push_subscriptions SET last_error = ? WHERE id = ?').run(String(err.statusCode || err.message).slice(0, 200), s.id);
      }
    }
  }
  notify.onNotice((userId, notice) => { sendTo(userId, notice).catch(() => {}); });

  app.get('/api/push/key', (req, res) => res.json({ enabled: enabled(), key: keys().pub }));

  app.post('/api/push/subscribe', requireAuth, (req, res) => {
    const s = req.body?.subscription;
    const endpoint = String(s?.endpoint || '');
    if (!isPushEndpoint(endpoint) || endpoint.length > 1000 || !s?.keys?.p256dh || !s?.keys?.auth) return fail(res, 400, 'Đăng ký thông báo không hợp lệ');
    db.prepare(`
      INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, last_error = NULL`)
      .run(req.user.id, endpoint, String(s.keys.p256dh).slice(0, 200), String(s.keys.auth).slice(0, 100), String(req.get('user-agent') || '').slice(0, 200));
    res.json({ ok: true });
  });

  app.post('/api/push/unsubscribe', requireAuth, (req, res) => {
    db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?').run(String(req.body?.endpoint || ''), req.user.id);
    res.json({ ok: true });
  });

  app.post('/api/push/test', requireAuth, async (req, res) => {
    const n = db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?').get(req.user.id).n;
    if (!n) return fail(res, 400, 'Thiết bị này chưa bật thông báo');
    await sendTo(req.user.id, { title: '🔔 Thông báo thử', body: 'Bạn sẽ nhận tin đặt sân, kèo và nhắc giờ chơi như thế này.', view: 'mine' });
    const row = db.prepare('SELECT last_error FROM push_subscriptions WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(req.user.id);
    res.json({ ok: !row?.last_error, error: row?.last_error || null });
  });

  app.get('/api/admin/push', requireAdmin, (req, res) => {
    const r = db.prepare('SELECT COUNT(*) AS devices, COUNT(DISTINCT user_id) AS users, SUM(last_error IS NOT NULL) AS failing FROM push_subscriptions').get();
    res.json({ enabled: enabled(), subject: getSetting('vapid_subject') || '', ...r });
  });

  app.put('/api/admin/push', requireAdmin, (req, res) => {
    const subj = String(req.body?.subject || '').trim();
    if (subj && !/^(mailto:[^\s@]+@[^\s@]+|https:\/\/\S+)$/.test(subj)) return fail(res, 400, 'Liên hệ phải dạng mailto:email@... hoặc https://...');
    setSetting('push_enabled', req.body?.enabled === false ? '0' : '1');
    setSetting('vapid_subject', subj);
    res.json({ ok: true });
  });

  return { sendTo };
};
