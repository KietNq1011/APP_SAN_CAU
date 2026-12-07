// Growth features on the client: vouchers, weekly repeat booking, refer-a-friend.
// Loaded after app.js and uses its helpers ($, api, run, toast, money, esc, pending, bookingPolicy...).

// ---------- booking dialog: weekly repeat + voucher ----------
const bookState = { weeks: 1, voucher: null }; // voucher = { code, discount, description }
const shortDM = (iso) => { const d = parseDate(iso); return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}`; };
const plusWeeks = (iso, k) => { const d = parseDate(iso); d.setDate(d.getDate() + 7 * k); return toISO(d); };

$('#book-weeks').innerHTML = Array.from({ length: 11 }, (_, i) => i + 2)
  .map((n) => `<option value="${n}" ${n === 4 ? 'selected' : ''}>${n} tuần</option>`).join('');

// Weeks that stay inside "book up to N days ahead" (admins: no limit). The server enforces the same rule.
function maxBookWeeks() {
  const ahead = bookingPolicy.max_days_ahead;
  if (!pending || !ahead || state.user?.role === 'admin') return 12;
  const today = parseDate(toISO(new Date()));
  const days = Math.round((parseDate(pending.date) - today) / 86_400_000);
  return Math.max(1, Math.min(12, Math.floor((ahead - days) / 7) + 1));
}

function resetBookExtras() {
  bookState.weeks = 1;
  bookState.voucher = null;
  const max = maxBookWeeks();
  for (const o of $('#book-weeks').options) o.disabled = Number(o.value) > max;
  $('#book-repeat').disabled = max < 2;
  $('#book-repeat').closest('label').title = max < 12
    ? `Chỉ nhận đặt trước tối đa ${bookingPolicy.max_days_ahead} ngày — từ ngày này đặt cố định được ${max} tuần` : '';
  $('#book-repeat').checked = false;
  $('#book-weeks-wrap').hidden = true;
  $('#book-weeks').value = String(Math.max(2, Math.min(4, max)));
  $('#book-voucher').value = '';
  voucherMsg('#book-voucher-msg');
  renderBookTotal();
  run(loadVoucherChips);
}

const bookGross = () => pending.price * bookState.weeks;
const bookExtras = () => ({ repeat_weeks: bookState.weeks, voucher_code: bookState.voucher?.code || undefined });

function voucherMsg(sel, text = '', ok = true) {
  const el = $(sel);
  el.hidden = !text;
  el.className = `voucher-msg ${ok ? 'ok' : 'bad'}`;
  el.innerHTML = text;
}

function renderBookTotal() {
  if (!pending) return;
  const { weeks, voucher } = bookState;
  const gross = bookGross();
  const disc = voucher?.discount || 0;
  const rows = [];
  if (weeks > 1) rows.push(`<span>Số buổi</span><b>${weeks} buổi × ${money(pending.price)}</b>`);
  if (disc) rows.push(`<span>Tạm tính</span><b>${money(gross)}</b>`, `<span>🎟️ Mã ${esc(voucher.code)}</span><b class="discount">−${money(disc)}</b>`);
  $('#book-total').hidden = !rows.length;
  $('#book-total').innerHTML = rows.length ? `${rows.join('')}<span class="total">Cần trả</span><b class="price total">${money(gross - disc)}</b>` : '';
  const dates = Array.from({ length: weeks }, (_, k) => plusWeeks(pending.date, k));
  $('#book-repeat-info').hidden = weeks < 2;
  $('#book-repeat-info').innerHTML = weeks < 2 ? '' : `📅 Cùng giờ mỗi ${parseDate(pending.date).toLocaleDateString('vi-VN', { weekday: 'long' })}: ${dates.map(shortDM).join(', ')}. Tuần nào đã có người đặt, hệ thống sẽ hỏi trước khi bỏ qua.`;
  const note = payNote(gross - disc);
  $('#book-pay').innerHTML = note;
  $('#book-pay').hidden = !note;
  $('#book-split').textContent = `💸 Chia đều: ~${money(Math.round((gross - disc) / weeks / MAX[$('#book-type').value]))}/người/buổi (${MAX[$('#book-type').value]} người)`;
}

async function applyBookVoucher(code, silent = false) {
  code = String(code || '').trim().toUpperCase();
  if (!code) { bookState.voucher = null; voucherMsg('#book-voucher-msg'); return renderBookTotal(); }
  try {
    const r = await api('/api/vouchers/check', { method: 'POST', body: { code, amount: bookGross(), kind: 'booking' } });
    bookState.voucher = { code: r.code, discount: r.discount, description: r.description };
    $('#book-voucher').value = r.code;
    voucherMsg('#book-voucher-msg', `✅ ${esc(r.description)} — bạn được giảm <b>${money(r.discount)}</b> <button type="button" class="link-btn plain" id="btn-book-voucher-clear">Bỏ mã</button>`);
  } catch (err) {
    bookState.voucher = null;
    voucherMsg('#book-voucher-msg', `⚠️ ${esc(err.message)}`, false);
    if (silent) toast(`Mã giảm giá không còn áp dụng: ${err.message}`, true);
  }
  renderBookTotal();
}

async function loadVoucherChips() {
  const list = (await api('/api/me/vouchers')).filter((v) => v.applies_to !== 'course');
  $('#book-voucher-chips').innerHTML = list.length
    ? `<small class="muted">Ưu đãi của bạn:</small>${list.map((v) => `<button type="button" class="voucher-chip" data-voucher-chip="${esc(v.code)}" title="${esc(v.description)}">🎟️ ${esc(v.code)}<small>${esc(v.description)}</small></button>`).join('')}`
    : '';
}

$('#book-repeat').addEventListener('change', (e) => {
  $('#book-weeks-wrap').hidden = !e.target.checked;
  bookState.weeks = e.target.checked ? Number($('#book-weeks').value) : 1;
  bookState.voucher ? applyBookVoucher(bookState.voucher.code, true) : renderBookTotal();
});
$('#book-weeks').addEventListener('change', (e) => {
  bookState.weeks = Number(e.target.value);
  bookState.voucher ? applyBookVoucher(bookState.voucher.code, true) : renderBookTotal();
});
$('#book-type').addEventListener('change', renderBookTotal);
$('#book-voucher').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); applyBookVoucher(e.target.value); } });

// ---------- enroll dialog: voucher on tuition ----------
let enrollV = null;
function resetEnrollVoucher() {
  enrollV = null;
  $('#enroll-voucher').value = '';
  voucherMsg('#enroll-voucher-msg');
}
const enrollVoucher = () => enrollV?.code || undefined;
async function applyEnrollVoucher(code) {
  code = String(code || '').trim().toUpperCase();
  if (!code) { enrollV = null; return voucherMsg('#enroll-voucher-msg'); }
  try {
    const r = await api('/api/vouchers/check', { method: 'POST', body: { code, amount: enrollTarget.fee, kind: 'course' } });
    enrollV = { code: r.code };
    $('#enroll-voucher').value = r.code;
    voucherMsg('#enroll-voucher-msg', `✅ Giảm <b>${money(r.discount)}</b> — học phí còn <b>${money(r.total)}</b>`);
  } catch (err) {
    enrollV = null;
    voucherMsg('#enroll-voucher-msg', `⚠️ ${esc(err.message)}`, false);
  }
}
$('#enroll-voucher').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); applyEnrollVoucher(e.target.value); } });

// ---------- refer a friend ----------
const INVITE_KEY = 'sancau_ref';
const inviteLink = (code) => `${location.origin}/r/${encodeURIComponent(code)}`; // share.js adds the link preview

function captureInvite() {
  const q = new URLSearchParams(location.search);
  const code = q.get('ref');
  if (code) {
    try { localStorage.setItem(INVITE_KEY, code); } catch { /* private mode */ }
    q.delete('ref');
    history.replaceState(null, '', location.pathname + (q.toString() ? `?${q}` : '') + location.hash);
  }
  let saved = code;
  try { saved = saved || localStorage.getItem(INVITE_KEY); } catch { /* ignore */ }
  if (!saved || state.user) return;
  $('#reg-ref-code').value = saved;
  run(async () => {
    try {
      const r = await api(`/api/referral/${encodeURIComponent(saved)}`);
      const gift = r.friend_amount ? ` Đăng ký để nhận mã giảm <b>${money(r.friend_amount)}</b> cho lượt đặt sân đầu tiên.` : '';
      $('#reg-ref').innerHTML = `🎁 <b>${esc(r.name)}</b> đã mời bạn tham gia.${gift}`;
      $('#reg-ref').hidden = false;
      if (code) toast(`🎁 ${r.name} mời bạn tham gia${r.friend_amount ? ` — nhận mã giảm ${money(r.friend_amount)} khi đăng ký` : ''}`);
    } catch { clearInvite(); }
  });
}

function clearInvite() {
  try { localStorage.removeItem(INVITE_KEY); } catch { /* ignore */ }
  $('#reg-ref-code').value = '';
  $('#reg-ref').hidden = true;
}

async function loadOffers() {
  const [ref, vouchers] = await Promise.all([api('/api/me/referral'), api('/api/me/vouchers')]);
  const link = inviteLink(ref.code);
  const refBlock = ref.enabled
    ? `<div class="offer-ref">
        <h4>🎁 Mời bạn bè cùng chơi</h4>
        <p class="muted small">${ref.friend_amount ? `Bạn bè đăng ký qua link nhận mã giảm <b>${money(ref.friend_amount)}</b>. ` : ''}${ref.referrer_amount ? `Bạn nhận mã giảm <b>${money(ref.referrer_amount)}</b> khi bạn ấy đặt sân lần đầu.` : ''}</p>
        <span class="input-row"><input id="ref-link" readonly value="${esc(link)}"><button type="button" class="ghost" id="btn-ref-copy">Sao chép</button></span>
        <div class="share-row">
          ${useShareSheet() ? '<button type="button" class="primary" id="btn-ref-share">📤 Chia sẻ</button>' : ''}
          <a class="btn-link outline" target="_blank" rel="noopener" href="https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(link)}">Facebook</a>
        </div>
        <p class="muted small">Đã mời: <b>${ref.joined}</b> người · đã đặt sân: <b>${ref.rewarded}</b></p>
      </div>`
    : '<p class="muted">Chương trình giới thiệu bạn bè hiện chưa mở.</p>';
  const list = vouchers.length
    ? vouchers.map((v) => `<div class="voucher-card"><b>🎟️ ${esc(v.code)}</b>${v.personal ? '<span class="badge">Của riêng bạn</span>' : ''}<small>${esc(v.description)}</small><small class="muted">${v.applies_to === 'course' ? 'Dùng khi đăng ký học' : 'Nhập khi xác nhận đặt sân'}</small></div>`).join('')
    : '<p class="muted small">Bạn chưa có mã giảm giá nào.</p>';
  $('#profile-offers').innerHTML = `${refBlock}<h4 class="sub-title">Mã giảm giá của bạn</h4><div class="voucher-list">${list}</div>`;
}

// ---------- admin: promotions ----------
let adminVouchers = [];
const V_SOURCE = { admin: 'Khuyến mãi', referral_friend: '🎁 Quà bạn mới', referral_reward: '🎁 Quà giới thiệu' };
const V_APPLIES = { booking: 'Đặt sân', course: 'Học phí', all: 'Tất cả' };

async function loadPromo() {
  const [vouchers, ref] = await Promise.all([api('/api/admin/vouchers'), api('/api/admin/referral')]);
  adminVouchers = vouchers;
  const own = vouchers.filter((v) => v.source === 'admin');
  const gifts = vouchers.filter((v) => v.source !== 'admin');
  $('#admin-vouchers').innerHTML = own.length
    ? `<thead><tr><th>Mã</th><th>Ưu đãi</th><th>Áp dụng</th><th>Đã dùng</th><th>Đã giảm</th><th>Trạng thái</th><th></th></tr></thead><tbody>${
      own.map((v) => `<tr>
        <td><b>${esc(v.code)}</b>${v.listed ? '<br><small class="muted">👁 Hiện cho khách</small>' : ''}</td>
        <td>${esc(v.summary)}${v.description ? `<br><small class="muted">${esc(v.description)}</small>` : ''}</td>
        <td>${V_APPLIES[v.applies_to]}</td>
        <td>${v.used}${v.usage_limit ? ` / ${v.usage_limit}` : ''}</td>
        <td>${money(v.discounted)}</td>
        <td>${v.active ? '<span class="change add">Đang bật</span>' : '<span class="change deactivate">Đã tắt</span>'}</td>
        <td class="row-actions"><button class="ghost" data-voucher-edit="${v.id}">Sửa</button><button class="ghost danger" data-voucher-del="${v.id}">Xóa</button></td>
      </tr>`).join('')}</tbody>`
    : `<tbody><tr><td>${empty('Chưa có mã giảm giá nào.')}</td></tr></tbody>`;

  const f = $('#form-referral');
  if (!f.contains(document.activeElement)) {
    f.enabled.checked = ref.enabled;
    f.friend_amount.value = ref.friend_amount;
    f.referrer_amount.value = ref.referrer_amount;
    f.valid_days.value = ref.valid_days;
  }
  const giftUsed = gifts.filter((v) => v.used).length;
  $('#referral-top').innerHTML = `<p class="muted small">Đã tặng <b>${gifts.length}</b> mã quà · đã dùng <b>${giftUsed}</b> · tổng giảm <b>${money(gifts.reduce((a, v) => a + v.discounted, 0))}</b></p>${
    ref.top.length ? `<h4 class="sub-title">Người giới thiệu nhiều nhất</h4><div class="table-wrap"><table class="data"><thead><tr><th>Người dùng</th><th>Đã mời</th><th>Đã đặt sân</th></tr></thead><tbody>${
      ref.top.map((t) => `<tr><td>${esc(t.name)}</td><td>${t.joined}</td><td>${t.rewarded || 0}</td></tr>`).join('')}</tbody></table></div>` : ''}`;
}

function fillVoucherForm(v) {
  const f = $('#form-voucher');
  f.reset();
  f.id.value = v?.id || '';
  if (v) {
    for (const k of ['code', 'type', 'value', 'max_discount', 'min_amount', 'applies_to', 'usage_limit', 'per_user_limit', 'description']) f[k].value = v[k] ?? '';
    f.valid_from.value = v.valid_from || '';
    f.valid_to.value = v.valid_to || '';
    f.first_booking_only.checked = !!v.first_booking_only;
    f.listed.checked = !!v.listed;
    f.active.checked = !!v.active;
    f.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
  $('#btn-voucher-save').textContent = v ? '💾 Lưu thay đổi' : '➕ Tạo mã';
  $('#btn-voucher-reset').hidden = !v;
}

$('#form-voucher').addEventListener('submit', (e) => {
  e.preventDefault();
  const f = e.target;
  const body = {
    code: f.code.value, type: f.type.value, value: Number(f.value.value), max_discount: Number(f.max_discount.value || 0),
    min_amount: Number(f.min_amount.value || 0), applies_to: f.applies_to.value, valid_from: f.valid_from.value || null,
    valid_to: f.valid_to.value || null, usage_limit: Number(f.usage_limit.value || 0), per_user_limit: Number(f.per_user_limit.value || 0),
    description: f.description.value, first_booking_only: f.first_booking_only.checked, listed: f.listed.checked, active: f.active.checked,
  };
  const id = f.id.value;
  run(async () => {
    await api(id ? `/api/admin/vouchers/${id}` : '/api/admin/vouchers', { method: id ? 'PUT' : 'POST', body });
    toast(id ? 'Đã lưu mã giảm giá' : `Đã tạo mã ${body.code.toUpperCase()}`);
    fillVoucherForm(null);
    loadPromo();
  });
});

$('#form-referral').addEventListener('submit', (e) => {
  e.preventDefault();
  const f = e.target;
  const body = { enabled: f.enabled.checked, friend_amount: Number(f.friend_amount.value || 0), referrer_amount: Number(f.referrer_amount.value || 0), valid_days: Number(f.valid_days.value || 30) };
  run(async () => { await api('/api/admin/referral', { method: 'PUT', body }); document.activeElement?.blur(); toast('Đã lưu chương trình giới thiệu'); loadPromo(); });
});

document.addEventListener('click', (e) => {
  const t = e.target.closest('button, a');
  if (!t) return;
  const d = t.dataset;
  if (t.id === 'btn-book-voucher') applyBookVoucher($('#book-voucher').value);
  else if (t.id === 'btn-book-voucher-clear') { $('#book-voucher').value = ''; applyBookVoucher(''); }
  else if (d.voucherChip) applyBookVoucher(d.voucherChip);
  else if (t.id === 'btn-enroll-voucher') applyEnrollVoucher($('#enroll-voucher').value);
  else if (t.id === 'btn-ref-copy') navigator.clipboard?.writeText($('#ref-link').value).then(() => toast('Đã sao chép link giới thiệu'), () => $('#ref-link').select());
  else if (t.id === 'btn-ref-share') navigator.share({ title: 'Đặt sân cầu lông & ghép kèo', text: 'Vào đây đặt sân cầu lông, tìm bạn đánh cùng nhé!', url: $('#ref-link').value }).catch(() => {});
  else if (d.voucherEdit) fillVoucherForm(adminVouchers.find((v) => v.id === Number(d.voucherEdit)));
  else if (t.id === 'btn-voucher-reset') fillVoucherForm(null);
  else if (d.voucherDel) {
    if (confirm('Xóa mã này? Mã đã có người dùng sẽ chỉ bị tắt để giữ lịch sử.')) {
      run(async () => { const r = await api(`/api/admin/vouchers/${d.voucherDel}`, { method: 'DELETE' }); toast(r.deactivated ? 'Mã đã có người dùng — đã tắt mã' : 'Đã xóa mã'); loadPromo(); });
    }
  }
});

// ---------- court reviews ----------
let reviewedCourts = new Set(); // courts this player already reviewed
let reviewOffered = new Set(); // "review" button shown once per court in the schedule
function canReview(b) {
  if (b.purpose === 'class' || b.status !== 'confirmed' || !b.court_id) return false;
  if (reviewedCourts.has(b.court_id) || reviewOffered.has(b.court_id)) return false;
  reviewOffered.add(b.court_id);
  return true;
}

const starText = (n) => '★'.repeat(n) + '☆'.repeat(5 - n);
const reviewDraft = { courtId: null, stars: 0 };
const sqlDate = (s) => new Date(s.replace(' ', 'T') + 'Z').toLocaleDateString('vi-VN');

async function loadCourtReviews(courtId, focus = false) {
  const r = await api(`/api/courts/${courtId}/reviews`);
  const box = $('#court-reviews');
  if (!box) return;
  reviewDraft.courtId = courtId;
  reviewDraft.stars = r.mine?.stars || 0;
  const max = Math.max(1, ...r.dist);
  const summary = r.count
    ? `<div class="review-summary">
        <div class="review-score"><strong>${r.avg.toLocaleString('vi-VN')}</strong><span class="stars">${starText(Math.round(r.avg))}</span><small>${r.count} đánh giá</small></div>
        <div class="review-bars">${[5, 4, 3, 2, 1].map((s) => `<div><span>${s}★</span><i><b style="width:${(r.dist[s - 1] / max) * 100}%"></b></i><em>${r.dist[s - 1]}</em></div>`).join('')}</div>
      </div>`
    : '<p class="muted">Chưa có đánh giá nào cho sân này.</p>';
  const form = r.can_review
    ? `<form id="form-review" class="review-form">
        <b>${r.mine ? 'Sửa đánh giá của bạn' : 'Bạn đã chơi ở đây — chấm điểm sân nhé'}</b>
        <div class="star-pick" role="radiogroup" aria-label="Số sao">${[1, 2, 3, 4, 5].map((s) => `<button type="button" class="star ${s <= reviewDraft.stars ? 'on' : ''}" data-star="${s}" aria-label="${s} sao">★</button>`).join('')}</div>
        <textarea name="comment" maxlength="500" rows="2" placeholder="Mặt sân, ánh sáng, chỗ để xe, thái độ phục vụ... (không bắt buộc)">${esc(r.mine?.comment || '')}</textarea>
        <div class="row-actions"><button type="submit" class="primary">${r.mine ? 'Lưu đánh giá' : 'Gửi đánh giá'}</button>${r.mine ? '<button type="button" class="ghost danger" data-review-del>Xóa</button>' : ''}</div>
        ${r.mine?.hidden ? '<small class="muted">Đánh giá này đang bị quản trị viên ẩn.</small>' : ''}
      </form>`
    : state.user ? '<p class="muted small">Bạn có thể đánh giá sau khi đặt và chơi ở sân này.</p>' : '';
  const items = r.items.map((x) => `<div class="review">
      <div class="review-head"><b>${esc(x.name)}</b><span class="stars">${starText(x.stars)}</span><small class="muted">${sqlDate(x.updated_at)}</small></div>
      ${x.comment ? `<p>${esc(x.comment)}</p>` : ''}
      ${x.reply ? `<p class="review-reply">💬 <b>Sân phản hồi:</b> ${esc(x.reply)}</p>` : ''}
    </div>`).join('');
  box.innerHTML = `<h4 class="sub-title">⭐ Đánh giá từ người chơi</h4>${summary}${form}<div class="review-list">${items}</div>`;
  if (focus) (box.querySelector('#form-review') || box).scrollIntoView({ block: 'center', behavior: 'smooth' });
}

document.addEventListener('submit', (e) => {
  if (e.target.id !== 'form-review') return;
  e.preventDefault();
  if (!reviewDraft.stars) return toast('Hãy chọn số sao', true);
  run(async () => {
    await api(`/api/courts/${reviewDraft.courtId}/reviews`, { method: 'POST', body: { stars: reviewDraft.stars, comment: e.target.comment.value } });
    reviewedCourts.add(reviewDraft.courtId);
    toast('Cảm ơn bạn đã đánh giá!');
    await loadCourtReviews(reviewDraft.courtId);
    if (state.view === 'mine') loadMine();
  });
});

// ---------- admin: reviews ----------
async function loadAdminReviews() {
  const list = await api('/api/admin/reviews');
  $('#admin-reviews').innerHTML = list.length
    ? `<thead><tr><th>Sân</th><th>Người chơi</th><th>Đánh giá</th><th>Phản hồi của sân</th><th></th></tr></thead><tbody>${
      list.map((r) => `<tr class="${r.hidden ? 'is-hidden' : ''}">
        <td><b>${esc(r.court)}</b><br><small class="muted">${sqlDate(r.updated_at)}</small></td>
        <td>${esc(r.user)}<br><small class="muted">${esc(r.phone || '')}</small></td>
        <td><span class="stars">${starText(r.stars)}</span>${r.comment ? `<br>${esc(r.comment)}` : ''}${r.hidden ? '<br><span class="change deactivate">Đang ẩn</span>' : ''}</td>
        <td><span class="input-row"><input data-reply-input="${r.id}" maxlength="500" value="${esc(r.reply)}" placeholder="Trả lời khách (hiện công khai)"><button class="ghost" data-review-reply="${r.id}">Gửi</button></span></td>
        <td><button class="ghost ${r.hidden ? '' : 'danger'}" data-review-hide="${r.id}|${r.hidden ? 0 : 1}">${r.hidden ? 'Hiện lại' : 'Ẩn'}</button></td>
      </tr>`).join('')}</tbody>`
    : `<tbody><tr><td>${empty('Chưa có đánh giá nào.')}</td></tr></tbody>`;
}

document.addEventListener('click', (e) => {
  const t = e.target.closest('button');
  if (!t) return;
  const d = t.dataset;
  if (d.star) {
    reviewDraft.stars = Number(d.star);
    t.parentElement.querySelectorAll('.star').forEach((s) => s.classList.toggle('on', Number(s.dataset.star) <= reviewDraft.stars));
  } else if ('reviewDel' in d) {
    if (confirm('Xóa đánh giá của bạn?')) run(async () => { await api(`/api/courts/${reviewDraft.courtId}/reviews/mine`, { method: 'DELETE' }); reviewedCourts.delete(reviewDraft.courtId); toast('Đã xóa đánh giá'); loadCourtReviews(reviewDraft.courtId); });
  } else if (d.reviewHide) {
    const [id, on] = d.reviewHide.split('|');
    run(async () => { await api(`/api/admin/reviews/${id}`, { method: 'PUT', body: { hidden: on === '1' } }); toast(on === '1' ? 'Đã ẩn đánh giá' : 'Đã hiện lại'); loadAdminReviews(); });
  } else if (d.reviewReply) {
    const reply = document.querySelector(`[data-reply-input="${d.reviewReply}"]`).value;
    run(async () => { await api(`/api/admin/reviews/${d.reviewReply}`, { method: 'PUT', body: { reply } }); toast('Đã lưu phản hồi'); loadAdminReviews(); });
  }
});

// ---------- share links (/s/, /k/, /c/, /r/ carry link-preview tags, then open the app here) ----------
const SHARE_PATH = { court: 's', match: 'k', course: 'c' };
const SHARE_TEXT = { court: 'Xem sân cầu lông này nhé:', match: 'Vào kèo cầu lông cùng mình nhé!', course: 'Khóa học cầu lông này hay nè:' };

// Phones get the system share sheet (Zalo, Messenger...); desktops just copy the link
const useShareSheet = () => !!navigator.share && matchMedia('(pointer: coarse)').matches;
async function shareUrl(url, text) {
  if (useShareSheet()) {
    try { await navigator.share({ text, url }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  try {
    await navigator.clipboard.writeText(url);
    toast('Đã sao chép link — dán vào Zalo, Facebook hoặc Messenger để gửi bạn bè');
  } catch {
    prompt('Sao chép link này:', url);
  }
}
const shareItem = (kind, id) => (track('share', id), shareUrl)(`${location.origin}/${SHARE_PATH[kind]}/${id}`, SHARE_TEXT[kind]);

// Deep links arrive as /#court=ID, /#match=ID, /#course=ID or /#view=matches|learn
function readDeepLink() {
  const h = new URLSearchParams(location.hash.slice(1));
  if (h.has('pay')) return null; // payment return is handled separately
  const d = { court: Number(h.get('court')) || null, match: Number(h.get('match')) || null, course: Number(h.get('course')) || null, view: h.get('view') };
  if (!d.court && !d.match && !d.course && !d.view) return null;
  history.replaceState(null, '', location.pathname + location.search);
  if (d.match) state.view = 'matches';
  else if (d.course) { state.view = 'learn'; learnTab = 'catalog'; }
  else if (['book', 'matches', 'learn', 'mine', 'admin'].includes(d.view)) state.view = d.view;
  return d;
}

async function waitFor(sel, ms = 4000) {
  for (let t = 0; t < ms; t += 150) {
    const el = document.querySelector(sel);
    if (el) return el;
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
}

async function openDeepLink(d) {
  if (!d) return;
  if (d.court) return run(() => openCourtInfo(d.court));
  const sel = d.match ? `#match-${d.match}` : d.course ? `#course-${d.course}` : null;
  if (!sel) return;
  if (d.match && $('#f-available')?.checked) { $('#f-available').checked = false; run(loadMatches); }
  const el = await waitFor(sel);
  if (!el) return toast(d.match ? 'Kèo này không còn mở hoặc đã diễn ra' : 'Khóa học này không còn mở đăng ký', true);
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el.classList.add('flash');
  setTimeout(() => el.classList.remove('flash'), 2600);
}

