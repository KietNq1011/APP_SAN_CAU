// Coaching: teacher applications, student profiles (children of a parent account),
// group courses with a weekly schedule, 1-1 lessons, court holds, enrollment + fees,
// attendance and progress notes.
module.exports = function mountClasses(app, deps) {
  const {
    db, tx, fail, requireAuth, requireAdmin, notify, quote, isDate, isPast, localDate, slotStart,
    LEVELS, payments, // { active(), holdMinutes(), createUrl(req, { id, amount, holdUntil, info }) }
    vouchers, // growth.js: { validateVoucher, redeem, releaseRedemptions, VoucherError }
  } = deps;

  const pad = (n) => String(n).padStart(2, '0');
  const DOW = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];
  const SKILLS = ['grip', 'footwork', 'serve', 'clear', 'smash', 'net'];
  const MAX_SESSIONS = 60;
  const toISO = (d) => new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  const dateText = (iso) => { const d = new Date(`${iso}T00:00:00`); return `${DOW[d.getDay()]} ${pad(d.getDate())}/${pad(d.getMonth() + 1)}`; };
  const timeText = (s) => `${pad(s.start_hour)}:00–${pad(s.end_hour)}:00`;
  const clean = (v, max) => String(v ?? '').trim().slice(0, max);

  // ---------- roles ----------
  const teacherStatus = (userId) => db.prepare('SELECT status FROM teacher_profiles WHERE user_id = ?').get(userId)?.status || null;
  const requireTeacher = (req, res, next) =>
    teacherStatus(req.user?.id) === 'approved' ? next() : fail(res, 403, 'Chỉ giáo viên đã được duyệt mới dùng được chức năng này');
  const admins = () => db.prepare("SELECT id FROM users WHERE role = 'admin'").all().map((r) => r.id);

  // ---------- court holds ----------
  // Checks court hours, other bookings and the teacher's own lessons; returns a reason or null
  function conflictFor({ courtId, teacherId, date, start, end, ignoreSession = null }) {
    const court = db.prepare('SELECT id, name, price, open_hour, close_hour, active FROM courts WHERE id = ?').get(courtId);
    if (!court || !court.active) return 'Sân không hoạt động';
    if (start < court.open_hour || end > court.close_hour) return `${court.name} chỉ mở ${court.open_hour}h–${court.close_hour}h`;
    if (isPast(date, start)) return 'Giờ đã qua';
    const taken = db.prepare('SELECT start_hour, end_hour FROM bookings WHERE court_id = ? AND date = ? AND start_hour < ? AND end_hour > ?')
      .get(courtId, date, end, start);
    if (taken) return `${court.name} đã có lượt đặt ${taken.start_hour}h–${taken.end_hour}h`;
    const busy = db.prepare(`SELECT 1 FROM class_sessions WHERE teacher_id = ? AND date = ? AND status = 'scheduled'
                             AND start_hour < ? AND end_hour > ? AND id IS NOT ?`).get(teacherId, date, end, start, ignoreSession);
    if (busy) return 'Bạn đã có buổi dạy khác cùng giờ';
    return null;
  }

  function holdCourt(session, label) {
    const court = db.prepare('SELECT id, price, open_hour, close_hour FROM courts WHERE id = ?').get(session.court_id);
    const price = Array.from({ length: session.end_hour - session.start_hour }, (_, i) => quote(court, session.date, session.start_hour + i).price)
      .reduce((a, b) => a + b, 0);
    db.prepare(`INSERT INTO bookings (court_id, user_id, date, start_hour, end_hour, price, status, purpose, session_id, label)
                VALUES (?, ?, ?, ?, ?, ?, 'confirmed', 'class', ?, ?)`)
      .run(session.court_id, session.teacher_id, session.date, session.start_hour, session.end_hour, price, session.id, label);
  }

  const releaseCourt = (sessionId) => db.prepare("DELETE FROM bookings WHERE session_id = ? AND purpose = 'class'").run(sessionId);

  // ---------- enrollment helpers ----------
  const liveEnroll = "(e.status = 'active' OR (e.status = 'pending_payment' AND e.hold_until > ?))";
  const courseTaken = (courseId) => db.prepare(`SELECT COUNT(*) AS n FROM enrollments e WHERE e.course_id = ? AND ${liveEnroll}`).get(courseId, Date.now()).n;
  const sessionTaken = (sessionId) => db.prepare(`SELECT COUNT(*) AS n FROM enrollments e WHERE e.session_id = ? AND ${liveEnroll}`).get(sessionId, Date.now()).n;

  // parents of everyone actively enrolled in this lesson (course lessons: the whole course)
  function sessionRoster(session) {
    const where = session.course_id ? 'e.course_id = ?' : 'e.session_id = ?';
    return db.prepare(`
      SELECT s.id, s.name, s.birth_year, s.level, e.parent_id, u.name AS parent_name, u.phone AS parent_phone,
             a.status AS attendance
      FROM enrollments e JOIN students s ON s.id = e.student_id JOIN users u ON u.id = e.parent_id
      LEFT JOIN attendance a ON a.session_id = ? AND a.student_id = s.id
      WHERE ${where} AND e.status = 'active' ORDER BY s.name`).all(session.id, session.course_id || session.id);
  }

  function cancelSession(session, reason) {
    const roster = sessionRoster(session);
    tx(() => {
      db.prepare("UPDATE class_sessions SET status = 'cancelled' WHERE id = ?").run(session.id);
      releaseCourt(session.id);
      if (!session.course_id) db.prepare("UPDATE enrollments SET status = 'cancelled' WHERE session_id = ? AND status <> 'cancelled'").run(session.id);
    });
    notify.broadcast({ event: 'class.cancelled', date: session.date, court_id: session.court_id });
    const what = session.title || 'Buổi học';
    notify.notifyUsers(roster.map((r) => r.parent_id), {
      type: 'class.cancelled', view: 'learn',
      title: `❌ Buổi học bị hủy: ${what}`,
      body: `${dateText(session.date)} · ${timeText(session)}${reason ? ` — ${reason}` : ''}${!session.course_id ? ' · liên hệ giáo viên/sân để hoàn học phí' : ''}`,
    });
  }

  // ======================================================================
  // Teacher application
  // ======================================================================
  app.get('/api/teacher/me', requireAuth, (req, res) => {
    res.json(db.prepare('SELECT bio, experience, achievements, status, admin_note, created_at FROM teacher_profiles WHERE user_id = ?').get(req.user.id) || null);
  });

  app.post('/api/teacher/apply', requireAuth, (req, res) => {
    const bio = clean(req.body?.bio, 1000);
    const experience = clean(req.body?.experience, 1000);
    const achievements = clean(req.body?.achievements, 1000);
    if (bio.length < 20) return fail(res, 400, 'Hãy giới thiệu bản thân ít nhất 20 ký tự');
    const cur = teacherStatus(req.user.id);
    if (cur === 'approved') return fail(res, 400, 'Bạn đã là giáo viên');
    if (cur === 'suspended') return fail(res, 403, 'Tài khoản giáo viên của bạn đang bị tạm ngưng, vui lòng liên hệ quản trị viên');
    db.prepare(`INSERT INTO teacher_profiles (user_id, bio, experience, achievements, status) VALUES (?, ?, ?, ?, 'pending')
                ON CONFLICT(user_id) DO UPDATE SET bio = excluded.bio, experience = excluded.experience,
                achievements = excluded.achievements, status = 'pending', admin_note = NULL, created_at = CURRENT_TIMESTAMP`)
      .run(req.user.id, bio, experience, achievements);
    notify.notifyUsers(admins(), { type: 'teacher.applied', view: 'admin', title: `🎓 ${req.user.name} xin làm giáo viên`, body: 'Vào Quản trị → Giáo viên để duyệt hồ sơ.' });
    res.json({ ok: true, status: 'pending' });
  });

  // Approved teachers can update their public profile without re-review
  app.put('/api/teacher/profile', requireTeacher, (req, res) => {
    const bio = clean(req.body?.bio, 1000);
    if (bio.length < 20) return fail(res, 400, 'Hãy giới thiệu bản thân ít nhất 20 ký tự');
    db.prepare('UPDATE teacher_profiles SET bio = ?, experience = ?, achievements = ? WHERE user_id = ?')
      .run(bio, clean(req.body?.experience, 1000), clean(req.body?.achievements, 1000), req.user.id);
    res.json({ ok: true });
  });

  app.get('/api/admin/teachers', requireAdmin, (req, res) => {
    res.json(db.prepare(`
      SELECT tp.user_id, u.name, u.email, u.phone, tp.bio, tp.experience, tp.achievements, tp.status, tp.admin_note, tp.created_at,
             (SELECT COUNT(*) FROM courses c WHERE c.teacher_id = tp.user_id AND c.status = 'open') AS courses
      FROM teacher_profiles tp JOIN users u ON u.id = tp.user_id
      ORDER BY CASE tp.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, tp.created_at DESC`).all()
      .map((t) => ({ ...t, stats: teacherStats(t.user_id), documents: db.prepare(`SELECT ${docFields} FROM teacher_documents WHERE user_id = ? ORDER BY id`).all(t.user_id) })));
  });

  app.put('/api/admin/teachers/:id', requireAdmin, (req, res) => {
    const status = req.body?.status;
    if (!['approved', 'rejected', 'suspended'].includes(status)) return fail(res, 400, 'Trạng thái không hợp lệ');
    const note = clean(req.body?.admin_note, 300) || null;
    const { changes } = db.prepare('UPDATE teacher_profiles SET status = ?, admin_note = ?, reviewed_at = CURRENT_TIMESTAMP WHERE user_id = ?')
      .run(status, note, Number(req.params.id));
    if (!changes) return fail(res, 404, 'Không tìm thấy hồ sơ');
    const TEXT = {
      approved: ['🎉 Bạn đã trở thành giáo viên!', 'Vào mục “Học cầu lông → Dạy học” để mở khóa học hoặc buổi 1-1.'],
      rejected: ['Hồ sơ giáo viên chưa được duyệt', note || 'Bạn có thể bổ sung hồ sơ và gửi lại.'],
      suspended: ['Tài khoản giáo viên bị tạm ngưng', note || 'Vui lòng liên hệ quản trị viên.'],
    };
    notify.notifyUsers([Number(req.params.id)], { type: `teacher.${status}`, view: 'learn', title: TEXT[status][0], body: TEXT[status][1] });
    res.json({ ok: true });
  });

  // ======================================================================
  // Student profiles (a parent account manages its children; can include themself)
  // ======================================================================
  function validateStudent(b) {
    const name = clean(b?.name, 50);
    const year = b?.birth_year ? Number(b.birth_year) : null;
    const nowYear = new Date().getFullYear();
    if (!name) return { error: 'Nhập tên học sinh' };
    if (year != null && (!Number.isInteger(year) || year < nowYear - 90 || year > nowYear - 3)) return { error: 'Năm sinh không hợp lệ' };
    if (!LEVELS.includes(b?.level)) return { error: 'Trình độ không hợp lệ' };
    return { name, year, level: b.level, note: clean(b?.note, 300) };
  }

  const ownStudent = (req, id) => db.prepare('SELECT * FROM students WHERE id = ? AND parent_id = ?').get(Number(id), req.user.id);

  app.get('/api/students', requireAuth, (req, res) => {
    res.json(db.prepare(`
      SELECT s.*, (SELECT COUNT(*) FROM enrollments e WHERE e.student_id = s.id AND e.status = 'active') AS active_enrollments
      FROM students s WHERE s.parent_id = ? ORDER BY s.id`).all(req.user.id));
  });

  app.post('/api/students', requireAuth, (req, res) => {
    const s = validateStudent(req.body);
    if (s.error) return fail(res, 400, s.error);
    if (db.prepare('SELECT COUNT(*) AS n FROM students WHERE parent_id = ?').get(req.user.id).n >= 10) return fail(res, 400, 'Tối đa 10 hồ sơ học sinh');
    const { lastInsertRowid } = db.prepare('INSERT INTO students (parent_id, name, birth_year, level, note) VALUES (?, ?, ?, ?, ?)')
      .run(req.user.id, s.name, s.year, s.level, s.note);
    res.status(201).json({ id: lastInsertRowid });
  });

  app.put('/api/students/:id', requireAuth, (req, res) => {
    if (!ownStudent(req, req.params.id)) return fail(res, 404, 'Không tìm thấy học sinh');
    const s = validateStudent(req.body);
    if (s.error) return fail(res, 400, s.error);
    db.prepare('UPDATE students SET name = ?, birth_year = ?, level = ?, note = ? WHERE id = ?').run(s.name, s.year, s.level, s.note, Number(req.params.id));
    res.json({ ok: true });
  });

  app.delete('/api/students/:id', requireAuth, (req, res) => {
    const s = ownStudent(req, req.params.id);
    if (!s) return fail(res, 404, 'Không tìm thấy học sinh');
    if (db.prepare("SELECT 1 FROM enrollments WHERE student_id = ? AND status = 'active'").get(s.id)) {
      return fail(res, 400, 'Học sinh đang có lớp học, không thể xóa hồ sơ');
    }
    db.prepare('DELETE FROM students WHERE id = ?').run(s.id);
    res.json({ ok: true });
  });

  // Everything a parent (or admin) sees about one child: lessons, attendance, teacher notes
  function studentRecord(s) {
    const enrollments = db.prepare(`
      SELECT e.id, e.status, e.fee, e.paid_amount, e.hold_until, e.course_id, e.session_id,
             COALESCE(c.title, cs.title, 'Buổi học 1-1') AS title, u.name AS teacher, ct.name AS court,
             c.weekdays, COALESCE(c.start_hour, cs.start_hour) AS start_hour, COALESCE(c.end_hour, cs.end_hour) AS end_hour, cs.date AS session_date
      FROM enrollments e
      LEFT JOIN courses c ON c.id = e.course_id
      LEFT JOIN class_sessions cs ON cs.id = e.session_id
      JOIN users u ON u.id = COALESCE(c.teacher_id, cs.teacher_id)
      JOIN courts ct ON ct.id = COALESCE(c.court_id, cs.court_id)
      WHERE e.student_id = ? AND e.status <> 'cancelled' ORDER BY e.id DESC`).all(s.id);
    const sessions = db.prepare(`
      SELECT cs.id, cs.date, cs.start_hour, cs.end_hour, cs.status, COALESCE(c.title, cs.title, 'Buổi học 1-1') AS title,
             ct.name AS court, a.status AS attendance
      FROM class_sessions cs
      LEFT JOIN courses c ON c.id = cs.course_id
      JOIN courts ct ON ct.id = cs.court_id
      LEFT JOIN attendance a ON a.session_id = cs.id AND a.student_id = ?
      WHERE cs.id IN (
        SELECT cs2.id FROM class_sessions cs2 JOIN enrollments e ON (e.course_id = cs2.course_id OR e.session_id = cs2.id)
        WHERE e.student_id = ? AND e.status = 'active')
      ORDER BY cs.date, cs.start_hour`).all(s.id, s.id);
    const notes = db.prepare(`
      SELECT n.id, n.comment, n.skills, n.created_at, u.name AS teacher, c.title AS course
      FROM progress_notes n JOIN users u ON u.id = n.teacher_id LEFT JOIN courses c ON c.id = n.course_id
      WHERE n.student_id = ? ORDER BY n.id DESC`).all(s.id).map((n) => ({ ...n, skills: JSON.parse(n.skills) }));
    return { student: s, enrollments, sessions, notes };
  }

  app.get('/api/students/:id/record', requireAuth, (req, res) => {
    const s = ownStudent(req, req.params.id);
    if (!s) return fail(res, 404, 'Không tìm thấy học sinh');
    res.json(studentRecord(s));
  });

  // ======================================================================
  // Catalogue (public)
  // ======================================================================
  app.get('/api/classes', (req, res) => {
    const today = localDate();
    const courses = db.prepare(`
      SELECT c.id, c.title, c.description, c.level, c.weekdays, c.start_hour, c.end_hour, c.capacity, c.fee,
             ct.name AS court, u.id AS teacher_id, u.name AS teacher, tp.bio, tp.achievements,
             (SELECT MIN(date) FROM class_sessions s WHERE s.course_id = c.id AND s.status = 'scheduled') AS first_date,
             (SELECT MAX(date) FROM class_sessions s WHERE s.course_id = c.id AND s.status = 'scheduled') AS last_date,
             (SELECT COUNT(*) FROM class_sessions s WHERE s.course_id = c.id AND s.status = 'scheduled') AS sessions,
             (SELECT COUNT(*) FROM class_sessions s WHERE s.course_id = c.id AND s.status = 'scheduled' AND s.date >= ?) AS upcoming
      FROM courses c JOIN courts ct ON ct.id = c.court_id JOIN users u ON u.id = c.teacher_id
      JOIN teacher_profiles tp ON tp.user_id = c.teacher_id AND tp.status = 'approved'
      WHERE c.status = 'open' ORDER BY first_date`).all(today)
      .filter((c) => c.upcoming > 0)
      .map((c) => ({ ...c, taken: courseTaken(c.id), docs: publicDocs(c.teacher_id).length }));
    const privates = db.prepare(`
      SELECT s.id, s.date, s.start_hour, s.end_hour, s.level, s.note, s.capacity, s.fee, s.title,
             ct.name AS court, u.id AS teacher_id, u.name AS teacher, tp.bio, tp.achievements
      FROM class_sessions s JOIN courts ct ON ct.id = s.court_id JOIN users u ON u.id = s.teacher_id
      JOIN teacher_profiles tp ON tp.user_id = s.teacher_id AND tp.status = 'approved'
      WHERE s.kind = 'private' AND s.status = 'scheduled' AND s.date >= ? ORDER BY s.date, s.start_hour`).all(today)
      .filter((s) => !isPast(s.date, s.start_hour))
      .map((s) => ({ ...s, taken: sessionTaken(s.id), docs: publicDocs(s.teacher_id).length }));
    res.json({ courses, privates });
  });

  // ======================================================================
  // Enrollment (+ online fee when payment is enabled)
  // ======================================================================
  app.post('/api/enrollments', requireAuth, (req, res) => {
    const student = ownStudent(req, req.body?.student_id);
    if (!student) return fail(res, 400, 'Hãy chọn hồ sơ học sinh');
    const courseId = req.body?.course_id ? Number(req.body.course_id) : null;
    const sessionId = req.body?.session_id ? Number(req.body.session_id) : null;
    let fee;
    let offer;
    if (courseId) {
      offer = db.prepare("SELECT c.*, (SELECT COUNT(*) FROM class_sessions s WHERE s.course_id = c.id AND s.status = 'scheduled' AND s.date >= ?) AS upcoming FROM courses c WHERE c.id = ? AND c.status = 'open'")
        .get(localDate(), courseId);
      if (!offer || !offer.upcoming) return fail(res, 404, 'Khóa học không còn mở đăng ký');
      fee = offer.fee;
    } else if (sessionId) {
      offer = db.prepare("SELECT * FROM class_sessions WHERE id = ? AND kind = 'private' AND status = 'scheduled'").get(sessionId);
      if (!offer || isPast(offer.date, offer.start_hour)) return fail(res, 404, 'Buổi học không còn mở đăng ký');
      fee = offer.fee;
    } else {
      return fail(res, 400, 'Hãy chọn khóa học hoặc buổi học');
    }
    if (offer.teacher_id === req.user.id) return fail(res, 400, 'Bạn không thể tự đăng ký lớp của mình');
    let voucher = null;
    let discount = 0;
    if (req.body?.voucher_code && vouchers) {
      try { ({ voucher, discount } = vouchers.validateVoucher({ code: req.body.voucher_code, userId: req.user.id, amount: fee, kind: 'course' })); } catch (err) {
        if (err instanceof vouchers.VoucherError) return fail(res, err.status || 400, err.message);
        throw err;
      }
      fee -= discount; // enrollments.fee is what is owed after the discount
    }
    const payNow = payments.active() && fee > 0;
    let enrollmentId;
    const result = tx(() => {
      const dup = db.prepare(`SELECT 1 FROM enrollments e WHERE e.student_id = ? AND ${courseId ? 'e.course_id' : 'e.session_id'} = ? AND ${liveEnroll}`)
        .get(student.id, courseId || sessionId, Date.now());
      if (dup) return 'dup';
      const taken = courseId ? courseTaken(courseId) : sessionTaken(sessionId);
      if (taken >= offer.capacity) return 'full';
      enrollmentId = Number(db.prepare(`INSERT INTO enrollments (course_id, session_id, student_id, parent_id, status, fee, hold_until, discount)
                                        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(courseId, sessionId, student.id, req.user.id, payNow ? 'pending_payment' : 'active', fee,
          payNow ? Date.now() + payments.holdMinutes() * 60_000 : null, discount).lastInsertRowid);
      if (voucher) vouchers.redeem(voucher, req.user.id, discount, { enrollmentId });
      return 'ok';
    });
    if (result === 'dup') return fail(res, 409, `${student.name} đã đăng ký lớp này`);
    if (result === 'full') return fail(res, 409, 'Lớp đã đủ học sinh');
    if (payNow) {
      const e = db.prepare('SELECT id, fee, hold_until FROM enrollments WHERE id = ?').get(enrollmentId);
      return res.status(201).json({ id: e.id, status: 'pending_payment', pay_url: payments.createUrl(req, { id: e.id, amount: e.fee, holdUntil: e.hold_until, info: `Hoc phi SanCau ma ${e.id}` }) });
    }
    res.status(201).json({ id: enrollmentId, status: 'active' });
    onEnrollmentActive(enrollmentId);
  });

  app.post('/api/enrollments/:id/pay', requireAuth, (req, res) => {
    const e = db.prepare('SELECT * FROM enrollments WHERE id = ? AND parent_id = ?').get(Number(req.params.id), req.user.id);
    if (!e) return fail(res, 404, 'Không tìm thấy đăng ký');
    if (e.status !== 'pending_payment') return fail(res, 400, 'Đăng ký này không cần thanh toán');
    if (e.hold_until < Date.now() + 30_000) return fail(res, 400, 'Đã hết thời gian giữ chỗ, vui lòng đăng ký lại');
    if (!payments.active()) return fail(res, 400, 'Thanh toán online đang tạm tắt');
    res.json({ pay_url: payments.createUrl(req, { id: e.id, amount: e.fee, holdUntil: e.hold_until, info: `Hoc phi SanCau ma ${e.id}` }) });
  });

  app.delete('/api/enrollments/:id', requireAuth, (req, res) => {
    const e = db.prepare('SELECT * FROM enrollments WHERE id = ? AND parent_id = ?').get(Number(req.params.id), req.user.id);
    if (!e || e.status === 'cancelled') return fail(res, 404, 'Không tìm thấy đăng ký');
    db.prepare("UPDATE enrollments SET status = 'cancelled' WHERE id = ?").run(e.id);
    vouchers?.releaseRedemptions();
    if (e.status === 'active') {
      const teacher = db.prepare('SELECT COALESCE(c.teacher_id, s.teacher_id) AS t FROM enrollments e LEFT JOIN courses c ON c.id = e.course_id LEFT JOIN class_sessions s ON s.id = e.session_id WHERE e.id = ?').get(e.id).t;
      const st = db.prepare('SELECT name FROM students WHERE id = ?').get(e.student_id);
      notify.notifyUsers([teacher], { type: 'enroll.cancelled', view: 'learn', title: `➖ ${st.name} đã hủy đăng ký lớp`, body: e.paid_amount ? 'Học sinh đã thanh toán học phí — xử lý hoàn tiền theo quy định.' : '' });
    }
    res.json({ ok: true });
  });

  // Called when an enrollment becomes active (free, pay-at-court, or paid online)
  function onEnrollmentActive(id) {
    const e = db.prepare(`
      SELECT e.*, s.name AS student, COALESCE(c.title, cs.title, 'Buổi học 1-1') AS title, COALESCE(c.teacher_id, cs.teacher_id) AS teacher_id,
             cs.date, cs.start_hour, cs.end_hour
      FROM enrollments e JOIN students s ON s.id = e.student_id
      LEFT JOIN courses c ON c.id = e.course_id LEFT JOIN class_sessions cs ON cs.id = e.session_id WHERE e.id = ?`).get(id);
    if (!e) return;
    const when = e.session_id ? ` · ${dateText(e.date)} ${timeText(e)}` : '';
    notify.notifyUsers([e.parent_id], { type: 'enroll.active', view: 'learn', title: `✅ Đã đăng ký cho ${e.student}`, body: `${e.title}${when}` });
    notify.notifyUsers([e.teacher_id], { type: 'enroll.new', view: 'learn', title: `➕ Học sinh mới: ${e.student}`, body: `${e.title}${when}` });
  }

  // Payment callbacks (from server.js settlePayment). Returns 'confirmed' | 'orphan' | 'noop'
  function settleEnrollment(enrollmentId, amount) {
    const e = db.prepare('SELECT * FROM enrollments WHERE id = ?').get(enrollmentId);
    if (!e) return 'orphan';
    if (e.status === 'active') return 'noop';
    if (e.status === 'cancelled') return 'orphan';
    db.prepare("UPDATE enrollments SET status = 'active', paid_amount = paid_amount + ?, hold_until = NULL WHERE id = ?").run(amount, e.id);
    onEnrollmentActive(e.id);
    return 'confirmed';
  }

  function expireEnrollments() {
    const rows = db.prepare("SELECT id, parent_id FROM enrollments WHERE status = 'pending_payment' AND hold_until < ?").all(Date.now());
    for (const r of rows) {
      db.prepare("UPDATE enrollments SET status = 'cancelled' WHERE id = ? AND status = 'pending_payment'").run(r.id);
      db.prepare("UPDATE payments SET status = 'failed', response = 'hold_expired' WHERE enrollment_id = ? AND status = 'pending'").run(r.id);
      vouchers?.releaseRedemptions();
      notify.notifyUsers([r.parent_id], { type: 'hold.expired', view: 'learn', title: '⌛ Hết thời gian giữ chỗ lớp học', body: 'Học phí chưa được thanh toán nên đăng ký đã được hủy.' });
    }
  }
  setInterval(expireEnrollments, Number(process.env.HOLD_CHECK_MS || 20_000)).unref();

  // Parents' "lesson starts soon" reminder (the teacher already gets one from the court hold)
  function remindLessons() {
    const windowMs = Number(process.env.REMIND_BEFORE_MIN || 120) * 60_000;
    const rows = db.prepare(`SELECT * FROM class_sessions WHERE status = 'scheduled' AND reminded_at IS NULL
                             AND date BETWEEN local_date(0) AND local_date(1)`).all();
    for (const s of rows) {
      const left = slotStart(s.date, s.start_hour) - Date.now();
      if (left <= 0 || left > windowMs) continue;
      db.prepare('UPDATE class_sessions SET reminded_at = CURRENT_TIMESTAMP WHERE id = ?').run(s.id);
      const roster = sessionRoster(s);
      const title = s.title || db.prepare('SELECT title FROM courses WHERE id = ?').get(s.course_id)?.title || 'Buổi học';
      for (const parent of new Set(roster.map((r) => r.parent_id))) {
        const kids = roster.filter((r) => r.parent_id === parent).map((r) => r.name).join(', ');
        notify.notifyUsers([parent], { type: 'class.reminder', view: 'learn', title: `⏰ Sắp tới giờ học của ${kids}`, body: `${title} · ${dateText(s.date)} ${timeText(s)}` });
      }
    }
  }
  setInterval(remindLessons, Number(process.env.REMIND_EVERY_MS || 60_000)).unref();

  // ======================================================================
  // Teacher: create courses and 1-1 slots (court is held automatically)
  // ======================================================================
  function parseOffer(b) {
    const start = Number(b?.start_hour);
    const end = Number(b?.end_hour);
    const courtId = Number(b?.court_id);
    const fee = Number(b?.fee);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start >= end || end - start > 4) return { error: 'Khung giờ không hợp lệ (tối đa 4 giờ / buổi)' };
    if (!Number.isInteger(fee) || fee < 0 || fee > 100_000_000) return { error: 'Học phí không hợp lệ' };
    if (!LEVELS.includes(b?.level)) return { error: 'Trình độ không hợp lệ' };
    return { start, end, courtId, fee };
  }

  // Dates of a weekly schedule; also used by the "check conflicts" preview
  function courseDates(startDate, weekdays, count) {
    const out = [];
    const d = new Date(`${startDate}T00:00:00`);
    for (let i = 0; i < 400 && out.length < count; i++, d.setDate(d.getDate() + 1)) {
      if (weekdays.includes(d.getDay())) out.push(toISO(d));
    }
    return out;
  }

  function parseCourse(b) {
    const o = parseOffer(b);
    if (o.error) return o;
    const title = clean(b?.title, 80);
    const weekdays = [...new Set((Array.isArray(b?.weekdays) ? b.weekdays : []).map(Number))].filter((x) => Number.isInteger(x) && x >= 0 && x <= 6).sort();
    const count = Number(b?.sessions);
    const capacity = Number(b?.capacity);
    if (title.length < 3) return { error: 'Nhập tên khóa học' };
    if (!weekdays.length) return { error: 'Chọn ít nhất một ngày trong tuần' };
    if (!isDate(b?.start_date) || b.start_date < localDate()) return { error: 'Ngày bắt đầu không hợp lệ' };
    if (!Number.isInteger(count) || count < 1 || count > MAX_SESSIONS) return { error: `Số buổi từ 1 đến ${MAX_SESSIONS}` };
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 30) return { error: 'Sĩ số từ 1 đến 30 học sinh' };
    return { ...o, title, description: clean(b?.description, 1000), level: b.level, weekdays, count, capacity, startDate: b.start_date };
  }

  function courseConflicts(c, teacherId) {
    return courseDates(c.startDate, c.weekdays, c.count)
      .map((date) => ({ date, reason: conflictFor({ courtId: c.courtId, teacherId, date, start: c.start, end: c.end }) }))
      .filter((x) => x.reason);
  }

  // Preview: which generated dates clash (lets the teacher adjust before creating)
  app.post('/api/teach/courses/check', requireTeacher, (req, res) => {
    const c = parseCourse(req.body);
    if (c.error) return fail(res, 400, c.error);
    const dates = courseDates(c.startDate, c.weekdays, c.count);
    res.json({ dates, conflicts: courseConflicts(c, req.user.id) });
  });

  app.post('/api/teach/courses', requireTeacher, (req, res) => {
    const c = parseCourse(req.body);
    if (c.error) return fail(res, 400, c.error);
    const skip = req.body?.skip_conflicts === true;
    const dates = courseDates(c.startDate, c.weekdays, c.count);
    try {
      const courseId = tx(() => {
        const bad = courseConflicts(c, req.user.id);
        if (bad.length && !skip) throw Object.assign(new Error('conflict'), { conflicts: bad });
        const usable = dates.filter((d) => !bad.some((b) => b.date === d));
        if (!usable.length) throw Object.assign(new Error('conflict'), { conflicts: bad });
        const id = Number(db.prepare(`INSERT INTO courses (teacher_id, title, description, level, court_id, weekdays, start_hour, end_hour, capacity, fee)
                                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(req.user.id, c.title, c.description, c.level, c.courtId, c.weekdays.join(','), c.start, c.end, c.capacity, c.fee).lastInsertRowid);
        const ins = db.prepare(`INSERT INTO class_sessions (course_id, teacher_id, court_id, date, start_hour, end_hour, kind)
                                VALUES (?, ?, ?, ?, ?, ?, 'course')`);
        for (const date of usable) {
          const sid = Number(ins.run(id, req.user.id, c.courtId, date, c.start, c.end).lastInsertRowid);
          holdCourt({ id: sid, court_id: c.courtId, teacher_id: req.user.id, date, start_hour: c.start, end_hour: c.end }, `🎓 ${c.title}`);
        }
        return id;
      });
      notify.broadcast({ event: 'class.created' });
      const n = db.prepare('SELECT COUNT(*) AS n FROM class_sessions WHERE course_id = ?').get(courseId).n;
      res.status(201).json({ id: courseId, sessions: n });
    } catch (err) {
      if (err.conflicts) return res.status(409).json({ error: 'Một số buổi bị trùng lịch sân', conflicts: err.conflicts });
      throw err;
    }
  });

  app.post('/api/teach/slots', requireTeacher, (req, res) => {
    const o = parseOffer(req.body);
    if (o.error) return fail(res, 400, o.error);
    const date = req.body?.date;
    const capacity = Number(req.body?.capacity ?? 1);
    if (!isDate(date)) return fail(res, 400, 'Ngày không hợp lệ');
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 4) return fail(res, 400, 'Buổi 1-1 / nhóm nhỏ tối đa 4 học sinh');
    const title = clean(req.body?.title, 80) || (capacity > 1 ? 'Buổi học nhóm nhỏ' : 'Buổi học 1-1');
    try {
      const id = tx(() => {
        const reason = conflictFor({ courtId: o.courtId, teacherId: req.user.id, date, start: o.start, end: o.end });
        if (reason) throw Object.assign(new Error('conflict'), { reason });
        const sid = Number(db.prepare(`INSERT INTO class_sessions (teacher_id, court_id, date, start_hour, end_hour, kind, title, level, note, capacity, fee)
                                        VALUES (?, ?, ?, ?, ?, 'private', ?, ?, ?, ?, ?)`)
          .run(req.user.id, o.courtId, date, o.start, o.end, title, req.body.level, clean(req.body?.note, 300), capacity, o.fee).lastInsertRowid);
        holdCourt({ id: sid, court_id: o.courtId, teacher_id: req.user.id, date, start_hour: o.start, end_hour: o.end }, `🎓 ${title}`);
        return sid;
      });
      notify.broadcast({ event: 'class.created', date });
      res.status(201).json({ id });
    } catch (err) {
      if (err.reason) return fail(res, 409, err.reason);
      throw err;
    }
  });

  // Teacher dashboard
  app.get('/api/teach/overview', requireTeacher, (req, res) => {
    const courses = db.prepare(`
      SELECT c.*, ct.name AS court,
             (SELECT COUNT(*) FROM class_sessions s WHERE s.course_id = c.id AND s.status = 'scheduled') AS sessions,
             (SELECT COUNT(*) FROM class_sessions s WHERE s.course_id = c.id AND s.status = 'scheduled' AND s.date >= ?) AS upcoming
      FROM courses c JOIN courts ct ON ct.id = c.court_id WHERE c.teacher_id = ? ORDER BY c.id DESC`).all(localDate(), req.user.id)
      .map((c) => ({ ...c, taken: courseTaken(c.id) }));
    const sessions = db.prepare(`
      SELECT s.*, COALESCE(c.title, s.title) AS title, ct.name AS court, COALESCE(c.capacity, s.capacity) AS capacity,
             (SELECT COUNT(*) FROM attendance a WHERE a.session_id = s.id) AS marked
      FROM class_sessions s LEFT JOIN courses c ON c.id = s.course_id JOIN courts ct ON ct.id = s.court_id
      WHERE s.teacher_id = ? AND s.status = 'scheduled' AND s.date >= local_date(-14)
      ORDER BY s.date, s.start_hour`).all(req.user.id)
      .map((s) => ({ ...s, students: sessionRoster(s).length }));
    const profile = db.prepare('SELECT bio, experience, achievements FROM teacher_profiles WHERE user_id = ?').get(req.user.id);
    res.json({ courses, sessions, profile });
  });

  const ownSession = (req, id) => db.prepare('SELECT * FROM class_sessions WHERE id = ? AND teacher_id = ?').get(Number(id), req.user.id);

  app.get('/api/teach/sessions/:id', requireTeacher, (req, res) => {
    const s = ownSession(req, req.params.id);
    if (!s) return fail(res, 404, 'Không tìm thấy buổi học');
    const title = s.title || db.prepare('SELECT title FROM courses WHERE id = ?').get(s.course_id)?.title;
    const roster = sessionRoster(s).map((st) => ({
      ...st,
      last_note: db.prepare('SELECT comment, skills, created_at FROM progress_notes WHERE student_id = ? AND teacher_id = ? ORDER BY id DESC LIMIT 1')
        .get(st.id, req.user.id),
    })).map((st) => ({ ...st, last_note: st.last_note ? { ...st.last_note, skills: JSON.parse(st.last_note.skills) } : null }));
    res.json({ session: { ...s, title }, roster, can_mark: slotStart(s.date, s.start_hour) - Date.now() < 3600_000 });
  });

  app.put('/api/teach/sessions/:id/attendance', requireTeacher, (req, res) => {
    const s = ownSession(req, req.params.id);
    if (!s || s.status !== 'scheduled') return fail(res, 404, 'Không tìm thấy buổi học');
    if (slotStart(s.date, s.start_hour) - Date.now() >= 3600_000) return fail(res, 400, 'Chỉ điểm danh được từ 1 giờ trước giờ học');
    const allowed = new Set(sessionRoster(s).map((r) => r.id));
    const entries = Array.isArray(req.body?.entries) ? req.body.entries : [];
    const up = db.prepare(`INSERT INTO attendance (session_id, student_id, status) VALUES (?, ?, ?)
                           ON CONFLICT(session_id, student_id) DO UPDATE SET status = excluded.status, marked_at = CURRENT_TIMESTAMP`);
    let n = 0;
    const absentParents = [];
    tx(() => {
      for (const e of entries) {
        if (!allowed.has(Number(e.student_id)) || !['present', 'absent', 'excused'].includes(e.status)) continue;
        up.run(s.id, Number(e.student_id), e.status);
        n++;
        if (e.status === 'absent') absentParents.push(Number(e.student_id));
      }
    });
    // let parents know about an unexcused absence
    for (const sid of absentParents) {
      const st = db.prepare('SELECT name, parent_id FROM students WHERE id = ?').get(sid);
      notify.notifyUsers([st.parent_id], { type: 'class.absent', view: 'learn', title: `📋 ${st.name} vắng buổi học`, body: `${dateText(s.date)} ${timeText(s)}` });
    }
    res.json({ ok: true, saved: n });
  });

  // Progress note for a student this teacher teaches
  app.post('/api/teach/notes', requireTeacher, (req, res) => {
    const studentId = Number(req.body?.student_id);
    const comment = clean(req.body?.comment, 1500);
    if (comment.length < 3) return fail(res, 400, 'Nhập nhận xét');
    const teaches = db.prepare(`
      SELECT e.course_id, e.session_id FROM enrollments e
      LEFT JOIN courses c ON c.id = e.course_id LEFT JOIN class_sessions s ON s.id = e.session_id
      WHERE e.student_id = ? AND e.status = 'active' AND COALESCE(c.teacher_id, s.teacher_id) = ? ORDER BY e.id DESC LIMIT 1`).get(studentId, req.user.id);
    if (!teaches) return fail(res, 403, 'Bạn chỉ nhận xét được học sinh trong lớp của mình');
    const skills = {};
    for (const k of SKILLS) {
      const v = Number(req.body?.skills?.[k]);
      if (Number.isInteger(v) && v >= 1 && v <= 5) skills[k] = v;
    }
    const sessionId = req.body?.session_id ? Number(req.body.session_id) : teaches.session_id;
    db.prepare('INSERT INTO progress_notes (student_id, teacher_id, course_id, session_id, comment, skills) VALUES (?, ?, ?, ?, ?, ?)')
      .run(studentId, req.user.id, teaches.course_id, sessionId, comment, JSON.stringify(skills));
    const st = db.prepare('SELECT name, parent_id FROM students WHERE id = ?').get(studentId);
    notify.notifyUsers([st.parent_id], { type: 'class.note', view: 'learn', title: `📝 Giáo viên ${req.user.name} nhận xét ${st.name}`, body: comment.slice(0, 120) });
    res.status(201).json({ ok: true });
  });

  app.delete('/api/teach/sessions/:id', requireTeacher, (req, res) => {
    const s = ownSession(req, req.params.id);
    if (!s || s.status !== 'scheduled') return fail(res, 404, 'Không tìm thấy buổi học');
    if (isPast(s.date, s.start_hour)) return fail(res, 400, 'Buổi học đã diễn ra');
    cancelSession({ ...s, title: s.title || db.prepare('SELECT title FROM courses WHERE id = ?').get(s.course_id)?.title }, clean(req.body?.reason, 200));
    res.json({ ok: true });
  });

  function cancelCourse(c, reason, byAdmin = false) {
    const future = db.prepare("SELECT * FROM class_sessions WHERE course_id = ? AND status = 'scheduled'").all(c.id).filter((s) => !isPast(s.date, s.start_hour));
    const parents = db.prepare("SELECT DISTINCT parent_id FROM enrollments WHERE course_id = ? AND status = 'active'").all(c.id).map((r) => r.parent_id);
    tx(() => {
      for (const s of future) {
        db.prepare("UPDATE class_sessions SET status = 'cancelled' WHERE id = ?").run(s.id);
        releaseCourt(s.id);
      }
      db.prepare("UPDATE courses SET status = 'cancelled' WHERE id = ?").run(c.id);
      db.prepare("UPDATE enrollments SET status = 'cancelled' WHERE course_id = ? AND status <> 'cancelled'").run(c.id);
    });
    notify.broadcast({ event: 'class.cancelled' });
    notify.notifyUsers(parents, {
      type: 'course.cancelled', view: 'learn', title: `❌ Khóa học bị hủy: ${c.title}`,
      body: `${future.length} buổi còn lại đã hủy${reason ? ` — ${reason}` : ''}. Liên hệ giáo viên/sân để hoàn học phí.`,
    });
    if (byAdmin) notify.notifyUsers([c.teacher_id], { type: 'course.cancelled', view: 'learn', title: `❌ Quản trị viên đã hủy khóa ${c.title}`, body: reason || '' });
    return future.length;
  }

  app.delete('/api/teach/courses/:id', requireTeacher, (req, res) => {
    const c = db.prepare("SELECT * FROM courses WHERE id = ? AND teacher_id = ? AND status = 'open'").get(Number(req.params.id), req.user.id);
    if (!c) return fail(res, 404, 'Không tìm thấy khóa học');
    res.json({ ok: true, cancelled_sessions: cancelCourse(c, clean(req.body?.reason, 200)) });
  });

  // Admin deleting a court hold from the schedule cancels the lesson properly
  function cancelSessionById(sessionId, reason) {
    const s = db.prepare('SELECT * FROM class_sessions WHERE id = ?').get(sessionId);
    if (!s || s.status !== 'scheduled') { releaseCourt(sessionId); return; }
    cancelSession({ ...s, title: s.title || db.prepare('SELECT title FROM courses WHERE id = ?').get(s.course_id)?.title }, reason);
  }

  // ======================================================================
  // Teacher documents: certificates / proof photos
  // ======================================================================
  const fs = require('node:fs');
  const path = require('node:path');
  const crypto = require('node:crypto');
  const express = require('express');
  const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, 'uploads', 'teacher-docs'));
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const MAX_DOC_BYTES = 5 * 1024 * 1024;
  const MAX_DOCS = 12;
  const DOC_KINDS = ['certificate', 'achievement', 'other'];

  const { sniff } = require('./uploads');

  const docFields = 'id, title, kind, mime, size, status, is_public, admin_note, created_at';
  const publicDocs = (teacherId) => db.prepare(`
    SELECT id, title, kind, mime FROM teacher_documents
    WHERE user_id = ? AND status = 'verified' AND is_public = 1 ORDER BY kind, id`).all(teacherId);

  app.get('/api/teacher/documents', requireAuth, (req, res) => {
    res.json(db.prepare(`SELECT ${docFields} FROM teacher_documents WHERE user_id = ? ORDER BY id DESC`).all(req.user.id));
  });

  // Body is the raw file; title/kind/public travel in the query string
  app.post('/api/teacher/documents', requireAuth, express.raw({ type: () => true, limit: MAX_DOC_BYTES }), (req, res) => {
    if (teacherStatus(req.user.id) === 'suspended') return fail(res, 403, 'Tài khoản giáo viên đang bị tạm ngưng');
    const title = clean(req.query.title, 120);
    const kind = DOC_KINDS.includes(req.query.kind) ? req.query.kind : 'other';
    if (title.length < 3) return fail(res, 400, 'Nhập tên chứng chỉ / danh hiệu (VD: Chứng chỉ HLV cấp 1)');
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!buf.length) return fail(res, 400, 'Chưa chọn file');
    const type = sniff(buf);
    if (!type) return fail(res, 400, 'Chỉ nhận ảnh JPG, PNG, WEBP hoặc file PDF');
    if (db.prepare('SELECT COUNT(*) AS n FROM teacher_documents WHERE user_id = ?').get(req.user.id).n >= MAX_DOCS) {
      return fail(res, 400, `Tối đa ${MAX_DOCS} file — hãy xóa bớt file cũ`);
    }
    const filename = `${crypto.randomBytes(16).toString('hex')}.${type.ext}`;
    fs.writeFileSync(path.join(UPLOAD_DIR, filename), buf);
    const { lastInsertRowid } = db.prepare(`INSERT INTO teacher_documents (user_id, title, kind, filename, mime, size, is_public)
                                            VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(req.user.id, title, kind, filename, type.mime, buf.length, req.query.public === '0' ? 0 : 1);
    // an approved teacher adding proof later still needs an admin to look at it
    if (teacherStatus(req.user.id) === 'approved') {
      notify.notifyUsers(admins(), { type: 'teacher.document', view: 'admin', title: `📎 ${req.user.name} tải lên minh chứng mới`, body: `${title} — vào Quản trị → Giáo viên để xác minh.` });
    }
    res.status(201).json(db.prepare(`SELECT ${docFields} FROM teacher_documents WHERE id = ?`).get(lastInsertRowid));
  });

  app.patch('/api/teacher/documents/:id', requireAuth, (req, res) => {
    const { changes } = db.prepare('UPDATE teacher_documents SET is_public = ? WHERE id = ? AND user_id = ?')
      .run(req.body?.is_public ? 1 : 0, Number(req.params.id), req.user.id);
    if (!changes) return fail(res, 404, 'Không tìm thấy file');
    res.json({ ok: true });
  });

  app.delete('/api/teacher/documents/:id', requireAuth, (req, res) => {
    const d = db.prepare('SELECT * FROM teacher_documents WHERE id = ? AND user_id = ?').get(Number(req.params.id), req.user.id);
    if (!d) return fail(res, 404, 'Không tìm thấy file');
    db.prepare('DELETE FROM teacher_documents WHERE id = ?').run(d.id);
    fs.rm(path.join(UPLOAD_DIR, d.filename), { force: true }, () => {});
    res.json({ ok: true });
  });

  // Owner and admins always; everyone else only for verified + public proof of an approved teacher
  app.get('/api/teacher-docs/:id/file', (req, res) => {
    const d = db.prepare('SELECT * FROM teacher_documents WHERE id = ?').get(Number(req.params.id));
    const allowed = d && (req.user?.id === d.user_id || req.user?.role === 'admin'
      || (d.status === 'verified' && d.is_public && teacherStatus(d.user_id) === 'approved'));
    if (!allowed) return fail(res, 404, 'Không tìm thấy file');
    const file = path.join(UPLOAD_DIR, path.basename(d.filename));
    if (!fs.existsSync(file)) return fail(res, 404, 'File không còn tồn tại');
    res.set({
      'Content-Type': d.mime,
      'Content-Disposition': `inline; filename="minh-chung-${d.id}.${d.filename.split('.').pop()}"`,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
      'Cache-Control': 'private, no-cache', // always re-check permission (a file can be made private)
    });
    res.sendFile(file);
  });

  app.put('/api/admin/teacher-documents/:id', requireAdmin, (req, res) => {
    const status = req.body?.status;
    if (!['verified', 'rejected', 'pending'].includes(status)) return fail(res, 400, 'Trạng thái không hợp lệ');
    const d = db.prepare('SELECT * FROM teacher_documents WHERE id = ?').get(Number(req.params.id));
    if (!d) return fail(res, 404, 'Không tìm thấy file');
    const note = clean(req.body?.admin_note, 300) || null;
    db.prepare('UPDATE teacher_documents SET status = ?, admin_note = ?, reviewed_at = CURRENT_TIMESTAMP WHERE id = ?').run(status, note, d.id);
    if (status !== 'pending') {
      notify.notifyUsers([d.user_id], {
        type: `document.${status}`, view: 'learn',
        title: status === 'verified' ? `✅ Minh chứng “${d.title}” đã được xác minh` : `❌ Minh chứng “${d.title}” chưa được chấp nhận`,
        body: note || (status === 'verified' ? (d.is_public ? 'Phụ huynh sẽ thấy minh chứng này trên hồ sơ của bạn.' : '') : 'Bạn có thể tải lên file rõ hơn.'),
      });
    }
    res.json({ ok: true });
  });

  // Public teacher profile (shown when a parent taps a teacher)
  app.get('/api/teachers/:id', (req, res) => {
    const t = db.prepare(`
      SELECT u.id, u.name, tp.bio, tp.experience, tp.achievements FROM teacher_profiles tp JOIN users u ON u.id = tp.user_id
      WHERE tp.user_id = ? AND tp.status = 'approved'`).get(Number(req.params.id));
    if (!t) return fail(res, 404, 'Không tìm thấy giáo viên');
    res.json({ ...t, documents: publicDocs(t.id) });
  });

  // ======================================================================
  // Admin: teachers & students management
  // ======================================================================
  function teacherStats(teacherId) {
    const sessions = db.prepare("SELECT id, date, start_hour, course_id FROM class_sessions WHERE teacher_id = ? AND status = 'scheduled'").all(teacherId);
    const taught = sessions.filter((s) => isPast(s.date, s.start_hour));
    const marks = db.prepare(`SELECT a.status, COUNT(*) AS n FROM attendance a JOIN class_sessions s ON s.id = a.session_id
                               WHERE s.teacher_id = ? GROUP BY a.status`).all(teacherId);
    const marked = marks.reduce((t, m) => t + m.n, 0);
    const present = marks.find((m) => m.status === 'present')?.n || 0;
    const money = db.prepare(`
      SELECT COUNT(DISTINCT e.student_id) AS students, COALESCE(SUM(e.fee), 0) AS fees, COALESCE(SUM(e.paid_amount), 0) AS paid
      FROM enrollments e LEFT JOIN courses c ON c.id = e.course_id LEFT JOIN class_sessions s ON s.id = e.session_id
      WHERE e.status = 'active' AND COALESCE(c.teacher_id, s.teacher_id) = ?`).get(teacherId);
    return {
      open_courses: db.prepare("SELECT COUNT(*) AS n FROM courses WHERE teacher_id = ? AND status = 'open'").get(teacherId).n,
      students: money.students, fees: money.fees, paid: money.paid,
      taught: taught.length, upcoming: sessions.length - taught.length,
      attendance_rate: marked ? Math.round((present / marked) * 100) : null,
      notes: db.prepare('SELECT COUNT(*) AS n FROM progress_notes WHERE teacher_id = ?').get(teacherId).n,
    };
  }

  app.get('/api/admin/teachers/:id/detail', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    const t = db.prepare('SELECT u.id, u.name, u.email, u.phone, tp.status FROM teacher_profiles tp JOIN users u ON u.id = tp.user_id WHERE tp.user_id = ?').get(id);
    if (!t) return fail(res, 404, 'Không tìm thấy giáo viên');
    const courses = db.prepare(`
      SELECT c.*, ct.name AS court,
             (SELECT COUNT(*) FROM class_sessions s WHERE s.course_id = c.id AND s.status = 'scheduled') AS sessions,
             (SELECT COUNT(*) FROM class_sessions s WHERE s.course_id = c.id AND s.status = 'scheduled' AND s.date >= ?) AS upcoming
      FROM courses c JOIN courts ct ON ct.id = c.court_id WHERE c.teacher_id = ? ORDER BY c.id DESC`).all(localDate(), id)
      .map((x) => ({ ...x, taken: courseTaken(x.id) }));
    const sessions = db.prepare(`
      SELECT s.id, s.course_id, s.date, s.start_hour, s.end_hour, s.kind, COALESCE(c.title, s.title) AS title, ct.name AS court,
             COALESCE(c.capacity, s.capacity) AS capacity, (SELECT COUNT(*) FROM attendance a WHERE a.session_id = s.id) AS marked
      FROM class_sessions s LEFT JOIN courses c ON c.id = s.course_id JOIN courts ct ON ct.id = s.court_id
      WHERE s.teacher_id = ? AND s.status = 'scheduled' AND s.date >= local_date(-30)
      ORDER BY s.date, s.start_hour LIMIT 60`).all(id).map((s) => ({ ...s, students: sessionRoster(s).length }));
    res.json({ teacher: t, stats: teacherStats(id), courses, sessions });
  });

  app.delete('/api/admin/courses/:id', requireAdmin, (req, res) => {
    const course = db.prepare("SELECT * FROM courses WHERE id = ? AND status = 'open'").get(Number(req.params.id));
    if (!course) return fail(res, 404, 'Không tìm thấy khóa học');
    const n = cancelCourse(course, clean(req.body?.reason, 200), true);
    res.json({ ok: true, cancelled_sessions: n });
  });

  app.get('/api/admin/students', requireAdmin, (req, res) => {
    const rows = db.prepare(`
      SELECT s.id, s.name, s.birth_year, s.level, s.note, s.created_at,
             u.id AS parent_id, u.name AS parent_name, u.phone AS parent_phone, u.email AS parent_email,
             (SELECT COUNT(*) FROM enrollments e WHERE e.student_id = s.id AND e.status = 'active') AS active,
             (SELECT COUNT(*) FROM enrollments e WHERE e.student_id = s.id AND e.status = 'active' AND e.paid_amount < e.fee) AS unpaid,
             (SELECT COUNT(*) FROM attendance a WHERE a.student_id = s.id AND a.status = 'present') AS present,
             (SELECT COUNT(*) FROM attendance a WHERE a.student_id = s.id) AS marked,
             (SELECT MAX(created_at) FROM progress_notes n WHERE n.student_id = s.id) AS last_note
      FROM students s JOIN users u ON u.id = s.parent_id ORDER BY s.id DESC`).all();
    res.json(rows);
  });

  app.get('/api/admin/students/:id/record', requireAdmin, (req, res) => {
    const s = db.prepare('SELECT * FROM students WHERE id = ?').get(Number(req.params.id));
    if (!s) return fail(res, 404, 'Không tìm thấy học sinh');
    const parent = db.prepare('SELECT id, name, phone, email FROM users WHERE id = ?').get(s.parent_id);
    res.json({ ...studentRecord(s), parent });
  });

  // Pay-at-the-counter: admin records that the fee was collected
  app.post('/api/admin/enrollments/:id/paid', requireAdmin, (req, res) => {
    const e = db.prepare('SELECT * FROM enrollments WHERE id = ?').get(Number(req.params.id));
    if (!e || e.status === 'cancelled') return fail(res, 404, 'Không tìm thấy đăng ký');
    tx(() => {
      db.prepare("UPDATE enrollments SET paid_amount = fee, status = 'active', hold_until = NULL WHERE id = ?").run(e.id);
    });
    if (e.status === 'pending_payment') onEnrollmentActive(e.id);
    res.json({ ok: true });
  });

  app.delete('/api/admin/enrollments/:id', requireAdmin, (req, res) => {
    const e = db.prepare(`
      SELECT e.*, s.name AS student, COALESCE(c.title, cs.title, 'Buổi học 1-1') AS title, COALESCE(c.teacher_id, cs.teacher_id) AS teacher_id
      FROM enrollments e JOIN students s ON s.id = e.student_id
      LEFT JOIN courses c ON c.id = e.course_id LEFT JOIN class_sessions cs ON cs.id = e.session_id WHERE e.id = ?`).get(Number(req.params.id));
    if (!e || e.status === 'cancelled') return fail(res, 404, 'Không tìm thấy đăng ký');
    db.prepare("UPDATE enrollments SET status = 'cancelled' WHERE id = ?").run(e.id);
    const reason = clean(req.body?.reason, 200);
    notify.notifyUsers([e.parent_id], { type: 'enroll.cancelled', view: 'learn', title: `❌ Đăng ký lớp của ${e.student} đã bị hủy`, body: `${e.title}${reason ? ` — ${reason}` : ''}${e.paid_amount ? ' · liên hệ sân để hoàn học phí' : ''}` });
    notify.notifyUsers([e.teacher_id], { type: 'enroll.cancelled', view: 'learn', title: `➖ ${e.student} đã bị hủy khỏi lớp`, body: e.title });
    res.json({ ok: true });
  });

  return { teacherStatus, settleEnrollment, cancelSessionById };
};