document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-share]');
  if (!t) return;
  const [kind, id] = t.dataset.share.split('|');
  shareItem(kind, Number(id));
});

// ---------- installable app (PWA) ----------
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
let installEvt = null;

if ('serviceWorker' in navigator) {
  addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => { /* e.g. http on a LAN address */ }));
}
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; $('#btn-install').hidden = false; });
addEventListener('appinstalled', () => { installEvt = null; $('#btn-install').hidden = true; toast('Đã cài SânCầu vào máy 🎉'); });
// iPhone/iPad Safari has no install prompt: show the button with instructions instead
if (isIOS() && !isStandalone()) $('#btn-install').hidden = false;

$('#btn-install').addEventListener('click', async () => {
  if (installEvt) {
    installEvt.prompt();
    await installEvt.userChoice.catch(() => null);
    installEvt = null;
    $('#btn-install').hidden = true;
  } else if (isIOS()) {
    alert('Cài SânCầu trên iPhone/iPad:\n\n1. Mở trang này bằng Safari\n2. Bấm nút Chia sẻ (ô vuông có mũi tên ↑)\n3. Chọn “Thêm vào MH chính”');
  }
});

// Deep links while the app is already open (e.g. tapping a push notification)
addEventListener('hashchange', () => {
  const d = readDeepLink();
  if (!d) return;
  show(state.view);
  openDeepLink(d);
});

// ---------- Web Push ----------
const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const b64ToBytes = (s) => {
  const raw = atob((s + '='.repeat((4 - (s.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
};
async function currentSub() {
  if (!pushSupported()) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  return reg ? reg.pushManager.getSubscription() : null;
}

async function renderPushBox() {
  const box = $('#push-box');
  if (!state.user) { box.hidden = true; return; }
  box.hidden = false;
  if (!pushSupported()) {
    box.innerHTML = isIOS() && !isStandalone()
      ? '📱 Muốn nhận thông báo trên iPhone? Bấm <b>📲 Cài app</b> (Thêm vào MH chính) rồi mở app để bật.'
      : '<span class="muted">Trình duyệt này không hỗ trợ thông báo đẩy.</span>';
    return;
  }
  if (Notification.permission === 'denied') {
    box.innerHTML = '<span class="muted">🔕 Bạn đã chặn thông báo cho trang này — mở cài đặt trang web của trình duyệt để cho phép lại.</span>';
    return;
  }
  const sub = await currentSub();
  box.innerHTML = sub
    ? '✅ Thiết bị này đang nhận thông báo. <button type="button" class="link-btn plain" id="btn-push-test">Gửi thử</button> · <button type="button" class="link-btn plain" id="btn-push-off">Tắt</button>'
    : '<button type="button" class="primary" id="btn-push-on">📱 Bật thông báo trên thiết bị này</button><small class="muted">Nhận tin đặt sân, kèo, nhắc giờ chơi cả khi đã đóng trang.</small>';
}

async function enablePush() {
  const { enabled, key } = await api('/api/push/key');
  if (!enabled) return toast('Quản trị viên đang tắt thông báo đẩy', true);
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') { renderPushBox(); return toast('Bạn chưa cho phép thông báo', true); }
  const reg = await navigator.serviceWorker.ready;
  const sub = (await reg.pushManager.getSubscription()) || (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(key) }));
  await api('/api/push/subscribe', { method: 'POST', body: { subscription: sub.toJSON() } });
  toast('Đã bật thông báo trên thiết bị này');
  renderPushBox();
}

async function disablePush() {
  const sub = await currentSub();
  if (sub) {
    await api('/api/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }).catch(() => {});
    await sub.unsubscribe().catch(() => {});
  }
  toast('Đã tắt thông báo trên thiết bị này');
  renderPushBox();
}

// On logout the device stops receiving this account's notices
async function pushForgetDevice() {
  try {
    const sub = await currentSub();
    if (sub) await api('/api/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } });
  } catch { /* logging out anyway */ }
}

document.addEventListener('click', (e) => {
  const t = e.target.closest('button');
  if (!t) return;
  if (t.id === 'btn-push-on') { t.disabled = true; t.textContent = '⏳ Đang bật...'; run(() => enablePush().finally(renderPushBox)); }
  else if (t.id === 'btn-push-off') run(disablePush);
  else if (t.id === 'btn-push-test') run(async () => { const r = await api('/api/push/test', { method: 'POST' }); toast(r.ok ? 'Đã gửi — thông báo sẽ hiện trong giây lát' : `Gửi lỗi: ${r.error}`, !r.ok); });
});

// ---------- admin: push settings ----------
async function loadPushAdmin() {
  const r = await api('/api/admin/push');
  const f = $('#form-push');
  if (!f.contains(document.activeElement)) { f.enabled.checked = r.enabled; f.subject.value = r.subject; }
  $('#push-stats').textContent = `${r.devices} thiết bị của ${r.users} người dùng đã bật${r.failing ? ` · ${r.failing} thiết bị gửi lỗi gần đây` : ''}.`;
}
$('#form-push').addEventListener('submit', (e) => {
  e.preventDefault();
  const f = e.target;
  run(async () => { await api('/api/admin/push', { method: 'PUT', body: { enabled: f.enabled.checked, subject: f.subject.value } }); document.activeElement?.blur(); toast('Đã lưu cài đặt thông báo đẩy'); loadPushAdmin(); });
});
