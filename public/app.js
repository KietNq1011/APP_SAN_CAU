const $ = (s) => document.querySelector(s);

const LEVELS = { beginner: 'Mới chơi', intermediate: 'Trung bình', advanced: 'Khá / giỏi' };
const LEVEL_ICON = { beginner: '🌱', intermediate: '🔥', advanced: '🏆' };
const TYPES = { single: 'Đánh đơn', double: 'Đánh đôi' };
const MAX = { single: 2, double: 4 };
const AVATAR_COLORS = ['#0f9f5a', '#2f6fed', '#e0662f', '#9b51e0', '#d63384', '#0e9aa7', '#c28a00', '#5b6b8c'];
const state = { user: null, view: 'book' };

// ---------- utils ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => Number(n).toLocaleString('vi-VN') + 'đ';
const pad = (n) => String(n).padStart(2, '0');
const rangeLabel = (start, end) => `${pad(start)}:00–${pad(end)}:00`;
const hourLabel = (h) => rangeLabel(h, h + 1);
const toISO = (d) => new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const today = () => toISO(new Date());
const parseDate = (s) => new Date(s + 'T00:00');
const fmtDate = (s) => parseDate(s).toLocaleDateString('vi-VN', { weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric' });
const isPast = (date, h) => new Date(`${date}T${pad(h)}:00`) <= new Date();
const empty = (msg) => `<p class="empty">${msg}</p>`;
const level = (lv) => `${LEVEL_ICON[lv]} ${LEVELS[lv]}`;

function initials(name) {
  const parts = String(name || '?').trim().split(/\s+/);
  return (parts.length > 1 ? parts[0][0] + parts[parts.length - 1][0] : parts[0].slice(0, 2)).toUpperCase();
}
const avatar = (id, name, size = '') =>
  `<span class="avatar ${size}" style="--av:${AVATAR_COLORS[id % AVATAR_COLORS.length]}" title="${esc(name)}">${esc(initials(name))}</span>`;

// Anonymous visit analytics: a random id kept in this browser (none when "Do Not Track" / GPC is on)
const VISITOR = (() => {
  if (navigator.globalPrivacyControl || navigator.doNotTrack === '1') return { id: null };
  try {
    let id = localStorage.getItem('sancau_vid');
    const isNew = !id;
    if (isNew) { id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => (b % 36).toString(36)).join('') + Date.now().toString(36); localStorage.setItem('sancau_vid', id); }
    return { id, isNew };
  } catch { return { id: null }; }
})();

function track(type, refId) {
  if (!VISITOR.id) return;
  const body = { vid: VISITOR.id, type, ref_id: refId };
  if (VISITOR.isNew) {
    const q = new URLSearchParams(location.search);
    body.first = { utm_source: q.get('utm_source'), utm_medium: q.get('utm_medium'), utm_campaign: q.get('utm_campaign'), referrer: document.referrer };
    VISITOR.isNew = false;
  }
  fetch('/api/track', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive: true }).catch(() => {});
}

async function api(url, { method = 'GET', body } = {}) {
  const res = await fetch(url, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(VISITOR.id ? { 'X-Visitor': VISITOR.id } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && state.user) { state.user = null; renderShell(); openAuth('Phiên đăng nhập đã hết hạn, vui lòng đăng nhập lại.'); }
    throw Object.assign(new Error(data.error || 'Có lỗi xảy ra'), { data, status: res.status });
  }
  return data;
}

let toastTimer;
function toast(msg, isError = false) {
  const el = $('#toast');
  el.textContent = msg;
  el.className = 'show' + (isError ? ' error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.className = ''), 3000);
}

async function run(fn) {
  try { await fn(); } catch (e) { toast(e.message, true); }
}

// ---------- shell ----------
const MEMBER_VIEWS = ['mine', 'admin'];

function renderShell() {
  const u = state.user;
  $('#nav-mine').hidden = !u;
  $('#nav-admin').hidden = u?.role !== 'admin';
  $('#guest-hero').hidden = !!u;
  $('#userbox').innerHTML = u
    ? `<button id="btn-bell" class="ghost bell" aria-label="Thông báo">🔔<span id="notice-badge" class="notice-badge" hidden></span></button>
       <button class="who ghost" data-open-profile title="Tài khoản của tôi">${avatar(u.id, u.name)}<div><b>${esc(u.name)}</b><small>${level(u.level)}</small></div></button>
       <button id="btn-logout" class="ghost">Đăng xuất</button>`
    : `<button class="ghost" data-open-auth="login">Đăng nhập</button>
       <button class="primary" data-open-auth="register">Đăng ký</button>`;
  if (!u && MEMBER_VIEWS.includes(state.view)) state.view = 'book';
  if (u?.role !== 'admin' && state.view === 'admin') state.view = 'book';
  if (u) setUnread(noticeUnread);
  else toggleNotices(false);
  connectLive(); // re-subscribe so personal notices follow the logged-in user
  if (u) run(async () => setUnread((await api('/api/notifications')).unread));
  show(state.view);
}

let lastTrackedView = null;
function show(view) {
  if (MEMBER_VIEWS.includes(view) && !state.user) {
    openAuth('Đăng nhập để xem lịch của bạn.', 'login', () => show(view));
    return;
  }
  if (view !== lastTrackedView) { lastTrackedView = view; track('pageview'); }
  state.view = view;
  document.querySelectorAll('main > section').forEach((s) => (s.hidden = s.id !== `view-${view}`));
  document.querySelectorAll('#nav button').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  const loaders = { book: loadGrid, matches: loadMatches, mine: loadMine, admin: loadAdmin, learn: loadLearn };
  if (loaders[view]) run(loaders[view]);
}
const reload = () => show(state.view);

// ---------- auth ----------
function switchAuth(tab) {
  $('#reg-otp').hidden = !bookingPolicy.require_phone_otp;
  document.querySelectorAll('[data-auth]').forEach((b) => b.classList.toggle('active', b.dataset.auth === tab));
  $('#form-login').hidden = tab !== 'login';
  $('#form-register').hidden = tab !== 'register';
  $('#form-forgot').hidden = tab !== 'forgot';
  $('#dlg-auth .tabs').hidden = tab === 'forgot';
  $('#auth-title').textContent = tab === 'forgot' ? 'Quên mật khẩu' : tab === 'register' ? 'Đăng ký' : 'Đăng nhập';
  if (tab === 'forgot') $('#auth-reason').textContent = 'Đặt lại mật khẩu bằng mã gửi tới số điện thoại.';
  $('#auth-error').textContent = '';
}

// Action to resume once the guest has logged in (e.g. the slot they clicked)
let afterLogin = null;

function openAuth(reason = '', tab = 'login', then = null) {
  afterLogin = then;
  $('#auth-reason').textContent = reason || 'Đăng nhập để đặt sân và tham gia kèo.';
  switchAuth(tab);
  if (!$('#dlg-auth').open) $('#dlg-auth').showModal();
}

// Runs `action` immediately when logged in, otherwise asks the guest to log in first
function requireLogin(reason, action) {
  if (state.user) return action();
  openAuth(reason, 'login', action);
}

async function authSubmit(url, form, extra = {}) {
  $('#auth-error').textContent = '';
  try {
    const { user } = await api(url, { method: 'POST', body: { ...Object.fromEntries(new FormData(form)), ...extra } });
    const next = afterLogin;
    afterLogin = null;
    state.user = user;
    form.reset();
    checkPhone();
    $('#dlg-auth').close();
    renderShell();
    toast(`Xin chào, ${user.name}!`);
    if (url === '/api/register') clearInvite();
    if (next) next();
  } catch (e) {
    $('#auth-error').textContent = e.message;
  }
}

// ---------- booking: date -> time range -> court ----------
// Selection is a half-open range [start, end) of consecutive hours
const pick = { start: null, end: null, courtId: null };
let avail = null; // last /api/availability response
const DAY_TYPES = { all: 'Mọi ngày', weekday: 'T2–T6', weekend: 'T7–CN' };

function renderDateChips() {
  const selected = $('#book-date').value;
  const base = parseDate(today());
  $('#date-chips').innerHTML = Array.from({ length: 14 }, (_, i) => {
    const d = new Date(base);
    d.setDate(base.getDate() + i);
    const iso = toISO(d);
    const dow = i === 0 ? 'Hôm nay' : i === 1 ? 'Mai' : d.toLocaleDateString('vi-VN', { weekday: 'short' });
    const weekend = [0, 6].includes(d.getDay());
    return `<button class="chip ${iso === selected ? 'active' : ''} ${weekend ? 'weekend' : ''}" data-date="${iso}">
      <small>${dow}</small><strong>${d.getDate()}</strong><small>Th ${d.getMonth() + 1}</small></button>`;
  }).join('');
}

const quoteAt = (courtId, h) => avail.quotes[courtId]?.[h] || null;

function slotState(courtId, h) {
  if (!quoteAt(courtId, h)) return { kind: 'closed' };
  const date = $('#book-date').value;
  const b = avail.bookings.find((x) => x.court_id === courtId && x.start_hour <= h && h < x.end_hour);
  if (!b) return isPast(date, h) ? { kind: 'past' } : { kind: 'free' };
  const mine = !!b.mine;
  if (b.match_id && b.players < MAX[b.type] && !isPast(date, b.start_hour)) return { kind: 'open', mine, b };
  return { kind: mine ? 'mine' : 'booked', b };
}

const hoursIn = (start, end) => Array.from({ length: end - start }, (_, i) => start + i);
const hasSelection = () => pick.start != null;
const selHours = () => (hasSelection() ? hoursIn(pick.start, pick.end) : []);
const freeFor = (courtId, start, end) => hoursIn(start, end).every((h) => slotState(courtId, h).kind === 'free');
const courtsFreeFor = (start, end) => avail.courts.filter((c) => freeFor(c.id, start, end));
const freeCourts = (h) => courtsFreeFor(h, h + 1);
const bandLabel = (band) => (band ? `Khung ${pad(band.start)}h–${pad(band.end)}h · ${DAY_TYPES[band.days]}` : 'Giá mặc định');
const rangePrice = (courtId, start, end) => hoursIn(start, end).reduce((sum, h) => sum + quoteAt(courtId, h).price, 0);

function clearSelection() {
  pick.start = pick.end = pick.courtId = null;
}

async function loadGrid({ live = false } = {}) {
  renderDateChips();
  avail = await api(`/api/availability?date=${$('#book-date').value}`);
  avail.allCourts = avail.courts;
  avail.courts = avail.allCourts.filter(courtMatches);
  applyCourtFilter();
  const hadCourt = pick.courtId != null;
  // drop a selection that is no longer bookable on any court (e.g. someone else just booked it)
  if (hasSelection() && !courtsFreeFor(pick.start, pick.end).length) clearSelection();
  if (pick.courtId != null && !(hasSelection() && freeFor(pick.courtId, pick.start, pick.end))) pick.courtId = null;
  if (live && hadCourt && pick.courtId == null && !$('#dlg-book').open) toast('Sân bạn đang chọn vừa có người đặt — vui lòng chọn lại', true);
  $('#price-legend').innerHTML = `<span class="surcharge-tag">📅 Bảng giá ${avail.weekend ? 'cuối tuần (T7–CN)' : 'ngày thường (T2–T6)'}</span>`;
  renderSlots();
  renderCourts();
  renderBookBar();
}

function renderSlots() {
  if (!avail.hours.length) { $('#slot-list').innerHTML = empty('Chưa có sân nào hoạt động.'); return; }
  if (!avail.courts.length) { $('#slot-list').innerHTML = noCourtMatch(); return; }
  $('#slot-list').innerHTML = avail.hours.map((h) => {
    const time = `<strong>${pad(h)}:00</strong>`;
    const openCourts = avail.courts.filter((c) => quoteAt(c.id, h));
    if (!openCourts.length) return `<button class="time past" disabled>${time}<small>Đóng cửa</small></button>`;
    if (isPast($('#book-date').value, h)) return `<button class="time past" disabled>${time}<small>Đã qua</small></button>`;
    const free = freeCourts(h);
    if (!free.length) {
      const hasOpenMatch = openCourts.some((c) => slotState(c.id, h).kind === 'open');
      return `<button class="time ${hasOpenMatch ? 'open' : 'booked'}" ${hasOpenMatch ? 'data-goto-matches' : 'disabled'}>${time}<small>${hasOpenMatch ? '🤝 Có kèo mở' : 'Hết sân'}</small></button>`;
    }
    const from = Math.min(...free.map((c) => quoteAt(c.id, h).price));
    const inSel = hasSelection() && h >= pick.start && h < pick.end;
    const pos = !inSel ? '' : [h === pick.start && 'sel-start', h === pick.end - 1 && 'sel-end'].filter(Boolean).join(' ') || 'sel-mid';
    return `<button class="time free ${inSel ? `selected ${pos}` : ''}" data-slot="${h}">
      ${time}<small>${inSel ? '✓ Đã chọn' : `${free.length} sân trống`}</small><em>từ ${money(from)}</em>
    </button>`;
  }).join('');
  const n = pick.end - pick.start;
  $('#slot-hint').innerHTML = hasSelection()
    ? `Đã chọn <b>${rangeLabel(pick.start, pick.end)}</b> (${n} giờ). Bấm giờ khác để kéo dài hoặc rút ngắn · <button class="link-btn" data-clear-slots>Bỏ chọn</button>`
    : 'Bấm giờ bắt đầu, sau đó bấm giờ kết thúc để chọn nhiều giờ liên tục.';
}

// Click rules: first click picks 1 hour; clicking after/before the range extends it (if some court
// is free for the whole range, otherwise a new range starts); clicking inside shrinks it.
function pickHour(h) {
  if (!hasSelection()) {
    pick.start = h; pick.end = h + 1;
  } else if (h >= pick.start && h < pick.end) {
    if (pick.end - pick.start === 1) clearSelection();
    else pick.end = h + 1;
  } else {
    const start = Math.min(pick.start, h);
    const end = Math.max(pick.end, h + 1);
    if (courtsFreeFor(start, end).length) {
      pick.start = start; pick.end = end;
    } else {
      toast(`Không có sân nào trống liên tục ${rangeLabel(start, end)} — đã chọn lại từ ${pad(h)}:00`, true);
      pick.start = h; pick.end = h + 1;
    }
  }
  if (pick.courtId != null && !(hasSelection() && freeFor(pick.courtId, pick.start, pick.end))) pick.courtId = null;
  renderSlots();
  renderCourts();
  renderBookBar();
}

function renderCourts() {
  if (!avail.courts.length) { $('#court-list').innerHTML = avail.allCourts?.length ? noCourtMatch() : empty('Chưa có sân nào hoạt động.'); return; }
  if (!hasSelection()) {
    // browse mode: players can look at courts (photos, map) before picking hours
    $('#court-list').innerHTML = '<p class="hint-box">👆 Chọn khung giờ ở bước 2 để xem sân trống và giá. Bấm ℹ️ để xem ảnh và thông tin từng sân.</p>'
      + avail.courts.map((c) => courtCardShell(c, `<div class="court-card browse" aria-disabled="true">
          ${courtIcon(c)}
          <span class="court-name">${esc(c.name)}${courtAreaTag(c)}</span>
          <span class="court-price muted"><small>mở ${pad(c.open_hour)}h–${pad(c.close_hour)}h</small></span>
          <span class="court-free">${c.amenities.length ? c.amenities.slice(0, 3).map((a) => AMENITY[a]).join(' · ') : 'Xem thông tin sân'}</span>
        </div>`)).join('');
    return;
  }
  const hours = selHours();
  $('#court-list').innerHTML = avail.courts.map((c) => {
    if (freeFor(c.id, pick.start, pick.end)) {
      const bands = [...new Set(hours.map((h) => bandLabel(quoteAt(c.id, h).band)))];
      const perHour = hours.length > 1 ? `${hours.length} giờ · ` : '';
      return courtCardShell(c, `<button class="court-card ${c.id === pick.courtId ? 'active' : ''}" data-court-pick="${c.id}">
        ${courtIcon(c)}
        <span class="court-name">${esc(c.name)}${courtAreaTag(c)}</span>
        <span class="court-price">${money(rangePrice(c.id, pick.start, pick.end))}${hours.length > 1 ? '' : '<small>/giờ</small>'}</span>
        <span class="court-free">${perHour}${bands.map(esc).join(' + ')}</span>
      </button>`);
    }
    // explain the first hour that blocks this court
    const blockH = hours.find((h) => slotState(c.id, h).kind !== 'free');
    const s = slotState(c.id, blockH);
    const at = hours.length > 1 ? ` lúc ${pad(blockH)}:00` : '';
    const label = s.kind === 'closed' ? `Đóng cửa${at} (mở ${pad(c.open_hour)}h–${pad(c.close_hour)}h)`
      : s.kind === 'open' ? `🤝 Kèo ${TYPES[s.b.type].toLowerCase()} ${s.b.players}/${MAX[s.b.type]}${at} — xem kèo`
      : s.kind === 'mine' ? `⭐ Bạn đã đặt${at}` : s.b?.status === 'pending' ? `Đang được giữ chỗ${at}` : s.b?.purpose === 'class' ? `🎓 Có lớp học${at}` : `Đã có người đặt${at}`;
    return courtCardShell(c, `<button class="court-card taken ${s.kind}" ${s.kind === 'open' ? 'data-goto-matches' : 'disabled'}>
      ${courtIcon(c)}
      <span class="court-name">${esc(c.name)}${courtAreaTag(c)}</span>
      <span class="court-price muted">—</span>
      <span class="court-free none">${label}</span>
    </button>`);
  }).join('');
}

// ---------- search courts by area ----------
let areas = [];
const areaKey = (city, district) => `${(city || '').toLowerCase()}|${(district || '').toLowerCase()}`;
const fold = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd').toLowerCase();
const areaLabel = (c) => [c.district, c.city].filter(Boolean).join(', ');

function readSavedArea() { try { return localStorage.getItem('sancau.area') || ''; } catch { return ''; } }
function saveArea(v) { try { localStorage.setItem('sancau.area', v); } catch { /* private mode */ } }

async function loadAreas() {
  areas = await api('/api/areas');
  const byCity = new Map();
  for (const a of areas) {
    const city = a.city || 'Khác';
    if (!byCity.has(city)) byCity.set(city, []);
    byCity.get(city).push(a);
  }
  const options = [...byCity].map(([city, list]) => `<optgroup label="${esc(city)}">${
    list.map((a) => `<option value="${esc(areaKey(a.city, a.district))}">${esc(a.district)} (${a.courts} sân)</option>`).join('')}</optgroup>`).join('');
  const keep = $('#area-filter').value || readSavedArea();
  $('#area-filter').innerHTML = '<option value="">Tất cả khu vực</option>' + options;
  $('#area-filter').value = areas.some((a) => areaKey(a.city, a.district) === keep) ? keep : '';
  const f = $('#f-area').value;
  $('#f-area').innerHTML = '<option value="">📍 Mọi khu vực</option>' + options;
  $('#f-area').value = f;
  $('#dl-districts').innerHTML = [...new Set(areas.map((a) => a.district))].map((d) => `<option value="${esc(d)}">`).join('');
  $('#dl-cities').innerHTML = [...new Set(areas.map((a) => a.city).filter(Boolean))].map((x) => `<option value="${esc(x)}">`).join('');
}

function courtMatches(c) {
  const area = $('#area-filter').value;
  if (area && areaKey(c.city, c.district) !== area) return false;
  const radius = Number($('#near-radius').value);
  if (near.active && radius) { const d = distanceKm(c); if (d == null || d > radius) return false; }
  const q = fold($('#court-q').value.trim());
  return !q || fold(`${c.name} ${c.address} ${c.district} ${c.city}`).includes(q);
}

// Re-filter without refetching; drops a picked court/range that is no longer visible
function applyCourtFilter() {
  if (!avail?.allCourts) return;
  avail.courts = avail.allCourts.filter(courtMatches);
  if (near.active) avail.courts.sort((a, b) => (distanceKm(a) ?? Infinity) - (distanceKm(b) ?? Infinity));
  if (pick.courtId != null && !avail.courts.some((x) => x.id === pick.courtId)) pick.courtId = null;
  if (hasSelection() && !courtsFreeFor(pick.start, pick.end).length) clearSelection();
  const filtered = avail.courts.length !== avail.allCourts.length;
  $('#area-count').textContent = filtered ? `${avail.courts.length}/${avail.allCourts.length} sân phù hợp` : near.active ? 'Sắp xếp từ gần đến xa' : '';
}

function onCourtFilterChange() {
  saveArea($('#area-filter').value);
  applyCourtFilter();
  renderSlots();
  renderCourts();
  renderBookBar();
}

const noCourtMatch = () => empty(`Không có sân nào phù hợp${near.active && Number($('#near-radius').value) ? ` trong ${$('#near-radius').value} km` : $('#area-filter').value ? ' ở khu vực này' : ''}.<br><button class="link-btn plain" data-clear-court-filter>Xem tất cả sân</button>`);

// ---------- near me (distance computed locally; the position is never sent to the server) ----------
const near = { active: false, lat: null, lng: null };

function distanceKm(c) {
  if (!near.active || c.lat == null || c.lng == null) return null;
  const R = 6371;
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(c.lat - near.lat);
  const dLng = rad(c.lng - near.lng);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(near.lat)) * Math.cos(rad(c.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
const kmText = (d) => (d < 1 ? `${Math.round(d * 1000 / 50) * 50} m` : `${d.toLocaleString('vi-VN', { maximumFractionDigits: 1 })} km`);

function courtAreaTag(c) {
  const d = distanceKm(c);
  const parts = [c.district, d != null ? `<b>${kmText(d)}</b>` : near.active ? 'chưa có vị trí' : ''].filter(Boolean);
  const stars = c.rating_count ? `<small class="court-rating" title="${c.rating_count} đánh giá">⭐ ${c.rating.toLocaleString('vi-VN')} <span>(${c.rating_count})</span></small>` : '';
  return (parts.length ? `<small class="court-area">📍 ${parts.map((p) => (p.startsWith('<b>') ? p : esc(p))).join(' · ')}</small>` : '') + stars;
}

function setNear(on) {
  near.active = on;
  $('#btn-near').classList.toggle('on', on);
  $('#btn-near').setAttribute('aria-pressed', String(on));
  $('#btn-near').textContent = on ? '📍 Gần tôi ✓' : '📍 Gần tôi';
  $('#near-radius').hidden = !on;
  onCourtFilterChange();
}

function toggleNear() {
  if (near.active) return setNear(false);
  if (!navigator.geolocation) return toast('Trình duyệt không hỗ trợ lấy vị trí', true);
  $('#btn-near').textContent = '⏳ Đang lấy vị trí...';
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      near.lat = pos.coords.latitude;
      near.lng = pos.coords.longitude;
      setNear(true);
      const withCoords = (avail?.allCourts || []).filter((x) => x.lat != null).length;
      toast(withCoords ? 'Đã sắp xếp sân theo khoảng cách tới bạn' : 'Các sân chưa được cập nhật vị trí trên bản đồ', !withCoords);
    },
    (err) => {
      $('#btn-near').textContent = '📍 Gần tôi';
      toast(err.code === 1 ? 'Bạn chưa cho phép truy cập vị trí — bật quyền vị trí cho trang này trong trình duyệt' : 'Không lấy được vị trí, hãy thử lại', true);
    },
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 300000 },
  );
}

// ---------- court info (photos, map, amenities) ----------
const AMENITY = {
  parking: '🅿️ Bãi giữ xe', shower: '🚿 Phòng tắm', locker: '🔐 Tủ đồ', aircon: '❄️ Máy lạnh', water: '💧 Nước uống',
  lighting: '💡 Đèn chống chói', racket: '🏸 Cho thuê vợt', shuttle: '🪶 Bán cầu', wifi: '📶 Wi-Fi', canteen: '🥤 Căn tin',
  mat: '🟩 Thảm thi đấu', seating: '🪑 Ghế chờ',
};
const photoUrl = (id) => `/api/court-photos/${id}/file`;
// Google Maps "search" URL works with a plain address; an admin-provided share link wins
const mapHref = (c) => c.map_url
  || (c.lat != null ? `https://www.google.com/maps/search/?api=1&query=${c.lat},${c.lng}` : '')
  || (c.address ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(c.address)}` : '');
const directionsHref = (c) => (c.lat != null ? `https://www.google.com/maps/dir/?api=1&destination=${c.lat},${c.lng}`
  : c.address ? `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(c.address)}` : '');
const courtIcon = (c) => (c.cover
  ? `<span class="court-ico photo"><img src="${photoUrl(c.cover)}" alt="" loading="lazy"></span>`
  : '<span class="court-ico">🏸</span>');

// Card + corner buttons as siblings (a link/button can't live inside the card's <button>)
function courtCardShell(c, card) {
  const map = mapHref(c);
  return `<div class="court-wrap">${card}
    <div class="court-corner">
      ${map ? `<a class="corner-btn" href="${esc(map)}" target="_blank" rel="noopener" title="Xem bản đồ" aria-label="Bản đồ ${esc(c.name)}">📍</a>` : ''}
      <button type="button" class="corner-btn" data-court-info="${c.id}" title="Thông tin & ảnh sân" aria-label="Thông tin ${esc(c.name)}">ℹ️${c.photos ? `<small>${c.photos}</small>` : ''}</button>
    </div>
  </div>`;
}

async function openCourtInfo(id, { review = false } = {}) {
  const c = await api(`/api/courts/${id}`);
  track('view_court', c.id);
  const canPick = hasSelection() && avail?.courts.some((x) => x.id === c.id) && freeFor(c.id, pick.start, pick.end);
  const map = mapHref(c);
  // [embed] Google's classic ?output=embed form, only built from the address text
  const embedQ = c.lat != null ? `${c.lat},${c.lng}` : c.address;
  const embed = embedQ ? `https://www.google.com/maps?q=${encodeURIComponent(embedQ)}&output=embed` : '';
  const dist = distanceKm({ lat: c.lat, lng: c.lng });
  const dir = directionsHref(c);
  const byDay = { weekday: 'T2–T6', weekend: 'T7–CN', all: 'Mọi ngày' };
  $('#court-info-title').textContent = c.name;
  $('#court-info-sub').textContent = `${areaLabel(c) ? `📍 ${areaLabel(c)} · ` : ''}Mở cửa ${pad(c.open_hour)}:00 – ${pad(c.close_hour)}:00`;
  $('#court-info-body').innerHTML = `
    ${c.photos.length ? `<div class="gallery">
        <img id="gallery-main" src="${photoUrl(c.photos[0])}" alt="${esc(c.name)}">
        ${c.photos.length > 1 ? `<div class="gallery-thumbs">${c.photos.map((p, i) => `<button type="button" class="thumb ${i ? '' : 'on'}" data-gallery="${p}"><img src="${photoUrl(p)}" alt="" loading="lazy"></button>`).join('')}</div>` : ''}
      </div>` : '<div class="gallery empty-gallery">🏸<small>Chưa có ảnh sân</small></div>'}
    ${c.description ? `<p class="court-desc">${esc(c.description)}</p>` : ''}
    ${c.amenities.length ? `<div class="meta amenity-list">${c.amenities.map((a) => `<span class="pill">${AMENITY[a] || esc(a)}</span>`).join('')}</div>` : ''}
    <h4 class="sub-title">Bảng giá</h4>
    ${c.prices.length ? `<div class="table-wrap"><table class="data mini"><thead><tr><th>Ngày</th><th>Khung giờ</th><th>Giá / giờ</th></tr></thead><tbody>${
      c.prices.map((p) => `<tr><td>${byDay[p.days]}</td><td>${pad(p.start_hour)}:00 – ${pad(p.end_hour)}:00</td><td><b>${money(p.price)}</b></td></tr>`).join('')}</tbody></table></div>`
      : `<p>Giá mặc định <b>${money(c.price)}</b> / giờ</p>`}
    ${c.address || map || dir ? `<h4 class="sub-title">Vị trí${dist != null ? ` <span class="pill">📍 cách bạn ${kmText(dist)}</span>` : ''}</h4>
      ${c.address ? `<p class="muted">📍 ${esc(c.address)}</p>` : ''}
      ${embed ? `<iframe class="map-embed" src="${embed}" loading="lazy" referrerpolicy="no-referrer-when-downgrade" title="Bản đồ ${esc(c.name)}"></iframe>` : ''}
      <div class="map-actions">${dir ? `<a class="btn-link primary" href="${esc(dir)}" target="_blank" rel="noopener">🧭 Chỉ đường</a>` : ''}${map ? `<a class="btn-link ghost-link" href="${esc(map)}" target="_blank" rel="noopener">🗺️ Mở Google Maps</a>` : ''}</div>` : ''}
    <div class="share-row court-share"><button type="button" class="ghost" data-share="court|${c.id}">🔗 Chia sẻ sân này</button></div>
    <div id="court-reviews" class="court-reviews"></div>`;
  run(() => loadCourtReviews(c.id, review)); // growth.js
  $('#court-info-pick').hidden = !canPick;
  $('#court-info-pick').dataset.courtPickInfo = c.id;
  $('#court-info-pick').textContent = canPick ? `Chọn ${c.name} · ${rangeLabel(pick.start, pick.end)}` : '';
  $('#dlg-court').showModal();
}

// ---------- admin: court info & photos ----------
let editingCourt = null;
async function openCourtAdmin(id) {
  editingCourt = id;
  const c = await api(`/api/courts/${id}`);
  const f = $('#form-court-info');
  $('#court-admin-title').textContent = `Thông tin & ảnh — ${c.name}`;
  f.description.value = c.description;
  f.address.value = c.address;
  f.map_url.value = c.map_url;
  f.district.value = c.district;
  f.city.value = c.city;
  f.coords.value = c.lat != null ? `${c.lat}, ${c.lng}` : '';
  run(loadAreas);
  f.querySelectorAll('[name=amenities]').forEach((cb) => (cb.checked = c.amenities.includes(cb.value)));
  renderCourtPhotos(c.photos);
  if (!$('#dlg-court-admin').open) $('#dlg-court-admin').showModal();
}

async function refreshCourtPhotos() {
  renderCourtPhotos((await api(`/api/courts/${editingCourt}`)).photos);
}

function renderCourtPhotos(photos) {
  $('#court-photo-grid').innerHTML = photos.length
    ? photos.map((p, i) => `<figure class="photo-tile">
        <img src="${photoUrl(p)}" alt="" loading="lazy">
        ${i === 0 ? '<span class="cover-tag">Ảnh bìa</span>' : ''}
        <figcaption>${i ? `<button type="button" class="ghost small-btn" data-photo-cover="${p}">Đặt làm bìa</button>` : ''}<button type="button" class="ghost danger small-btn" data-photo-del="${p}">Xóa</button></figcaption>
      </figure>`).join('')
    : '<p class="muted">Chưa có ảnh. Ảnh đầu tiên sẽ là ảnh bìa hiện trên thẻ sân.</p>';
}

async function uploadCourtPhotos(files) {
  const list = [...files];
  let ok = 0;
  for (const [i, file] of list.entries()) {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) { toast(`${file.name}: chỉ nhận ảnh JPG, PNG, WEBP`, true); continue; }
    if (file.size > 5 * 1024 * 1024) { toast(`${file.name}: ảnh quá lớn (tối đa 5MB)`, true); continue; }
    $('#court-photo-progress').textContent = `⏳ Đang tải ${i + 1}/${list.length}...`;
    const res = await fetch(`/api/admin/courts/${editingCourt}/photos`, { method: 'POST', headers: { 'Content-Type': file.type }, body: file });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { toast(data.error || 'Tải ảnh thất bại', true); break; }
    ok++;
  }
  $('#court-photo-progress').textContent = '';
  if (ok) toast(`Đã tải lên ${ok} ảnh`);
  await refreshCourtPhotos(); // keep unsaved text in the form
}


function pickCourt(id) {
  pick.courtId = id;
  track('view_court', id);
  renderCourts();
  renderBookBar();
}

function selectedSlot() {
  const c = avail?.courts.find((x) => x.id === pick.courtId);
  if (!c || !hasSelection() || !freeFor(c.id, pick.start, pick.end)) return null;
  const lines = selHours().map((h) => ({ hour: h, ...quoteAt(c.id, h) }));
  return {
    court_id: c.id, court: c.name, date: $('#book-date').value, start_hour: pick.start, end_hour: pick.end,
    lines, price: lines.reduce((sum, l) => sum + l.price, 0),
  };
}

function renderBookBar() {
  const s = selectedSlot();
  $('#btn-proceed').disabled = !s;
  $('#book-bar').classList.toggle('ready', !!s);
  const dateLabel = parseDate($('#book-date').value).toLocaleDateString('vi-VN', { weekday: 'short', day: '2-digit', month: '2-digit' });
  const n = pick.end - pick.start;
  $('#book-bar-info').innerHTML = s
    ? `<b>${esc(s.court)}</b> · ${dateLabel} · ${rangeLabel(s.start_hour, s.end_hour)}${n > 1 ? ` (${n} giờ)` : ''}<span class="bar-price">${money(s.price)}</span>`
    : hasSelection()
      ? `<span class="muted">${dateLabel} · ${rangeLabel(pick.start, pick.end)}${n > 1 ? ` (${n} giờ)` : ''} — chọn sân để tiếp tục</span>`
      : '<span class="muted">Chọn khung giờ và sân để tiếp tục</span>';
}

function pickDate(iso) {
  $('#book-date').value = iso;
  clearSelection();
  run(loadGrid);
}

function proceedBooking() {
  const slot = selectedSlot();
  if (!slot) return;
  requireLogin(
    `Đăng nhập để đặt ${slot.court}, ${rangeLabel(slot.start_hour, slot.end_hour)} ngày ${parseDate(slot.date).toLocaleDateString('vi-VN')}.`,
    () => openBook(slot)
  );
}

let pending = null;
function openBook(slot) {
  pending = { court_id: slot.court_id, date: slot.date, start_hour: slot.start_hour, end_hour: slot.end_hour, price: slot.price };
  track('start_booking', slot.court_id);
  const n = slot.lines.length;
  $('#book-summary').innerHTML = `
    <span>Sân</span><b>${esc(slot.court)}</b>
    <span>Ngày</span><b>${fmtDate(slot.date)}</b>
    <span>Giờ</span><b>${rangeLabel(slot.start_hour, slot.end_hour)}${n > 1 ? ` (${n} giờ)` : ''}</b>
    ${n > 1
      ? slot.lines.map((l) => `<span class="line">${hourLabel(l.hour)}</span><b class="line">${money(l.price)}</b>`).join('')
      : `<span>Bảng giá</span><b>${bandLabel(slot.lines[0].band)}</b>`}
    <span class="total">Tổng</span><b class="price total">${money(slot.price)}</b>`;
  $('#book-pay').innerHTML = payNote(slot.price);
  $('#book-pay').hidden = !payNote(slot.price);
  $('#form-book button[type=submit]').textContent = bookingPolicy.payment?.enabled ? '💳 Thanh toán & giữ sân' : 'Xác nhận đặt';
  $('#book-policy').innerHTML = policyText();
  $('#book-policy').hidden = !policyText();
  $('#book-open').checked = false;
  $('#book-match').disabled = true;
  $('#book-level').value = state.user.level;
  $('#book-note').value = '';
  resetBookExtras(); // growth.js: weekly repeat + voucher
  updateSplit();
  $('#dlg-book').showModal();
}

function updateSplit() {
  if (!pending) return;
  const n = MAX[$('#book-type').value];
  $('#book-split').textContent = `💸 Chia đều: ~${money(Math.round(pending.price / n))}/người (${n} người)`;
}

function submitBooking(e) {
  e.preventDefault();
  const btn = e.target.querySelector('button[type=submit]');
  if (btn.disabled) return;
  btn.disabled = true;
  run(async () => {
    const { price, ...body } = pending;
    if ($('#book-open').checked) {
      body.match = { type: $('#book-type').value, level: $('#book-level').value, note: $('#book-note').value };
    }
    Object.assign(body, bookExtras()); // repeat_weeks, voucher_code
    let r;
    try {
      r = await api('/api/bookings', { method: 'POST', body });
    } catch (err) {
      const c = err.data?.conflicts;
      if (!(c && body.repeat_weeks > 1 && err.data.available)) throw err;
      if (!confirm(`${err.message}.\n\nVẫn đặt ${err.data.available} tuần còn trống?`)) return;
      r = await api('/api/bookings', { method: 'POST', body: { ...body, skip_conflicts: true } });
    }
    $('#dlg-book').close();
    if (r.pay_url) return goPay(r.pay_url);
    toast(r.dates.length > 1 ? `Đã đặt cố định ${r.dates.length} buổi hằng tuần!` : body.match ? 'Đã đặt sân và mở kèo!' : 'Đặt sân thành công!');
    clearSelection();
    loadGrid();
  }).finally(() => { btn.disabled = false; });
}

// ---------- matchmaking ----------
async function loadMatches() {
  const type = $('#f-type').value;
  const lv = $('#f-level').value;
  const onlyAvailable = $('#f-available').checked;
  const list = (await api('/api/matches')).filter((m) =>
    (!type || m.type === type) && (!lv || m.level === lv) && (!onlyAvailable || m.players.length < m.max)
    && (!$('#f-area').value || areaKey(m.city, m.district) === $('#f-area').value)
  );
  $('#match-list').innerHTML = list.length ? list.map(matchCard).join('') : empty('Chưa có kèo phù hợp.<br>Hãy đặt sân và mở kèo để mọi người tham gia!');
}

function matchCard(m) {
  const me = state.user?.id;
  const count = m.players.length;
  const full = count >= m.max;
  const joined = !!me && m.players.some((p) => p.id === me);
  const action = me && m.host_id === me ? '<span class="badge">⭐ Kèo của bạn</span>'
    : joined ? `<button class="ghost" data-leave="${m.id}">Rời kèo</button>`
    : full ? '<button disabled>Đã đủ người</button>'
    : `<button class="primary" data-join="${m.id}">Tham gia ngay</button>`;
  const slots = Array.from({ length: m.max }, (_, i) => {
    const p = m.players[i];
    if (!p) return '<span class="player vacant">+ Còn trống</span>';
    // Guests receive players without identity (only level)
    return p.name
      ? `<span class="player">${avatar(p.id, p.name, 'sm')}<div><span>${esc(p.name)}</span><small>${level(p.level)} ${stars(p.rating, p.rating_count)}</small></div></span>`
      : `<span class="player"><span class="avatar sm anon">👤</span><div><span>Người chơi ${i + 1}</span><small>${level(p.level)} ${stars(p.rating, p.rating_count)}</small></div></span>`;
  }).join('');

  return `<article class="card ${m.type}" id="match-${m.id}">
    <header>
      <div class="when"><h3>${esc(m.court)} · ${rangeLabel(m.start_hour, m.end_hour)}</h3><small>${fmtDate(m.date)}</small></div>
      <span class="badge ${m.type}">${TYPES[m.type]}</span>
    </header>
    <div class="meta">
      ${m.district ? `<span class="pill">📍 ${esc(m.district)}</span>` : ''}<span class="pill">${level(m.level)}</span>
      <span class="pill">💸 ~${money(Math.round(m.price / m.max))}/người</span>
    </div>
    ${m.note ? `<p class="note">“${esc(m.note)}”</p>` : ''}
    <div class="progress-row">
      <div class="progress ${full ? 'full' : ''}"><span style="width:${(count / m.max) * 100}%"></span></div>
      ${count}/${m.max}
    </div>
    <div class="players">${slots}</div>
    <footer><span class="host-line">${m.host ? `${avatar(m.host_id, m.host, 'sm')}<span>Chủ kèo: <b>${esc(m.host)}</b></span>` : '<span class="avatar sm anon">👤</span><span class="muted">Đăng nhập để xem chủ kèo</span>'}</span><span class="row-actions">${full ? '' : `<button class="ghost icon-share" data-share="match|${m.id}" title="${me && m.host_id === me ? 'Rủ thêm người' : 'Chia sẻ kèo'}" aria-label="Chia sẻ">🔗</button>`}${action}</span></footer>
  </article>`;
}

// ---------- my schedule ----------
async function loadMine() {
  const [list, toRate, done] = await Promise.all([api('/api/my'), api('/api/ratings/pending'), api('/api/me/reviewed')]);
  rateable = toRate;
  reviewedCourts = new Set(done);
  reviewOffered = new Set();
  $('#my-list').innerHTML = list.length ? list.map((b) => {
    const past = isPast(b.date, b.start_hour);
    const d = parseDate(b.date);
    const matchInfo = b.match_id
      ? `<span class="pill">🤝 ${TYPES[b.type]} · ${b.players}/${b.max}</span>`
      : '<span class="pill">🔒 Đặt riêng</span>';
    const canRate = rateable.find((r) => r.match_id === b.match_id);
    const reviewBtn = past && canReview(b);
    const pendingPay = b.status === 'pending';
    const lesson = b.purpose === 'class';
    const action = lesson ? '<button class="ghost" data-learn-tab="teach">Quản lý buổi dạy →</button>'
      : pendingPay
      ? `<span class="row-actions"><button class="ghost" ${b.series_id ? `data-series-cancel="${b.series_id}">Hủy cả lịch` : `data-cancel="${b.id}">Hủy`}</button><button class="primary" data-pay="${b.id}">💳 Thanh toán</button></span>`
      : past ? ((canRate || reviewBtn) ? `<span class="row-actions">${canRate ? `<button class="ghost" data-rate="${b.match_id}">⭐ Người chơi</button>` : ''}${reviewBtn ? `<button class="ghost" data-review-court="${b.court_id}">🏟️ Đánh giá sân</button>` : ''}</span>` : '<span class="badge gray">Đã qua</span>')
      : b.is_owner ? (b.series_id ? `<span class="row-actions"><button class="ghost danger" data-cancel="${b.id}" data-paid="${b.paid_amount || 0}">Hủy buổi này</button><button class="danger" data-series-cancel="${b.series_id}">Hủy cả lịch</button></span>` : `<button class="danger" data-cancel="${b.id}" data-paid="${b.paid_amount || 0}">Hủy đặt sân</button>`)
      : `<button class="ghost" data-leave="${b.match_id}">Rời kèo</button>`;
    const payInfo = pendingPay
      ? `<span class="pill warn">⏳ Chờ thanh toán ${money(b.deposit)} · còn <b data-hold-until="${b.hold_until}">${holdLeft(b.hold_until)}</b></span>`
      : b.paid_amount ? `<span class="pill ok">💳 Đã thanh toán ${money(b.paid_amount)}</span>` : '';
    return `<article class="card ${b.type || ''} ${past ? 'is-past' : ''}">
      <div class="sched">
        <div class="date-tile"><small>${d.toLocaleDateString('vi-VN', { weekday: 'short' })}</small><strong>${d.getDate()}</strong><small>Th ${d.getMonth() + 1}</small></div>
        <div class="when"><h3>${esc(b.court)}</h3><small>🕒 ${rangeLabel(b.start_hour, b.end_hour)}${b.end_hour - b.start_hour > 1 ? ` (${b.end_hour - b.start_hour} giờ)` : ''}</small></div>
      </div>
      <div class="meta">${lesson ? `<span class="badge lesson">🎓 Buổi dạy</span><span class="pill">${esc(b.label || '')}</span>` : `<span class="badge">${b.is_owner ? '⭐ Chủ sân' : '👥 Thành viên kèo'}</span>${matchInfo}${b.series_id ? `<span class="pill series">🔁 Cố định hằng tuần${b.series_weeks ? ` · ${b.series_weeks} tuần` : ''}</span>` : ''}${b.discount ? `<span class="pill ok">🎟️ Giảm ${money(b.discount)}</span>` : ''}${payInfo}`}</div>
      <footer><b>${lesson ? '<small class="muted">Sân được giữ cho buổi dạy</small>' : money(b.price)}</b>${action}</footer>
    </article>`;
  }).join('') : empty('Bạn chưa có lịch nào.<br>Vào mục “Đặt sân” để bắt đầu!');
}

// ---------- admin ----------
const hourOptions = (from, to, selected) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i)
    .map((h) => `<option value="${h}" ${h === selected ? 'selected' : ''}>${pad(h)}:00</option>`).join('');

async function loadAdmin() {
  const date = $('#admin-date').value;
  run(loadPushAdmin); // growth.js
  run(loadRefunds);
  const [courts, bookings, users, prices, sheetInfo] = await Promise.all([
    api('/api/admin/courts'),
    api(`/api/admin/bookings?date=${date}`),
    api('/api/admin/users'),
    api('/api/admin/prices'),
    api('/api/admin/sheet'),
    api('/api/admin/notify'),
    api('/api/policy'),
    api('/api/admin/payment'),
  ]).then((r) => { renderPayment(r.pop()); fillPolicyForm(r.pop()); renderNotify(r.pop()); return r; });
  renderSheetStatus(sheetInfo);
  renderPrices(prices);
  renderTimeline(courts, bookings, date);
  run(loadAdminTeachers);
  $('#admin-date-label').textContent = `— ${fmtDate(date)}`;

  const revenue = bookings.reduce((sum, b) => sum + b.price, 0);
  const openMatches = bookings.filter((b) => b.type).length;
  $('#admin-stats').innerHTML = [
    ['📋', 'Lượt đặt trong ngày', bookings.length],
    ['💰', 'Doanh thu dự kiến', money(revenue)],
    ['🤝', 'Kèo ghép trong ngày', openMatches],
    ['👥', 'Người dùng', users.length],
  ].map(([ico, label, val]) => `<div class="stat"><span class="ico">${ico}</span><div><small>${label}</small><strong>${val}</strong></div></div>`).join('');

  $('#admin-courts').innerHTML = `<thead><tr><th>#</th><th>Tên sân</th><th>Giá mặc định / giờ</th><th>Mở cửa</th><th>Đóng cửa</th><th>Hoạt động</th><th></th></tr></thead><tbody>${
    courts.map((c) => `<tr data-court-id="${c.id}">
      <td>${c.id}</td>
      <td><input name="name" value="${esc(c.name)}" maxlength="50"></td>
      <td><input name="price" type="number" min="0" step="1000" value="${c.price}"></td>
      <td><select name="open_hour">${hourOptions(0, 23, c.open_hour)}</select></td>
      <td><select name="close_hour">${hourOptions(1, 24, c.close_hour)}</select></td>
      <td><input name="active" type="checkbox" ${c.active ? 'checked' : ''}></td>
      <td class="row-actions"><button class="ghost" data-save-court="${c.id}">Lưu</button><button class="ghost" data-court-admin="${c.id}">🖼️ Thông tin & ảnh</button><button class="ghost danger" data-court-del="${c.id}">Xóa</button></td>
    </tr>`).join('')}</tbody>`;

  $('#admin-bookings').innerHTML = bookings.length
    ? `<thead><tr><th>Giờ</th><th>Sân</th><th>Người đặt</th><th>Kèo</th><th>Giá</th><th></th></tr></thead><tbody>${
      bookings.map((b) => `<tr>
        <td><b>${rangeLabel(b.start_hour, b.end_hour)}</b></td><td>${esc(b.court)}</td>
        <td>${esc(b.user)}<br><small class="muted">${esc(b.email)}</small></td>
        <td>${b.type ? `<span class="badge ${b.type}">${TYPES[b.type]} ${b.players}/${b.max}</span>` : '<span class="muted">—</span>'}</td>
        <td>${money(b.price)}${b.status === 'pending' ? '<br><span class="change update">Chờ thanh toán</span>' : b.paid_amount ? `<br><small class="muted">Đã trả ${money(b.paid_amount)}</small>` : ''}</td>
        <td><button class="danger" data-cancel="${b.id}" data-paid="${b.paid_amount || 0}">Hủy</button></td>
      </tr>`).join('')}</tbody>`
    : `<tbody><tr><td>${empty('Không có lượt đặt nào trong ngày.')}</td></tr></tbody>`;

  renderAdminUsers(users);
  applyAdminTab();
  if (ADMIN_LOADERS[adminTab] && adminTab !== 'teachers') run(ADMIN_LOADERS[adminTab]);
}

// After a cancel: tell the player money is coming back, or the admin that it is now on the refund list
const refundToast = (msg, amount) => (!amount ? msg
  : state.user?.role === 'admin' ? `${msg} · ${money(amount)} đã trả được chuyển sang mục “Cần hoàn tiền”`
  : `${msg} · sân sẽ liên hệ hoàn ${money(amount)} cho bạn`);

// ---------- admin: refunds owed after paid bookings were cancelled ----------
async function loadRefunds() {
  const { pending, done } = await api('/api/admin/refunds');
  $('#panel-refunds').hidden = !pending.length && !done.length;
  $('#badge-refunds').hidden = !pending.length;
  $('#badge-refunds').textContent = pending.length;
  const ts = (s) => (s ? new Date(s.replace(' ', 'T') + 'Z').toLocaleString('vi-VN') : '');
  const who = (k) => `${esc(k.customer || '—')}<br><small class="muted">${esc(k.phone || '')}</small>`;
  const slot = (k) => `${esc(k.court || '')}<br><small class="muted">${parseDate(k.date).toLocaleDateString('vi-VN')} · ${rangeLabel(k.start_hour, k.end_hour)}${k.series_id ? ' · 🔁 cố định' : ''}</small>`;
  $('#admin-refunds').innerHTML = pending.length
    ? `<thead><tr><th>Hủy lúc</th><th>Khách</th><th>Lượt đặt</th><th>Đã trả</th><th>Mã GD VNPay</th><th>Người hủy</th><th></th></tr></thead><tbody>${
      pending.map((k) => `<tr>
        <td><small>${ts(k.created_at)}</small></td><td>${who(k)}</td><td>${slot(k)}</td>
        <td><b>${money(k.paid_amount)}</b></td>
        <td>${k.txn_refs ? `<code>${esc(k.txn_refs)}</code>` : '—'}</td>
        <td>${k.by_admin ? `QTV ${esc(k.cancelled_by_name || '')}` : 'Khách tự hủy'}</td>
        <td><button class="primary" data-refund-done="${k.id}">✓ Đã hoàn tiền</button></td>
      </tr>`).join('')}</tbody>`
    : `<tbody><tr><td>${empty('✅ Không còn khoản nào cần hoàn.')}</td></tr></tbody>`;
  $('#refunds-done-wrap').hidden = !done.length;
  $('#admin-refunds-done').innerHTML = done.length
    ? `<thead><tr><th>Hoàn lúc</th><th>Khách</th><th>Lượt đặt</th><th>Số tiền</th><th>Ghi chú</th><th>Người xử lý</th></tr></thead><tbody>${
      done.map((k) => `<tr><td><small>${ts(k.refunded_at)}</small></td><td>${who(k)}</td><td>${slot(k)}</td>
        <td>${money(k.paid_amount)}</td><td>${esc(k.refund_note || '—')}</td><td>${esc(k.refunded_by_name || '')}</td></tr>`).join('')}</tbody>`
    : '';
}

function saveCourt(id) {
  const row = document.querySelector(`tr[data-court-id="${id}"]`);
  const body = {
    name: row.querySelector('[name=name]').value,
    price: Number(row.querySelector('[name=price]').value),
    open_hour: Number(row.querySelector('[name=open_hour]').value),
    close_hour: Number(row.querySelector('[name=close_hour]').value),
    active: row.querySelector('[name=active]').checked,
  };
  run(async () => { await api(`/api/admin/courts/${id}`, { method: 'PUT', body }); toast('Đã lưu sân'); });
}

function renderPrices(prices) {
  $('#admin-prices').innerHTML = prices.length
    ? `<thead><tr><th>Sân</th><th>Ngày</th><th>Khung giờ</th><th>Giá / giờ</th></tr></thead><tbody>${
      prices.map((p, i) => `<tr class="${i && prices[i - 1].court === p.court ? '' : 'group-start'} ${p.active ? '' : 'is-off'}">
        <td>${i && prices[i - 1].court === p.court ? '' : `<b>${esc(p.court)}</b>${p.active ? '' : ' <span class="badge gray">Đang ẩn</span>'}`}</td>
        <td>${DAY_TYPES[p.days]}</td>
        <td>${pad(p.start_hour)}:00 – ${pad(p.end_hour)}:00</td>
        <td><b>${money(p.price)}</b></td>
      </tr>`).join('')}</tbody>`
    : `<tbody><tr><td>${empty('Chưa có bảng giá — mọi giờ dùng giá mặc định của sân.')}</td></tr></tbody>`;
}

// ---------- admin: hour-by-hour schedule (rows = hours, columns = courts) ----------
const ROW_PX = 52; // keep in sync with .timeline td height in CSS

function timelineBlock(b, date) {
  const hours = b.end_hour - b.start_hour;
  const kind = b.purpose === 'class' ? 'lesson' : !b.type ? 'solo' : b.players >= b.max ? 'full' : 'open';
  const done = isPast(date, b.end_hour);
  const matchBadge = b.type
    ? `<span class="tl-tag">${b.type === 'single' ? 'Đơn' : 'Đôi'} ${b.players}/${b.max}${b.level ? ` · ${LEVELS[b.level]}` : ''}</span>`
    : '';
  return `<div class="tl-block ${kind} ${done ? 'done' : ''} ${hours === 1 ? 'compact' : ''}" style="min-height:${hours * ROW_PX - 6}px"
      title="${esc(`${b.user} · ${rangeLabel(b.start_hour, b.end_hour)} · ${money(b.price)}`)}">
    <div class="tl-head"><b>${esc(b.user)}</b><button class="tl-cancel" data-cancel="${b.id}" data-paid="${b.paid_amount || 0}" title="Hủy lượt đặt">✕</button></div>
    <span class="tl-time">${rangeLabel(b.start_hour, b.end_hour)} · ${money(b.price)}</span>
    ${b.phone ? `<a class="tl-phone" href="tel:${esc(b.phone)}">📞 ${esc(VNPhone.format(b.phone))}</a>` : ''}
    ${b.purpose === 'class' ? `<span class="tl-tag">${esc(b.label || '🎓 Lớp học')}</span>` : matchBadge}
  </div>`;
}

function renderTimeline(courts, bookings, date) {
  const shown = courts.filter((c) => c.active || bookings.some((b) => b.court_id === c.id));
  if (!shown.length) {
    $('#admin-timeline').innerHTML = `<tbody><tr><td>${empty('Chưa có sân nào.')}</td></tr></tbody>`;
    $('#timeline-summary').innerHTML = '';
    return;
  }
  const first = Math.min(...shown.map((c) => c.open_hour), ...bookings.map((b) => b.start_hour));
  const last = Math.max(...shown.map((c) => c.close_hour), ...bookings.map((b) => b.end_hour));
  const nowHour = date === today() ? new Date().getHours() : null;
  const startsAt = new Map(bookings.map((b) => [`${b.court_id}-${b.start_hour}`, b]));
  const insideBooking = (courtId, h) => bookings.some((b) => b.court_id === courtId && b.start_hour < h && h < b.end_hour);

  let html = `<thead><tr><th class="tl-hour"></th>${shown.map((c) => `<th>${esc(c.name)}
    <small>${pad(c.open_hour)}h–${pad(c.close_hour)}h${c.active ? '' : ' · đang ẩn'}</small></th>`).join('')}</tr></thead><tbody>`;
  for (let h = first; h < last; h++) {
    const isNow = h === nowHour;
    html += `<tr class="${isNow ? 'now' : ''}"><th class="tl-hour">${pad(h)}:00${isNow ? '<small>Bây giờ</small>' : ''}</th>`;
    for (const c of shown) {
      const b = startsAt.get(`${c.id}-${h}`);
      if (b) { html += `<td class="tl-cell" rowspan="${b.end_hour - b.start_hour}">${timelineBlock(b, date)}</td>`; continue; }
      if (insideBooking(c.id, h)) continue; // covered by a rowspan above
      const closed = h < c.open_hour || h >= c.close_hour;
      html += `<td class="tl-cell ${closed ? 'closed' : isPast(date, h) ? 'past' : 'free'}"></td>`;
    }
    html += '</tr>';
  }
  $('#admin-timeline').innerHTML = html + '</tbody>';

  // occupancy of active courts
  const active = shown.filter((c) => c.active);
  const openHours = active.reduce((s, c) => s + (c.close_hour - c.open_hour), 0);
  const bookedHours = bookings.filter((b) => active.some((c) => c.id === b.court_id)).reduce((s, b) => s + (b.end_hour - b.start_hour), 0);
  const pct = openHours ? Math.round((bookedHours / openHours) * 100) : 0;
  const openMatches = bookings.filter((b) => b.type && b.players < b.max).length;
  $('#timeline-summary').innerHTML = `
    <span><b>${fmtDate(date)}</b></span>
    <span>Lấp đầy <b>${bookedHours}/${openHours} giờ</b> (${pct}%)</span>
    <span class="tl-bar"><i style="width:${pct}%"></i></span>
    <span>${bookings.length} lượt · <b>${money(bookings.reduce((s, b) => s + b.price, 0))}</b></span>
    ${openMatches ? `<span>🤝 ${openMatches} kèo còn chỗ</span>` : ''}`;
}

function shiftAdminDay(days) {
  const d = parseDate($('#admin-date').value || today());
  d.setDate(d.getDate() + days);
  $('#admin-date').value = toISO(d);
  run(loadAdmin);
}

// ---------- admin: Google Sheet sync ----------
let previewedUrl = null; // apply is only allowed for the URL that passed preview

function renderSheetStatus(info) {
  if (info.url && !$('#sheet-url').value) $('#sheet-url').value = info.url;
  $('#sheet-status').innerHTML = info.synced_at
    ? `✅ Đồng bộ lần cuối: <b>${new Date(info.synced_at).toLocaleString('vi-VN')}</b> · ${esc(info.summary)}`
    : '⚠️ Chưa đồng bộ lần nào — đang dùng bảng giá mẫu.';
}

const CHANGE_LABELS = {
  add: ['Thêm mới', 'add'], update: ['Cập nhật', 'update'], same: ['Không đổi', 'same'], deactivate: ['Sẽ ẩn', 'deactivate'],
};

function renderPreview(r) {
  const ok = !r.errors.length;
  const byCourt = (name) => r.prices.filter((p) => p.court === name).length;
  $('#sheet-preview').innerHTML = `
    <div class="preview ${ok ? 'ok' : 'bad'}">
      <p class="preview-head">${ok
        ? `✅ Đọc được <b>${r.courts.length} sân</b> và <b>${r.prices.length} dòng giá</b>. Kiểm tra rồi bấm “Áp dụng”.`
        : `❌ Sheet có <b>${r.errors.length} lỗi</b> — sửa trên Google Sheet rồi bấm “Xem trước” lại.`}</p>
      ${ok ? '' : `<div class="table-wrap"><table class="data"><thead><tr><th>Tab</th><th>Dòng</th><th>Lỗi</th></tr></thead><tbody>${
        r.errors.map((e) => `<tr><td><code>${esc(e.sheet)}</code></td><td>${e.row ?? '—'}</td><td>${esc(e.message)}</td></tr>`).join('')}</tbody></table></div>`}
      ${r.courts.length ? `<div class="table-wrap"><table class="data"><thead><tr><th>Sân</th><th>Giờ mở cửa</th><th>Giá mặc định</th><th>Dòng giá</th><th>Thay đổi</th></tr></thead><tbody>${
        r.changes.map((ch) => {
          const c = r.courts.find((x) => x.name === ch.name);
          const [label, cls] = CHANGE_LABELS[ch.action];
          return `<tr><td><b>${esc(ch.name)}</b>${c && !c.active ? ' <span class="badge gray">Không hoạt động</span>' : ''}</td>
            <td>${c ? `${pad(c.open)}:00 – ${pad(c.close)}:00` : '—'}</td>
            <td>${c ? money(c.price) : '—'}</td>
            <td>${c ? byCourt(c.name) : '—'}</td>
            <td><span class="change ${cls}">${label}</span></td></tr>`;
        }).join('')}</tbody></table></div>` : ''}
    </div>`;
}

function previewSheet(e) {
  e.preventDefault();
  const url = $('#sheet-url').value.trim();
  previewedUrl = null;
  $('#btn-sheet-apply').disabled = true;
  $('#btn-sheet-preview').disabled = true;
  $('#sheet-preview').innerHTML = '<p class="muted">⏳ Đang tải Google Sheet...</p>';
  run(async () => {
    try {
      const r = await api('/api/admin/sheet/preview', { method: 'POST', body: { url } });
      renderPreview(r);
      if (!r.errors.length) { previewedUrl = url; $('#btn-sheet-apply').disabled = false; }
    } catch (err) {
      $('#sheet-preview').innerHTML = `<div class="preview bad"><p class="preview-head">❌ ${esc(err.message)}</p></div>`;
    } finally {
      $('#btn-sheet-preview').disabled = false;
    }
  });
}

function applySheet() {
  if (!previewedUrl) return;
  if (!confirm('Áp dụng Google Sheet? Toàn bộ giờ mở cửa và bảng giá hiện tại sẽ được thay thế. Các lượt đã đặt giữ nguyên giá cũ.')) return;
  $('#btn-sheet-apply').disabled = true;
  run(async () => {
    try {
      const r = await api('/api/admin/sheet/apply', { method: 'POST', body: { url: previewedUrl } });
      toast(`Đã đồng bộ: ${r.summary}`);
      previewedUrl = null;
      $('#sheet-preview').innerHTML = '';
      loadAdmin();
    } catch (err) {
      $('#btn-sheet-apply').disabled = false;
      throw err;
    }
  });
}

const TEMPLATES = {
  San: 'Tên sân,Mở cửa,Đóng cửa,Giá mặc định,Hoạt động\nSân 1,6,22,80000,Có\nSân 2,6,22,80000,Có\nSân 3,6,22,100000,Có\nSân 4 (VIP),8,23,150000,Có\n',
  BangGia: 'Sân,Ngày,Từ giờ,Đến giờ,Giá\n'
    + 'Sân 1,T2-T6,6,17,80000\nSân 1,T2-T6,17,22,100000\nSân 1,T7-CN,6,17,90000\nSân 1,T7-CN,17,22,110000\n'
    + 'Sân 2,T2-T6,6,17,80000\nSân 2,T2-T6,17,22,100000\nSân 2,T7-CN,6,22,110000\n'
    + 'Sân 3,Mọi ngày,6,17,100000\nSân 3,Mọi ngày,17,22,130000\n'
    + 'Sân 4 (VIP),T2-T6,8,17,150000\nSân 4 (VIP),T2-T6,17,23,180000\nSân 4 (VIP),T7-CN,8,23,200000\n',
};

function downloadTemplate(name) {
  const blob = new Blob(['﻿' + TEMPLATES[name]], { type: 'text/csv;charset=utf-8' });
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `${name}.csv` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------- realtime: refresh the current view when someone books/cancels/joins ----------
let liveTimer;
let liveSource = null;
let liveFor;
function connectLive() {
  if (!window.EventSource) return;
  const who = state.user?.id ?? 0;
  if (liveSource && liveFor === who) return;
  liveSource?.close();
  liveFor = who;
  const es = (liveSource = new EventSource('/api/events'));
  const dot = $('#live-dot');
  es.addEventListener('notice', (e) => {
    const n = JSON.parse(e.data);
    setUnread(n.unread);
    toast(n.title);
    if (!$('#notice-panel').hidden) run(loadNotices);
  });
  es.onopen = () => dot.classList.add('on');
  es.onerror = () => dot.classList.remove('on'); // EventSource reconnects by itself
  es.addEventListener('change', (e) => {
    let d = {};
    try { d = JSON.parse(e.data); } catch { /* ignore */ }
    clearTimeout(liveTimer);
    liveTimer = setTimeout(() => liveRefresh(d), 250); // coalesce bursts (e.g. join + full)
  });
}

function liveRefresh(d) {
  const v = state.view;
  if (v === 'book') {
    if (!d.date || d.date === $('#book-date').value) run(() => loadGrid({ live: true }));
  } else if (v === 'learn') {
    if (!document.activeElement?.closest('#view-learn input, #view-learn select, #view-learn textarea') && !$('#dlg-session').open) run(loadLearn);
  } else if (v === 'matches') {
    run(loadMatches);
  } else if (v === 'mine' && state.user) {
    run(loadMine);
  } else if (v === 'admin' && state.user?.role === 'admin') {
    // don't wipe what the admin is typing
    if (!document.activeElement?.closest('#view-admin input, #view-admin select')) run(loadAdmin);
  }
}

// ---------- admin: notifications ----------
const NOTIFY_EVENTS = {
  'booking.created': 'Đặt sân mới', 'booking.cancelled': 'Hủy đặt sân', 'match.player_joined': 'Vào kèo',
  'match.player_left': 'Rời kèo', 'match.full': 'Kèo đủ người', test: 'Gửi thử',
};
const NOTIFY_STATUS = { sent: ['Đã gửi', 'add'], pending: ['Đang gửi', 'update'], failed: ['Lỗi', 'deactivate'] };

function renderNotify(info) {
  const f = $('#form-notify');
  // keep what the admin is typing if they are mid-edit
  if (!f.contains(document.activeElement)) {
    f.telegram_chat.value = info.telegram_chat;
    f.webhook_url.value = info.webhook_url;
  }
  $('#webhook-secret').value = info.webhook_secret;
  $('#token-hint').textContent = info.telegram_token_set
    ? `✓ Đã lưu token ${info.telegram_token_hint} — để trống nếu không đổi`
    : 'Chưa có token — tạo bot bằng @BotFather (xem hướng dẫn bên dưới)';
  $('#token-hint').className = 'field-hint' + (info.telegram_token_set ? ' ok' : '');

  $('#notify-courts').innerHTML = `<thead><tr><th>Sân</th><th>Telegram chat ID</th><th>Webhook URL</th><th></th></tr></thead><tbody>${
    info.courts.map((c) => `<tr data-notify-court="${c.id}" class="${c.active ? '' : 'is-off'}">
      <td><b>${esc(c.name)}</b>${c.active ? '' : ' <span class="badge gray">Đang ẩn</span>'}</td>
      <td><span class="input-row"><input name="telegram_chat_id" value="${esc(c.telegram_chat_id || '')}" placeholder="(không gửi riêng)">
        <button type="button" class="ghost" data-test-row="telegram">Thử</button></span></td>
      <td><span class="input-row"><input name="webhook_url" type="url" value="${esc(c.webhook_url || '')}" placeholder="(không gửi riêng)">
        <button type="button" class="ghost" data-test-row="webhook">Thử</button></span></td>
      <td><button class="ghost" data-save-notify-court="${c.id}">Lưu</button></td>
    </tr>`).join('')}</tbody>`;

  $('#notify-log').innerHTML = info.log.length
    ? `<thead><tr><th>Thời gian</th><th>Sự kiện</th><th>Kênh</th><th>Nơi nhận</th><th>Trạng thái</th><th></th></tr></thead><tbody>${
      info.log.map((n) => {
        const [label, cls] = NOTIFY_STATUS[n.status];
        const when = new Date(n.created_at.replace(' ', 'T') + 'Z').toLocaleString('vi-VN');
        return `<tr>
          <td><small>${when}</small></td>
          <td>${NOTIFY_EVENTS[n.event] || esc(n.event)}</td>
          <td>${n.channel === 'telegram' ? '✈️ Telegram' : '🔗 Webhook'}</td>
          <td><small><b>${esc(n.scope)}</b> · ${esc(n.target.length > 42 ? n.target.slice(0, 40) + '…' : n.target)}</small></td>
          <td><span class="change ${cls}">${label}</span>${n.attempts > 1 ? ` <small class="muted">(${n.attempts} lần)</small>` : ''}
            ${n.last_error && n.status !== 'sent' ? `<br><small class="error-text">${esc(n.last_error)}</small>` : ''}</td>
          <td>${n.status === 'failed' ? `<button class="ghost" data-retry-notify="${n.id}">Gửi lại</button>` : ''}</td>
        </tr>`;
      }).join('')}</tbody>`
    : `<tbody><tr><td>${empty('Chưa có thông báo nào được gửi.')}</td></tr></tbody>`;
}

async function refreshNotify() {
  renderNotify(await api('/api/admin/notify'));
}

function saveNotify(e, extra = {}) {
  e?.preventDefault();
  const f = $('#form-notify');
  run(async () => {
    const info = await api('/api/admin/notify', {
      method: 'PUT',
      body: { telegram_bot_token: f.telegram_bot_token.value, telegram_chat: f.telegram_chat.value, webhook_url: f.webhook_url.value, ...extra },
    });
    f.telegram_bot_token.value = '';
    document.activeElement?.blur();
    renderNotify(info);
    toast(extra.regenerate_secret ? 'Đã tạo secret mới — nhớ cập nhật cho hệ thống bên sân' : 'Đã lưu cài đặt thông báo');
  });
}

function testNotify(channel, target) {
  run(async () => {
    await api('/api/admin/notify/test', { method: 'POST', body: { channel, target } });
    toast('Đã gửi thử — xem kết quả ở “Lịch sử gửi”');
    setTimeout(() => run(refreshNotify), 1500);
  });
}

function saveNotifyCourt(id) {
  const row = document.querySelector(`tr[data-notify-court="${id}"]`);
  const body = { telegram_chat_id: row.querySelector('[name=telegram_chat_id]').value, webhook_url: row.querySelector('[name=webhook_url]').value };
  run(async () => { await api(`/api/admin/notify/courts/${id}`, { method: 'PUT', body }); toast('Đã lưu nơi nhận của sân'); });
}

function findTelegramChats() {
  $('#telegram-chats').innerHTML = '<p class="muted">⏳ Đang hỏi Telegram...</p>';
  run(async () => {
    try {
      const chats = await api('/api/admin/notify/telegram-chats');
      $('#telegram-chats').innerHTML = chats.length
        ? `<div class="preview ok"><p class="preview-head">Bot đã thấy các chat sau — bấm để điền vào ô “nhận chung”, hoặc sao chép ID cho từng sân:</p>
            <div class="chat-list">${chats.map((c) => `<button type="button" class="ghost" data-use-chat="${esc(c.id)}">
              ${c.type === 'private' ? '👤' : '👥'} ${esc(c.title || '(không tên)')} <code>${esc(c.id)}</code></button>`).join('')}</div></div>`
        : '<div class="preview bad"><p class="preview-head">Chưa thấy chat nào. Hãy thêm bot vào nhóm và gửi một tin nhắn trong nhóm, rồi bấm tìm lại.</p></div>';
    } catch (err) {
      $('#telegram-chats').innerHTML = `<div class="preview bad"><p class="preview-head">❌ ${esc(err.message)}</p></div>`;
    }
  });
}

// ---------- player notifications (bell) ----------
let noticeUnread = 0;

function setUnread(n) {
  noticeUnread = n;
  const badge = $('#notice-badge');
  if (!badge) return;
  badge.textContent = n > 9 ? '9+' : String(n);
  badge.hidden = !n;
}

async function loadNotices() {
  const { items, unread } = await api('/api/notifications');
  setUnread(unread);
  $('#notice-list').innerHTML = items.length
    ? items.map((n) => `<button class="notice-item ${n.read_at ? '' : 'unread'}" data-notice-view="${esc(n.view || 'mine')}">
        <b>${esc(n.title)}</b>${n.body ? `<span>${esc(n.body)}</span>` : ''}
        <small>${timeAgo(n.created_at)}</small>
      </button>`).join('')
    : '<p class="muted notice-empty">Chưa có thông báo nào.</p>';
}

function timeAgo(sqlTime) {
  const t = new Date(sqlTime.replace(' ', 'T') + 'Z');
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return 'Vừa xong';
  if (s < 3600) return `${Math.floor(s / 60)} phút trước`;
  if (s < 86400) return `${Math.floor(s / 3600)} giờ trước`;
  return t.toLocaleString('vi-VN');
}

function toggleNotices(force) {
  const panel = $('#notice-panel');
  const open = force ?? panel.hidden;
  panel.hidden = !open;
  if (open) {
    const bell = $('#btn-bell').getBoundingClientRect();
    panel.style.top = `${bell.bottom + 8}px`;
    panel.style.right = `${Math.max(8, innerWidth - bell.right - 8)}px`;
    run(loadNotices);
    run(renderPushBox); // growth.js
  }
}

// ---------- OTP helpers ----------
const otpCooldown = {};
function sendOtp(kind, btn) {
  const form = btn.closest('form');
  const phone = form.phone.value.trim();
  if (!VNPhone.isValid(phone)) { toast('Số điện thoại di động Việt Nam không hợp lệ', true); form.phone.focus(); return; }
  const url = { forgot: '/api/password/forgot', phone: '/api/me/phone/otp', register: '/api/register/otp' }[kind];
  run(async () => {
    btn.disabled = true;
    let r;
    try {
      r = await api(url, { method: 'POST', body: { phone } });
      if (r.firebase) Object.assign(r, await firebaseSend(kind, phone)); // phone-auth.js
    } catch (err) { btn.disabled = false; throw err; }
    toast(r.message || 'Đã gửi mã xác thực');
    const dev = form.querySelector(`[data-otp-dev="${kind}"]`);
    dev.hidden = !r.dev_code;
    if (r.dev_code) dev.innerHTML = `🧪 ${r.emulator ? 'Firebase giả lập trên máy' : 'Chế độ thử'} (chưa gửi SMS thật) — mã của bạn: <b>${esc(r.dev_code)}</b>`;
    form.code.focus();
    // resend countdown
    clearInterval(otpCooldown[kind]);
    let left = 60;
    btn.disabled = true;
    otpCooldown[kind] = setInterval(() => {
      btn.textContent = `Gửi lại (${--left}s)`;
      if (left <= 0) { clearInterval(otpCooldown[kind]); btn.disabled = false; btn.textContent = 'Gửi lại mã'; }
    }, 1000);
  });
}

// ---------- profile dialog ----------
function openProfile(tab = 'info') {
  const u = state.user;
  const f = $('#form-profile');
  f.name.value = u.name;
  f.level.value = u.level;
  $('#profile-phone').textContent = u.phone ? VNPhone.format(u.phone) : 'Chưa có';
  $('#profile-sub').textContent = u.email;
  ['#form-phone', '#form-password'].forEach((s) => $(s).reset());
  document.querySelectorAll('[data-otp-dev]').forEach((e) => (e.hidden = true));
  switchProfileTab(tab);
  $('#dlg-profile').showModal();
}

function switchProfileTab(tab) {
  document.querySelectorAll('[data-profile-tab]').forEach((b) => b.classList.toggle('active', b.dataset.profileTab === tab));
  document.querySelectorAll('[data-profile-pane]').forEach((p) => (p.hidden = p.dataset.profilePane !== tab));
  $('#profile-error').textContent = '';
  if (tab === 'offers') run(loadOffers);
}

async function profileSubmit(e, request, done) {
  e.preventDefault();
  $('#profile-error').textContent = '';
  try {
    const r = await request(Object.fromEntries(new FormData(e.target)));
    if (r?.user) { state.user = r.user; renderShell(); }
    done?.();
  } catch (err) {
    $('#profile-error').textContent = err.message;
  }
}

// ---------- booking rules ----------
let bookingPolicy = { cancel_hours: 0, max_active: 0, max_hours: 0 };
async function loadPolicy() {
  bookingPolicy = await api('/api/policy');
  const ahead = bookingPolicy.max_days_ahead;
  $('#book-date').max = ahead && state.user?.role !== 'admin' ? toISO(new Date(Date.now() + ahead * 86_400_000)) : '';
}
function policyText() {
  const p = bookingPolicy;
  const parts = [
    p.cancel_hours && `hủy trước giờ chơi ít nhất <b>${p.cancel_hours} giờ</b>`,
    p.max_hours && `mỗi lượt tối đa <b>${p.max_hours} giờ</b>`,
    p.max_active && `tối đa <b>${p.max_active} lượt</b> sắp tới / người`,
  ].filter(Boolean);
  return parts.length ? `📜 Quy định: ${parts.join(' · ')}.` : '';
}

// ---------- terms dialog ----------
function openTerms(which) {
  $('#terms-title').textContent = which === 'privacy' ? 'Chính sách bảo mật' : 'Điều khoản sử dụng';
  document.querySelectorAll('[data-terms]').forEach((el) => (el.hidden = el.dataset.terms !== which));
  $('#dlg-terms').showModal();
}

// ---------- online payment ----------
const PAY_TEXT = {
  24: 'Bạn đã hủy giao dịch', 51: 'Tài khoản không đủ số dư', 11: 'Hết thời gian chờ thanh toán', 13: 'Nhập sai mã OTP',
  12: 'Thẻ/tài khoản bị khóa', '09': 'Thẻ/tài khoản chưa đăng ký Internet Banking', 75: 'Ngân hàng đang bảo trì',
};

function payNote(price) {
  const p = bookingPolicy.payment;
  if (!p?.enabled) return '';
  const deposit = Math.min(price, Math.ceil((price * p.deposit_percent) / 100 / 1000) * 1000);
  return `💳 Thanh toán online qua <b>VNPay</b>: ${p.deposit_percent < 100 ? `đặt cọc <b>${money(deposit)}</b> (${p.deposit_percent}%)` : `<b>${money(deposit)}</b>`}.
    Sân được giữ <b>${p.hold_minutes} phút</b> để bạn thanh toán, quá hạn sẽ tự hủy.`;
}

function goPay(url) {
  toast('Đang chuyển tới VNPay để thanh toán...');
  setTimeout(() => (location.href = url), 400);
}

// VNPay sends the customer back to /#pay=ok|fail|invalid&b=<id>&code=<vnp_ResponseCode>
function handlePaymentReturn() {
  const h = new URLSearchParams(location.hash.slice(1));
  const status = h.get('pay');
  if (!status) return;
  history.replaceState(null, '', location.pathname);
  const isFee = h.has('e');
  if (status === 'ok') toast(isFee ? '✅ Đã thanh toán học phí — đăng ký thành công!' : '✅ Thanh toán thành công — sân đã được xác nhận!');
  else if (status === 'invalid') toast('Không xác minh được kết quả thanh toán, vui lòng liên hệ sân', true);
  else toast(`Thanh toán chưa thành công${PAY_TEXT[h.get('code')] ? `: ${PAY_TEXT[h.get('code')]}` : ''}. Bạn có thể thanh toán lại trong “Lịch của tôi”.`, true);
  state.view = isFee ? 'learn' : 'mine';
  if (isFee) learnTab = 'students';
}

function holdLeft(until) {
  const s = Math.max(0, Math.round((until - Date.now()) / 1000));
  return `${Math.floor(s / 60)}:${pad(s % 60)}`;
}
setInterval(() => document.querySelectorAll('[data-hold-until]').forEach((el) => { el.textContent = holdLeft(Number(el.dataset.holdUntil)); }), 1000);

// ---------- ratings ----------
let rateable = [];
const stars = (r, n) => (r ? `<span class="stars" title="${n} lượt đánh giá">⭐ ${r}<small>(${n})</small></span>` : '');

function openRate(matchId) {
  const m = rateable.find((x) => x.match_id === matchId);
  if (!m) return;
  $('#rate-sub').textContent = `${m.court} · ${parseDate(m.date).toLocaleDateString('vi-VN')} · ${rangeLabel(m.start_hour, m.end_hour)}`;
  $('#rate-list').innerHTML = m.players.map((p) => `<div class="rate-row" data-rate-row="${p.id}">
      <span class="player">${avatar(p.id, p.name, 'sm')}<div><span>${esc(p.name)}</span><small>Tự khai: ${level(p.level)}</small></div></span>
      <span class="star-pick">${[1, 2, 3, 4, 5].map((s) => `<button type="button" class="star ${p.my_score >= s ? 'on' : ''}" data-rate-match="${m.match_id}" data-rate-user="${p.id}" data-rate-score="${s}" aria-label="${s} sao">★</button>`).join('')}</span>
    </div>`).join('');
  $('#dlg-rate').showModal();
}

function submitRating(matchId, userId, score) {
  run(async () => {
    await api('/api/ratings', { method: 'POST', body: { match_id: matchId, ratee_id: userId, score } });
    const m = rateable.find((x) => x.match_id === matchId);
    const p = m?.players.find((x) => x.id === userId);
    if (p) p.my_score = score;
    document.querySelectorAll(`[data-rate-row="${userId}"] .star`).forEach((b) => b.classList.toggle('on', Number(b.dataset.rateScore) <= score));
    toast('Đã lưu đánh giá');
  });
}

// ---------- admin: payment settings ----------
function renderPayment(info) {
  const f = $('#form-payment');
  if (!f.contains(document.activeElement)) {
    f.enabled.checked = info.enabled;
    f.mode.value = info.mode;
    f.tmn_code.value = info.tmn_code;
    f.deposit_percent.value = info.deposit_percent;
    f.hold_minutes.value = info.hold_minutes;
    f.public_base_url.value = info.public_base_url;
  }
  $('#pay-secret-hint').textContent = info.hash_secret_set ? `✓ Đã lưu ${info.hash_secret_hint} — để trống nếu không đổi` : 'Chưa có — lấy trong email VNPay gửi khi đăng ký merchant';
  $('#pay-secret-hint').className = 'field-hint' + (info.hash_secret_set ? ' ok' : '');
  $('#pay-state').innerHTML = info.active ? '🟢 Đang hoạt động' : info.enabled ? '🟠 Đã bật nhưng thiếu cấu hình' : '⚪ Đang tắt — khách thanh toán tại sân';
  $('#pay-urls').innerHTML = `<p class="muted small">Khai báo với VNPay — <b>IPN URL</b>: <code>${esc(info.ipn_url)}</code> · <b>Return URL</b>: <code>${esc(info.return_url)}</code>.
    IPN chỉ hoạt động khi website có địa chỉ công khai trên internet.</p>`;
  const ST = { paid: ['Đã thanh toán', 'add'], pending: ['Đang chờ', 'update'], failed: ['Thất bại', 'deactivate'] };
  $('#payment-log').innerHTML = info.recent.length
    ? `<thead><tr><th>Thời gian</th><th>Mã GD</th><th>Lượt đặt</th><th>Số tiền</th><th>Ngân hàng</th><th>Trạng thái</th></tr></thead><tbody>${
      info.recent.map((p) => `<tr><td><small>${new Date(p.created_at.replace(' ', 'T') + 'Z').toLocaleString('vi-VN')}</small></td>
        <td><code>${esc(p.txn_ref)}</code></td><td>#${p.booking_id}</td><td>${money(p.amount)}</td><td>${esc(p.bank_code || '—')}</td>
        <td><span class="change ${ST[p.status][1]}">${ST[p.status][0]}</span></td></tr>`).join('')}</tbody>`
    : `<tbody><tr><td>${empty('Chưa có giao dịch nào.')}</td></tr></tbody>`;
}

// ---------- coaching ("Học cầu lông") ----------
const SKILLS = { grip: 'Cầm vợt', footwork: 'Di chuyển', serve: 'Giao cầu', clear: 'Đánh cầu cao sâu', smash: 'Đập cầu', net: 'Bỏ nhỏ / lưới' };
const DOW_SHORT = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];
const ATTEND = { present: ['Có mặt', 'add'], absent: ['Vắng', 'deactivate'], excused: ['Xin phép', 'update'] };
let learnTab = 'catalog';
let catalog = { courses: [], privates: [] };
let enrollTarget = null;
let openSessionId = null;
let selectedStudent = null;

const isTeacher = () => state.user?.teacher_status === 'approved';
const ageOf = (y) => (y ? `${new Date().getFullYear() - y} tuổi` : '');
const weekdaysText = (csv) => csv.split(',').map(Number).sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)).map((d) => DOW_SHORT[d]).join(', ');
const shortDate = (iso) => parseDate(iso).toLocaleDateString('vi-VN', { weekday: 'short', day: '2-digit', month: '2-digit' });

function switchLearnTab(tab) {
  if (tab !== 'catalog' && !state.user) {
    openAuth(tab === 'teach' ? 'Đăng nhập để dạy học hoặc đăng ký làm giáo viên.' : 'Đăng nhập để quản lý hồ sơ học sinh.', 'login', () => { learnTab = tab; show('learn'); });
    return;
  }
  learnTab = tab;
  if (state.view !== 'learn') show('learn');
  else run(loadLearn);
}

async function loadLearn() {
  $('#tab-teach').textContent = isTeacher() ? '🧑‍🏫 Dạy học' : '🧑‍🏫 Làm giáo viên';
  document.querySelectorAll('[data-learn-tab]').forEach((b) => b.classList.toggle('active', b.dataset.learnTab === learnTab));
  document.querySelectorAll('[data-learn-pane]').forEach((p) => (p.hidden = p.dataset.learnPane !== learnTab));
  if (learnTab === 'catalog') return loadCatalog();
  if (learnTab === 'students') return loadStudents();
  return loadTeach();
}

// ----- catalogue -----
function teacherLine(t) {
  return `<div class="teacher-line">${avatar(t.teacher_id, t.teacher, 'sm')}<div><button type="button" class="link-btn plain teacher-link" data-teacher-profile="${t.teacher_id}">${esc(t.teacher)} ›</button>
    ${t.docs ? `<small class="verified">✅ ${t.docs} minh chứng đã xác minh</small>` : ''}
    <small>${esc((t.bio || '').slice(0, 90))}${(t.bio || '').length > 90 ? '…' : ''}</small>
    ${t.achievements ? `<small class="ach">🏅 ${esc(t.achievements.slice(0, 80))}</small>` : ''}</div></div>`;
}

async function loadCatalog() {
  catalog = await api('/api/classes');
  $('#course-list').innerHTML = catalog.courses.length ? catalog.courses.map((c) => {
    const full = c.taken >= c.capacity;
    return `<article class="card course" id="course-${c.id}">
      <header><div class="when"><h3>${esc(c.title)}</h3><small>${c.sessions} buổi · ${shortDate(c.first_date)} → ${shortDate(c.last_date)}</small></div><span class="badge">${level(c.level)}</span></header>
      ${c.description ? `<p class="note">${esc(c.description)}</p>` : ''}
      <div class="meta"><span class="pill">📅 ${weekdaysText(c.weekdays)}</span><span class="pill">🕒 ${rangeLabel(c.start_hour, c.end_hour)}</span><span class="pill">🏸 ${esc(c.court)}</span></div>
      <div class="progress-row"><div class="progress ${full ? 'full' : ''}"><span style="width:${(c.taken / c.capacity) * 100}%"></span></div>${c.taken}/${c.capacity} học sinh</div>
      ${teacherLine(c)}
      <footer><b>${money(c.fee)}<small class="muted"> / khóa</small></b><span class="row-actions"><button class="ghost icon-share" data-share="course|${c.id}" title="Chia sẻ khóa học" aria-label="Chia sẻ">🔗</button>${full ? '<button disabled>Đã đủ học sinh</button>' : `<button class="primary" data-enroll-course="${c.id}">Đăng ký</button>`}</span></footer>
    </article>`;
  }).join('') : empty('Chưa có khóa học nào đang mở.');
  $('#private-list').innerHTML = catalog.privates.length ? catalog.privates.map((s) => {
    const full = s.taken >= s.capacity;
    return `<article class="card private">
      <header><div class="when"><h3>${esc(s.title)}</h3><small>${fmtDate(s.date)}</small></div><span class="badge">${s.capacity > 1 ? `Nhóm ${s.capacity}` : '1-1'}</span></header>
      ${s.note ? `<p class="note">${esc(s.note)}</p>` : ''}
      <div class="meta"><span class="pill">🕒 ${rangeLabel(s.start_hour, s.end_hour)}</span><span class="pill">🏸 ${esc(s.court)}</span><span class="pill">${level(s.level)}</span></div>
      ${teacherLine(s)}
      <footer><b>${money(s.fee)}<small class="muted"> / buổi</small></b>${full ? '<button disabled>Đã có người đặt</button>' : `<button class="primary" data-enroll-slot="${s.id}">Đặt buổi học</button>`}</footer>
    </article>`;
  }).join('') : empty('Chưa có buổi 1-1 nào đang mở.');
}

async function openEnroll(kind, id) {
  const item = kind === 'course' ? catalog.courses.find((c) => c.id === id) : catalog.privates.find((s) => s.id === id);
  if (!item) return;
  enrollTarget = { kind, id, fee: item.fee };
  resetEnrollVoucher();
  $('#enroll-sub').textContent = `${item.title} · ${item.teacher}`;
  $('#enroll-summary').innerHTML = kind === 'course'
    ? `<span>Lịch học</span><b>${weekdaysText(item.weekdays)} · ${rangeLabel(item.start_hour, item.end_hour)}</b>
       <span>Thời gian</span><b>${item.sessions} buổi · ${shortDate(item.first_date)} → ${shortDate(item.last_date)}</b>
       <span>Sân</span><b>${esc(item.court)}</b><span class="total">Học phí</span><b class="price total">${money(item.fee)}</b>`
    : `<span>Ngày</span><b>${fmtDate(item.date)}</b><span>Giờ</span><b>${rangeLabel(item.start_hour, item.end_hour)}</b>
       <span>Sân</span><b>${esc(item.court)}</b><span class="total">Học phí</span><b class="price total">${money(item.fee)}</b>`;
  const students = await api('/api/students');
  $('#enroll-student').innerHTML = students.length
    ? students.map((s) => `<option value="${s.id}">${esc(s.name)}${s.birth_year ? ` (${ageOf(s.birth_year)})` : ''} · ${LEVELS[s.level]}</option>`).join('')
    : '<option value="">— Chưa có hồ sơ học sinh —</option>';
  const payOn = bookingPolicy.payment?.enabled && item.fee > 0;
  $('#enroll-pay').hidden = !payOn;
  $('#enroll-pay').innerHTML = payOn ? `💳 Thanh toán học phí <b>${money(item.fee)}</b> qua VNPay. Chỗ được giữ <b>${bookingPolicy.payment.hold_minutes} phút</b>.` : '';
  $('#enroll-submit').textContent = payOn ? '💳 Thanh toán & đăng ký' : 'Đăng ký';
  $('#enroll-error').textContent = students.length ? '' : 'Hãy thêm hồ sơ học sinh trước.';
  $('#dlg-enroll').showModal();
}

// ----- students -----
async function loadStudents() {
  const list = await api('/api/students');
  $('#student-list').innerHTML = list.length ? list.map((s) => `<article class="card student ${selectedStudent === s.id ? 'selected' : ''}">
      <header><span class="player">${avatar(s.id + 100, s.name)}<div><span><b>${esc(s.name)}</b></span><small>${[ageOf(s.birth_year), level(s.level)].filter(Boolean).join(' · ')}</small></div></span>
        <span class="badge ${s.active_enrollments ? '' : 'gray'}">${s.active_enrollments} lớp</span></header>
      ${s.note ? `<p class="note">${esc(s.note)}</p>` : ''}
      <footer><span class="row-actions"><button class="ghost" data-student-edit="${s.id}">Sửa</button><button class="ghost danger" data-student-del="${s.id}">Xóa</button></span>
        <button class="primary" data-student-record="${s.id}">Kết quả học →</button></footer>
    </article>`).join('') : empty('Chưa có hồ sơ học sinh.<br>Bấm “Thêm hồ sơ học sinh” để bắt đầu.');
  if (selectedStudent && list.some((s) => s.id === selectedStudent)) await loadRecord(selectedStudent);
  else $('#student-record').innerHTML = '';
}

function skillBars(skills) {
  const keys = Object.keys(SKILLS).filter((k) => skills?.[k]);
  if (!keys.length) return '';
  return `<div class="skills">${keys.map((k) => `<div class="skill"><span>${SKILLS[k]}</span><i><b style="width:${skills[k] * 20}%"></b></i><em>${skills[k]}/5</em></div>`).join('')}</div>`;
}

async function loadRecord(id) {
  selectedStudent = id;
  const r = await api(`/api/students/${id}/record`);
  const ES = { active: ['Đang học', 'add'], pending_payment: ['Chờ thanh toán', 'update'] };
  const attended = r.sessions.filter((s) => s.attendance === 'present').length;
  const done = r.sessions.filter((s) => s.status === 'scheduled' && isPast(s.date, s.start_hour)).length;
  $('#student-record').innerHTML = `<div class="panel record">
    <h3 class="panel-title">📒 Kết quả học của ${esc(r.student.name)}</h3>
    <div class="stats mini">
      <div class="stat"><span class="ico">📚</span><div><small>Lớp đang học</small><strong>${r.enrollments.filter((e) => e.status === 'active').length}</strong></div></div>
      <div class="stat"><span class="ico">✅</span><div><small>Buổi có mặt</small><strong>${attended}/${done}</strong></div></div>
      <div class="stat"><span class="ico">📝</span><div><small>Nhận xét</small><strong>${r.notes.length}</strong></div></div>
    </div>
    <h4 class="sub-title">Lớp đã đăng ký</h4>
    ${r.enrollments.length ? `<div class="table-wrap"><table class="data"><thead><tr><th>Lớp</th><th>Giáo viên</th><th>Lịch</th><th>Học phí</th><th>Trạng thái</th><th></th></tr></thead><tbody>${
      r.enrollments.map((e) => `<tr><td><b>${esc(e.title)}</b><br><small class="muted">${esc(e.court)}</small></td><td>${esc(e.teacher)}</td>
        <td>${e.weekdays ? `${weekdaysText(e.weekdays)} · ` : e.session_date ? `${shortDate(e.session_date)} · ` : ''}${rangeLabel(e.start_hour, e.end_hour)}</td>
        <td>${money(e.fee)}${e.paid_amount ? `<br><small class="muted">Đã trả ${money(e.paid_amount)}</small>` : ''}</td>
        <td><span class="change ${ES[e.status][1]}">${ES[e.status][0]}</span>${e.status === 'pending_payment' ? `<br><small>còn <b data-hold-until="${e.hold_until}">${holdLeft(e.hold_until)}</b></small>` : ''}</td>
        <td class="row-actions">${e.status === 'pending_payment' ? `<button class="primary" data-enroll-pay="${e.id}">💳 Thanh toán</button>` : ''}<button class="ghost" data-enroll-cancel="${e.id}">Hủy đăng ký</button></td></tr>`).join('')}</tbody></table></div>`
      : '<p class="muted">Chưa đăng ký lớp nào — xem tab “Khóa học”.</p>'}
    <h4 class="sub-title">Lịch học & điểm danh</h4>
    ${r.sessions.length ? `<div class="session-chips">${r.sessions.map((s) => {
      const past = isPast(s.date, s.start_hour);
      const st = s.status === 'cancelled' ? ['Đã hủy', 'gray'] : s.attendance ? ATTEND[s.attendance] : past ? ['Chưa điểm danh', 'same'] : ['Sắp học', 'upcoming'];
      return `<div class="session-chip ${s.status === 'cancelled' ? 'is-off' : ''}"><b>${shortDate(s.date)}</b><small>${rangeLabel(s.start_hour, s.end_hour)} · ${esc(s.court)}</small><span class="change ${st[1]}">${st[0]}</span></div>`;
    }).join('')}</div>` : '<p class="muted">Chưa có buổi học.</p>'}
    <h4 class="sub-title">Nhận xét của giáo viên</h4>
    ${r.notes.length ? r.notes.map((n) => `<div class="note-card"><div class="note-head"><b>${esc(n.teacher)}</b><small>${esc(n.course || '')} · ${timeAgo(n.created_at)}</small></div>
      <p>${esc(n.comment)}</p>${skillBars(n.skills)}</div>`).join('') : '<p class="muted">Chưa có nhận xét.</p>'}
  </div>`;
  document.querySelectorAll('.card.student').forEach((el) => el.classList.toggle('selected', !!el.querySelector(`[data-student-record="${id}"]`)));
}

function openStudentForm(s = null) {
  const f = $('#form-student');
  f.reset();
  f.id.value = s?.id || '';
  f.name.value = s?.name || '';
  f.birth_year.value = s?.birth_year || '';
  f.level.value = s?.level || 'beginner';
  f.note.value = s?.note || '';
  $('#student-title').textContent = s ? 'Sửa hồ sơ học sinh' : 'Thêm học sinh';
  $('#student-error').textContent = '';
  $('#dlg-student').showModal();
}

// ----- teaching -----
let courtsCache = [];
async function fillCourtSelects() {
  if (!courtsCache.length) courtsCache = (await api(`/api/availability?date=${today()}`)).courts;
  document.querySelectorAll('[data-court-select]').forEach((sel) => {
    if (!sel.options.length) sel.innerHTML = courtsCache.map((c) => `<option value="${c.id}">${esc(c.name)} (${pad(c.open_hour)}–${pad(c.close_hour)}h)</option>`).join('');
  });
}

async function loadTeach() {
  $('#teach-apply').hidden = isTeacher();
  $('#teach-dash').hidden = !isTeacher();
  $('#teach-docs').hidden = false;
  run(loadDocs);
  if (!isTeacher()) {
    const p = await api('/api/teacher/me');
    const f = $('#form-apply');
    const S = {
      pending: '⏳ Hồ sơ đang chờ quản trị viên duyệt. Bạn có thể sửa và gửi lại.',
      rejected: `❌ Hồ sơ chưa được duyệt${p?.admin_note ? `: ${p.admin_note}` : ''}. Bạn có thể bổ sung và gửi lại.`,
      suspended: `⛔ Tài khoản giáo viên đang tạm ngưng${p?.admin_note ? `: ${p.admin_note}` : ''}.`,
    };
    $('#teach-status').textContent = p ? S[p.status] || '' : 'Gửi hồ sơ để được mở khóa học và buổi 1-1. Quản trị viên sẽ duyệt trong thời gian sớm nhất.';
    if (p && !f.contains(document.activeElement)) { f.bio.value = p.bio; f.experience.value = p.experience; f.achievements.value = p.achievements; }
    f.querySelector('button[type=submit]').textContent = p ? 'Gửi lại hồ sơ' : 'Gửi hồ sơ';
    f.querySelector('button[type=submit]').disabled = p?.status === 'suspended';
    return;
  }
  await fillCourtSelects();
  const { courses, sessions, profile } = await api('/api/teach/overview');
  const pf = $('#form-teacher-profile');
  if (!pf.contains(document.activeElement)) { pf.bio.value = profile.bio; pf.experience.value = profile.experience; pf.achievements.value = profile.achievements; }
  const cf = $('#form-course');
  if (!cf.start_date.value) cf.start_date.value = today();
  if (!$('#form-slot').date.value) $('#form-slot').date.value = today();
  $('#teach-sessions').innerHTML = sessions.length
    ? `<table class="data"><thead><tr><th>Ngày</th><th>Giờ</th><th>Lớp</th><th>Sân</th><th>Học sinh</th><th>Điểm danh</th><th></th></tr></thead><tbody>${
      sessions.map((s) => {
        const past = isPast(s.date, s.end_hour > 23 ? 23 : s.end_hour);
        return `<tr class="${past ? 'is-past-row' : ''}"><td><b>${shortDate(s.date)}</b></td><td>${rangeLabel(s.start_hour, s.end_hour)}</td>
          <td>${esc(s.title || 'Buổi học')}${s.kind === 'private' ? ' <span class="badge">1-1</span>' : ''}</td><td>${esc(s.court)}</td>
          <td>${s.students}/${s.capacity}</td><td>${s.students ? (s.marked ? `✅ ${s.marked}/${s.students}` : past ? '<span class="change update">Chưa điểm danh</span>' : '—') : '—'}</td>
          <td><button class="ghost" data-session-open="${s.id}">${past ? 'Điểm danh & nhận xét' : 'Chi tiết'}</button></td></tr>`;
      }).join('')}</tbody></table>`
    : `<table class="data"><tbody><tr><td>${empty('Chưa có buổi dạy nào.')}</td></tr></tbody></table>`;
  $('#teach-courses').innerHTML = courses.length
    ? `<table class="data"><thead><tr><th>Khóa học</th><th>Lịch</th><th>Buổi</th><th>Học sinh</th><th>Học phí</th><th></th></tr></thead><tbody>${
      courses.map((c) => `<tr class="${c.status === 'cancelled' ? 'is-off' : ''}"><td><b>${esc(c.title)}</b><br><small class="muted">${esc(c.court)} · ${level(c.level)}</small></td>
        <td>${weekdaysText(c.weekdays)} · ${rangeLabel(c.start_hour, c.end_hour)}</td><td>${c.upcoming} sắp tới / ${c.sessions}</td>
        <td>${c.taken}/${c.capacity}</td><td>${money(c.fee)}</td>
        <td>${c.status === 'cancelled' ? '<span class="badge gray">Đã hủy</span>' : `<button class="ghost danger" data-course-cancel="${c.id}">Hủy khóa</button>`}</td></tr>`).join('')}</tbody></table>`
    : `<table class="data"><tbody><tr><td>${empty('Chưa mở khóa học nào.')}</td></tr></tbody></table>`;
}

function courseBody(f) {
  const fd = new FormData(f);
  return {
    title: fd.get('title'), description: fd.get('description'), level: fd.get('level'), court_id: Number(fd.get('court_id')),
    weekdays: fd.getAll('weekdays').map(Number), start_hour: Number(fd.get('start_hour')), end_hour: Number(fd.get('end_hour')),
    start_date: fd.get('start_date'), sessions: Number(fd.get('sessions')), capacity: Number(fd.get('capacity')), fee: Number(fd.get('fee')),
  };
}

function renderConflicts(dates, conflicts, canSkip) {
  $('#course-check').innerHTML = `<div class="preview ${conflicts.length ? 'bad' : 'ok'}">
    <p class="preview-head">${conflicts.length ? `⚠️ ${conflicts.length}/${dates.length} buổi bị trùng lịch:` : `✅ Cả ${dates.length} buổi đều giữ được sân.`}</p>
    ${conflicts.length ? `<ul class="conflicts">${conflicts.map((x) => `<li><b>${shortDate(x.date)}</b> — ${esc(x.reason)}</li>`).join('')}</ul>` : ''}
    <div class="session-chips">${dates.map((d) => `<span class="pill ${conflicts.some((x) => x.date === d) ? 'warn' : 'ok'}">${shortDate(d)}</span>`).join('')}</div>
    ${conflicts.length && canSkip ? '<button type="button" class="primary" id="btn-course-skip">Vẫn mở khóa, bỏ qua các buổi trùng</button>' : ''}
  </div>`;
}

async function openSession(id) {
  openSessionId = id;
  const { session: s, roster, can_mark } = await api(`/api/teach/sessions/${id}`);
  $('#session-title').textContent = s.title || 'Buổi học';
  $('#session-sub').textContent = `${fmtDate(s.date)} · ${rangeLabel(s.start_hour, s.end_hour)}`;
  $('#btn-save-attendance').disabled = !can_mark || !roster.length;
  $('#btn-cancel-session').hidden = isPast(s.date, s.start_hour);
  $('#session-roster').innerHTML = (can_mark ? '' : '<p class="muted small">⏳ Điểm danh mở từ 1 giờ trước giờ học. Bạn vẫn có thể ghi nhận xét cho học sinh.</p>')
    + (roster.length ? roster.map((st) => `<div class="roster-row" data-roster="${st.id}">
      <div class="roster-head">
        <span class="player">${avatar(st.id + 100, st.name, 'sm')}<div><span><b>${esc(st.name)}</b></span><small>${[ageOf(st.birth_year), level(st.level)].filter(Boolean).join(' · ')}</small></div></span>
        <small class="muted">PH: ${esc(st.parent_name)} · <a href="tel:${esc(st.parent_phone || '')}">${esc(VNPhone.format(st.parent_phone || ''))}</a></small>
        <span class="attend-pick">${Object.entries(ATTEND).map(([k, [label]]) => `<button type="button" class="attend ${st.attendance === k ? `on ${k}` : ''}" data-attend="${k}" ${can_mark ? '' : 'disabled'}>${label}</button>`).join('')}</span>
      </div>
      <details class="note-form"><summary>📝 Nhận xét & chấm kỹ năng${st.last_note ? ` <small class="muted">(lần trước: ${timeAgo(st.last_note.created_at)})</small>` : ''}</summary>
        ${st.last_note ? `<p class="muted small">Lần trước: “${esc(st.last_note.comment)}”</p>` : ''}
        <textarea rows="2" maxlength="1500" placeholder="Nhận xét buổi học..." data-note-text></textarea>
        <div class="skill-pick">${Object.entries(SKILLS).map(([k, label]) => `<label>${label}<select data-skill="${k}"><option value="">—</option>${[1, 2, 3, 4, 5].map((v) => `<option value="${v}" ${st.last_note?.skills?.[k] === v ? 'selected' : ''}>${v}</option>`).join('')}</select></label>`).join('')}</div>
        <button type="button" class="ghost" data-note-send="${st.id}">Gửi nhận xét cho phụ huynh</button>
      </details>
    </div>`).join('') : empty('Chưa có học sinh đăng ký buổi này.'));
  if (!$('#dlg-session').open) $('#dlg-session').showModal();
}

function saveAttendance() {
  const entries = [...document.querySelectorAll('[data-roster]')].map((row) => ({
    student_id: Number(row.dataset.roster), status: row.querySelector('.attend.on')?.dataset.attend,
  })).filter((e) => e.status);
  if (!entries.length) { toast('Chưa chọn trạng thái cho học sinh nào', true); return; }
  run(async () => {
    const r = await api(`/api/teach/sessions/${openSessionId}/attendance`, { method: 'PUT', body: { entries } });
    toast(`Đã lưu điểm danh ${r.saved} học sinh`);
    run(loadTeach);
  });
}

function sendNote(studentId, btn) {
  const box = btn.closest('.note-form');
  const skills = Object.fromEntries([...box.querySelectorAll('[data-skill]')].filter((s) => s.value).map((s) => [s.dataset.skill, Number(s.value)]));
  run(async () => {
    await api('/api/teach/notes', { method: 'POST', body: { student_id: studentId, session_id: openSessionId, comment: box.querySelector('[data-note-text]').value, skills } });
    toast('Đã gửi nhận xét cho phụ huynh');
    box.querySelector('[data-note-text]').value = '';
    box.open = false;
  });
}

// ----- admin: teacher applications -----
// ---------- teacher documents (certificates / proof photos) ----------
const DOC_KIND = { certificate: '📜 Chứng chỉ', achievement: '🏅 Danh hiệu', other: '📄 Khác' };
const DOC_STATUS = { pending: ['Chờ xác minh', 'update'], verified: ['Đã xác minh', 'add'], rejected: ['Không được chấp nhận', 'deactivate'] };
const MAX_UPLOAD = 5 * 1024 * 1024;
const docUrl = (id) => `/api/teacher-docs/${id}/file`;

function docThumb(d) {
  return d.mime === 'application/pdf'
    ? `<a class="doc-thumb pdf" href="${docUrl(d.id)}" target="_blank" rel="noopener" title="Mở PDF">📄<small>PDF</small></a>`
    : `<a class="doc-thumb" href="${docUrl(d.id)}" target="_blank" rel="noopener" title="Xem ảnh gốc"><img src="${docUrl(d.id)}" alt="${esc(d.title)}" loading="lazy"></a>`;
}

async function loadDocs() {
  const docs = await api('/api/teacher/documents');
  $('#doc-list').innerHTML = docs.length ? docs.map((d) => {
    const [label, cls] = DOC_STATUS[d.status];
    return `<div class="doc-card">
      ${docThumb(d)}
      <div class="doc-info">
        <b>${esc(d.title)}</b>
        <small class="muted">${DOC_KIND[d.kind]} · ${(d.size / 1024 / 1024).toFixed(1)}MB</small>
        <span class="change ${cls}">${label}</span>
        ${d.admin_note ? `<small class="muted">“${esc(d.admin_note)}”</small>` : ''}
        <label class="check small"><input type="checkbox" data-doc-public="${d.id}" ${d.is_public ? 'checked' : ''}> Công khai</label>
        <button class="ghost danger small-btn" data-doc-del="${d.id}">Xóa</button>
      </div>
    </div>`;
  }).join('') : '<p class="muted">Chưa có file nào. Hồ sơ có minh chứng sẽ được duyệt nhanh và tạo niềm tin với phụ huynh hơn.</p>';
}

async function uploadDoc(form) {
  const file = form.file.files[0];
  if (!file) { toast('Hãy chọn file', true); return; }
  if (file.size > MAX_UPLOAD) { toast('File quá lớn (tối đa 5MB)', true); return; }
  if (!['image/jpeg', 'image/png', 'image/webp', 'application/pdf'].includes(file.type)) { toast('Chỉ nhận ảnh JPG, PNG, WEBP hoặc file PDF', true); return; }
  const qs = new URLSearchParams({ title: form.title.value, kind: form.kind.value, public: form.public.checked ? '1' : '0' });
  $('#btn-doc-upload').disabled = true;
  $('#doc-progress').textContent = '⏳ Đang tải lên...';
  try {
    const res = await fetch(`/api/teacher/documents?${qs}`, { method: 'POST', headers: { 'Content-Type': file.type }, body: file });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Tải lên thất bại');
    toast('Đã tải lên — chờ quản trị viên xác minh');
    form.reset();
    $('#doc-file-label').textContent = '📤 Chọn ảnh (JPG, PNG, WEBP) hoặc PDF · tối đa 5MB';
    await loadDocs();
  } catch (err) {
    toast(err.message, true);
  } finally {
    $('#btn-doc-upload').disabled = false;
    $('#doc-progress').textContent = '';
  }
}

// Public teacher profile (from the course catalogue)
async function openTeacherProfile(id) {
  const t = await api(`/api/teachers/${id}`);
  $('#tp-avatar').innerHTML = avatar(t.id, t.name);
  $('#tp-name').textContent = t.name;
  $('#tp-body').innerHTML = `
    <p>${esc(t.bio)}</p>
    ${t.experience ? `<p><b>💼 Kinh nghiệm:</b> ${esc(t.experience)}</p>` : ''}
    ${t.achievements ? `<p><b>🏅 Thành tích:</b> ${esc(t.achievements)}</p>` : ''}
    <h4 class="sub-title">Chứng chỉ & minh chứng đã xác minh</h4>
    ${t.documents.length ? `<div class="doc-gallery">${t.documents.map((d) => `<figure>${docThumb(d)}<figcaption>✅ ${esc(d.title)}<small>${DOC_KIND[d.kind]}</small></figcaption></figure>`).join('')}</div>`
      : '<p class="muted">Giáo viên chưa công khai minh chứng nào.</p>'}`;
  $('#dlg-teacher').showModal();
}

// ---------- admin: tabs ----------
let adminTab = 'overview';
const ADMIN_LOADERS = { courts: () => Promise.all([loadCourtStats(), loadAdminReviews()]), students: () => loadAdminStudents(), teachers: () => loadAdminTeachers(), promo: () => loadPromo(), stats: () => loadStats() };

function switchAdminTab(tab) {
  adminTab = tab;
  applyAdminTab();
  const load = ADMIN_LOADERS[tab];
  if (load) run(load);
}
function applyAdminTab() {
  document.querySelectorAll('[data-admin-tab]').forEach((b) => b.classList.toggle('active', b.dataset.adminTab === adminTab));
  document.querySelectorAll('#view-admin [data-admin-pane]').forEach((p) => (p.hidden = p.dataset.adminPane !== adminTab));
}

// ---------- admin: courts performance ----------
function courtRange() {
  const v = $('#court-range').value;
  const d = (off) => toISO(new Date(Date.now() + off * 86_400_000));
  if (v === 'month') { const n = new Date(); return { from: toISO(new Date(n.getFullYear(), n.getMonth(), 1)), to: d(0) }; }
  if (v === 'next7') return { from: d(0), to: d(6) };
  return { from: d(-(Number(v) - 1)), to: d(0) };
}

async function loadCourtStats() {
  const { from, to } = courtRange();
  const r = await api(`/api/admin/courts/stats?from=${from}&to=${to}`);
  $('#court-range-label').textContent = `Từ ${shortDate(r.from)} đến ${shortDate(r.to)} (${r.days} ngày) · lấp đầy = (giờ khách đặt + giờ lớp học) / giờ mở cửa`;
  const total = r.courts.reduce((t, c) => ({ revenue: t.revenue + c.revenue, paid: t.paid + c.paid, hours: t.hours + c.play_hours + c.class_hours, open: t.open + (c.active ? c.open_hours : 0) }), { revenue: 0, paid: 0, hours: 0, open: 0 });
  $('#court-stats').innerHTML = `
    <div class="stats mini">
      <div class="stat"><span class="ico">💰</span><div><small>Doanh thu đặt sân</small><strong>${money(total.revenue)}</strong></div></div>
      <div class="stat"><span class="ico">💳</span><div><small>Đã thu online</small><strong>${money(total.paid)}</strong></div></div>
      <div class="stat"><span class="ico">⏱️</span><div><small>Giờ sử dụng</small><strong>${total.hours} giờ</strong></div></div>
      <div class="stat"><span class="ico">📊</span><div><small>Lấp đầy trung bình</small><strong>${total.open ? Math.round((total.hours / total.open) * 100) : 0}%</strong></div></div>
    </div>
    <div class="court-perf">${r.courts.map((c) => `<article class="card court-card-stat ${c.active ? '' : 'is-past'}">
      <header><h3>${esc(c.name)}</h3>${c.active ? `<span class="badge">${pad(c.open_hour)}–${pad(c.close_hour)}h</span>` : '<span class="badge gray">Đang ẩn</span>'}</header>
      <div class="progress-row"><div class="progress"><span style="width:${Math.min(100, c.occupancy)}%"></span></div>${c.occupancy}%</div>
      <dl class="kv">
        <dt>Lượt đặt</dt><dd>${c.bookings}</dd>
        <dt>Giờ khách đặt</dt><dd>${c.play_hours} giờ</dd>
        <dt>Giờ lớp học</dt><dd>${c.class_hours} giờ</dd>
        <dt>Doanh thu</dt><dd><b>${money(c.revenue)}</b></dd>
        <dt>Đã thu online</dt><dd>${money(c.paid)}</dd>
        <dt>Đang chờ thanh toán</dt><dd>${c.pending}</dd>
        <dt>Lượt sắp tới</dt><dd>${c.upcoming}</dd>
      </dl>
    </article>`).join('')}</div>`;
}

// ---------- admin: teachers ----------
let adminTeachers = [];
const TEACHER_ST = { pending: ['Chờ duyệt', 'update'], approved: ['Đã duyệt', 'add'], rejected: ['Từ chối', 'deactivate'], suspended: ['Tạm ngưng', 'deactivate'] };

async function loadAdminTeachers() {
  adminTeachers = await api('/api/admin/teachers');
  const pending = adminTeachers.filter((t) => t.status === 'pending').length + adminTeachers.reduce((n, t) => n + t.documents.filter((d) => d.status === 'pending').length, 0);
  $('#badge-teachers').hidden = !pending;
  $('#badge-teachers').textContent = pending;
  renderAdminTeachers();
}

function renderAdminTeachers() {
  const q = $('#teacher-q').value.trim().toLowerCase();
  const st = $('#teacher-status').value;
  const list = adminTeachers.filter((t) => (!st || t.status === st) && (!q || `${t.name} ${t.email} ${t.phone}`.toLowerCase().includes(q)));
  $('#admin-teachers').innerHTML = list.length
    ? `<thead><tr><th>Giáo viên</th><th>Hồ sơ</th><th>Minh chứng</th><th>Giảng dạy</th><th>Trạng thái</th><th></th></tr></thead><tbody>${
      list.map((t) => `<tr><td><span class="user-cell">${avatar(t.user_id, t.name, 'sm')}<span><button class="link-btn plain teacher-link" data-admin-teacher="${t.user_id}">${esc(t.name)} ›</button><br><small class="muted">${esc(t.email)} · ${esc(VNPhone.format(t.phone || ''))}</small></span></span></td>
        <td class="bio-cell"><small>${esc(t.bio)}</small>${t.experience ? `<br><small class="muted">💼 ${esc(t.experience)}</small>` : ''}${t.achievements ? `<br><small class="muted">🏅 ${esc(t.achievements)}</small>` : ''}</td>
        <td class="doc-admin">${t.documents.length ? t.documents.map((d) => `<div class="doc-row">${docThumb(d)}<div><b>${esc(d.title)}</b><small class="muted">${DOC_KIND[d.kind]}${d.is_public ? '' : ' · riêng tư'}</small>
          <span class="change ${DOC_STATUS[d.status][1]}">${DOC_STATUS[d.status][0]}</span>
          <span class="row-actions">${d.status !== 'verified' ? `<button class="ghost small-btn" data-doc-set="${d.id}|verified">✓ Xác minh</button>` : ''}${d.status !== 'rejected' ? `<button class="ghost danger small-btn" data-doc-set="${d.id}|rejected">✕ Từ chối</button>` : ''}</span></div></div>`).join('') : '<small class="muted">Chưa có</small>'}</td>
        <td class="teach-stats"><small>📚 ${t.stats.open_courses} khóa · 👧 ${t.stats.students} HS</small><small>✅ ${t.stats.taught} buổi đã dạy · ${t.stats.upcoming} sắp tới</small>
          <small>📋 Chuyên cần ${t.stats.attendance_rate == null ? '—' : `${t.stats.attendance_rate}%`} · 📝 ${t.stats.notes}</small><small>💰 ${money(t.stats.paid)} / ${money(t.stats.fees)}</small></td>
        <td><span class="change ${TEACHER_ST[t.status][1]}">${TEACHER_ST[t.status][0]}</span>${t.admin_note ? `<br><small class="muted">${esc(t.admin_note)}</small>` : ''}</td>
        <td class="row-actions">${t.status !== 'approved' ? `<button class="primary" data-teacher-set="${t.user_id}|approved">${t.status === 'suspended' ? 'Mở lại' : 'Duyệt'}</button>` : ''}
          ${t.status === 'pending' ? `<button class="ghost" data-teacher-set="${t.user_id}|rejected">Từ chối</button>` : ''}
          ${t.status === 'approved' ? `<button class="ghost danger" data-teacher-set="${t.user_id}|suspended">Tạm ngưng</button>` : ''}</td></tr>`).join('')}</tbody>`
    : `<tbody><tr><td>${empty(adminTeachers.length ? 'Không có giáo viên phù hợp bộ lọc.' : 'Chưa có hồ sơ giáo viên nào.')}</td></tr></tbody>`;
}

async function openAdminTeacher(id) {
  const { teacher: t, stats: s, courses, sessions } = await api(`/api/admin/teachers/${id}/detail`);
  $('#at-avatar').innerHTML = avatar(t.id, t.name);
  $('#at-name').textContent = t.name;
  $('#at-sub').innerHTML = `${esc(t.email)} · <a href="tel:${esc(t.phone || '')}">${esc(VNPhone.format(t.phone || ''))}</a> · ${TEACHER_ST[t.status][0]}`;
  $('#at-body').innerHTML = `
    <div class="stats mini">
      <div class="stat"><span class="ico">📚</span><div><small>Khóa đang mở</small><strong>${s.open_courses}</strong></div></div>
      <div class="stat"><span class="ico">👧</span><div><small>Học sinh</small><strong>${s.students}</strong></div></div>
      <div class="stat"><span class="ico">✅</span><div><small>Buổi đã dạy</small><strong>${s.taught}</strong></div></div>
      <div class="stat"><span class="ico">📋</span><div><small>Chuyên cần</small><strong>${s.attendance_rate == null ? '—' : s.attendance_rate + '%'}</strong></div></div>
    </div>
    <h4 class="sub-title">Khóa học</h4>
    ${courses.length ? `<div class="table-wrap"><table class="data"><thead><tr><th>Khóa</th><th>Lịch</th><th>Buổi</th><th>HS</th><th>Học phí</th><th></th></tr></thead><tbody>${
      courses.map((c) => `<tr class="${c.status === 'cancelled' ? 'is-off' : ''}"><td><b>${esc(c.title)}</b><br><small class="muted">${esc(c.court)}</small></td>
        <td>${weekdaysText(c.weekdays)} · ${rangeLabel(c.start_hour, c.end_hour)}</td><td>${c.upcoming}/${c.sessions}</td><td>${c.taken}/${c.capacity}</td><td>${money(c.fee)}</td>
        <td>${c.status === 'cancelled' ? '<span class="badge gray">Đã hủy</span>' : `<button class="ghost danger small-btn" data-admin-course-cancel="${c.id}|${t.id}">Hủy khóa</button>`}</td></tr>`).join('')}</tbody></table></div>`
      : '<p class="muted">Chưa có khóa học.</p>'}
    <h4 class="sub-title">Lịch dạy (30 ngày qua & sắp tới)</h4>
    ${sessions.length ? `<div class="session-chips">${sessions.map((x) => {
      const past = isPast(x.date, x.start_hour);
      const tagText = past ? (x.students ? (x.marked ? `✅ ${x.marked}/${x.students}` : '⚠️ Chưa điểm danh') : 'Không có HS') : `${x.students}/${x.capacity} HS`;
      return `<div class="session-chip"><b>${shortDate(x.date)}</b><small>${rangeLabel(x.start_hour, x.end_hour)} · ${esc(x.court)}</small><small>${esc(x.title || 'Buổi học')}</small><span class="change ${past && x.students && !x.marked ? 'update' : 'same'}">${tagText}</span></div>`;
    }).join('')}</div>` : '<p class="muted">Không có buổi dạy.</p>'}`;
  if (!$('#dlg-admin-teacher').open) $('#dlg-admin-teacher').showModal();
}

// ---------- admin: students ----------
let adminStudents = [];
async function loadAdminStudents() {
  adminStudents = await api('/api/admin/students');
  renderAdminStudents();
}

function renderAdminStudents() {
  const q = $('#student-q').value.trim().toLowerCase();
  const f = $('#student-filter').value;
  const list = adminStudents.filter((s) => (!q || `${s.name} ${s.parent_name} ${s.parent_phone} ${s.parent_email}`.toLowerCase().includes(q))
    && (!f || (f === 'active' && s.active) || (f === 'unpaid' && s.unpaid) || (f === 'none' && !s.active)));
  $('#admin-students').innerHTML = list.length
    ? `<thead><tr><th>Học sinh</th><th>Phụ huynh</th><th>Lớp</th><th>Chuyên cần</th><th>Nhận xét gần nhất</th><th></th></tr></thead><tbody>${
      list.map((s) => `<tr><td><span class="user-cell">${avatar(s.id + 100, s.name, 'sm')}<span><b>${esc(s.name)}</b><br><small class="muted">${[ageOf(s.birth_year), level(s.level)].filter(Boolean).join(' · ')}</small></span></span></td>
        <td>${esc(s.parent_name)}<br><small class="muted"><a href="tel:${esc(s.parent_phone || '')}">${esc(VNPhone.format(s.parent_phone || ''))}</a> · ${esc(s.parent_email)}</small></td>
        <td>${s.active ? `<span class="badge">${s.active} lớp</span>` : '<span class="badge gray">Chưa học</span>'}${s.unpaid ? ` <span class="change update">${s.unpaid} chưa đóng đủ</span>` : ''}</td>
        <td>${s.marked ? `${s.present}/${s.marked} buổi` : '—'}</td>
        <td>${s.last_note ? timeAgo(s.last_note) : '—'}</td>
        <td><button class="ghost" data-admin-student="${s.id}">Chi tiết</button></td></tr>`).join('')}</tbody>`
    : `<tbody><tr><td>${empty(adminStudents.length ? 'Không có học sinh phù hợp bộ lọc.' : 'Chưa có hồ sơ học sinh nào.')}</td></tr></tbody>`;
}

async function openAdminStudent(id) {
  const r = await api(`/api/admin/students/${id}/record`);
  const s = r.student;
  const ES = { active: ['Đang học', 'add'], pending_payment: ['Chờ thanh toán', 'update'] };
  $('#as-avatar').innerHTML = avatar(s.id + 100, s.name);
  $('#as-name').textContent = s.name;
  $('#as-sub').innerHTML = `${[ageOf(s.birth_year), level(s.level)].filter(Boolean).join(' · ')} · PH: ${esc(r.parent.name)} · <a href="tel:${esc(r.parent.phone || '')}">${esc(VNPhone.format(r.parent.phone || ''))}</a>`;
  $('#as-body').innerHTML = `
    ${s.note ? `<p class="note">${esc(s.note)}</p>` : ''}
    <h4 class="sub-title">Lớp đã đăng ký</h4>
    ${r.enrollments.length ? `<div class="table-wrap"><table class="data"><thead><tr><th>Lớp</th><th>Giáo viên</th><th>Học phí</th><th>Trạng thái</th><th></th></tr></thead><tbody>${
      r.enrollments.map((e) => `<tr><td><b>${esc(e.title)}</b><br><small class="muted">${e.weekdays ? weekdaysText(e.weekdays) + ' · ' : e.session_date ? shortDate(e.session_date) + ' · ' : ''}${rangeLabel(e.start_hour, e.end_hour)} · ${esc(e.court)}</small></td>
        <td>${esc(e.teacher)}</td><td>${money(e.fee)}<br><small class="${e.paid_amount >= e.fee ? 'ok-text' : 'muted'}">${e.paid_amount >= e.fee ? '✓ Đã đóng đủ' : `Đã đóng ${money(e.paid_amount)}`}</small></td>
        <td><span class="change ${ES[e.status][1]}">${ES[e.status][0]}</span></td>
        <td class="row-actions">${e.paid_amount < e.fee ? `<button class="primary small-btn" data-admin-paid="${e.id}|${s.id}">💵 Đã thu tiền</button>` : ''}<button class="ghost danger small-btn" data-admin-unenroll="${e.id}|${s.id}">Hủy đăng ký</button></td></tr>`).join('')}</tbody></table></div>`
      : '<p class="muted">Chưa đăng ký lớp nào.</p>'}
    <h4 class="sub-title">Lịch học & điểm danh</h4>
    ${r.sessions.length ? `<div class="session-chips">${r.sessions.map((x) => {
      const past = isPast(x.date, x.start_hour);
      const st = x.status === 'cancelled' ? ['Đã hủy', 'gray'] : x.attendance ? ATTEND[x.attendance] : past ? ['Chưa điểm danh', 'same'] : ['Sắp học', 'upcoming'];
      return `<div class="session-chip ${x.status === 'cancelled' ? 'is-off' : ''}"><b>${shortDate(x.date)}</b><small>${rangeLabel(x.start_hour, x.end_hour)} · ${esc(x.court)}</small><span class="change ${st[1]}">${st[0]}</span></div>`;
    }).join('')}</div>` : '<p class="muted">Chưa có buổi học.</p>'}
    <h4 class="sub-title">Nhận xét của giáo viên</h4>
    ${r.notes.length ? r.notes.map((n) => `<div class="note-card"><div class="note-head"><b>${esc(n.teacher)}</b><small>${esc(n.course || '')} · ${timeAgo(n.created_at)}</small></div><p>${esc(n.comment)}</p>${skillBars(n.skills)}</div>`).join('') : '<p class="muted">Chưa có nhận xét.</p>'}`;
  if (!$('#dlg-admin-student').open) $('#dlg-admin-student').showModal();
}

// ---------- admin: users ----------
let adminUsers = [];
function renderAdminUsers(users = adminUsers) {
  adminUsers = users;
  const q = $('#user-q').value.trim().toLowerCase();
  const role = $('#user-role').value;
  const list = users.filter((u) => (!q || `${u.name} ${u.email} ${u.phone}`.toLowerCase().includes(q))
    && (!role || (role === 'admin' && u.role === 'admin') || (role === 'teacher' && u.teacher_status === 'approved')
      || (role === 'parent' && u.students) || (role === 'locked' && u.disabled_at)));
  $('#admin-users').innerHTML = list.length
    ? `<thead><tr><th>Người dùng</th><th>Email</th><th>Số điện thoại</th><th>Trình độ</th><th>Vai trò</th><th>Lượt đặt</th><th>Ngày tạo</th><th></th></tr></thead><tbody>${
      list.map((u) => `<tr class="${u.disabled_at ? 'is-off' : ''}">
        <td><span class="user-cell">${avatar(u.id, u.name, 'sm')}${esc(u.name)}</span></td>
        <td>${esc(u.email)}</td>
        <td>${u.phone ? `<a href="tel:${esc(u.phone)}">${esc(VNPhone.format(u.phone))}</a>` : '<span class="muted">—</span>'}</td>
        <td>${level(u.level)}</td>
        <td class="role-tags">${u.role === 'admin' ? '<span class="badge">Admin</span>' : '<span class="badge gray">Người chơi</span>'}
          ${u.teacher_status === 'approved' ? '<span class="badge lesson">Giáo viên</span>' : u.teacher_status === 'pending' ? '<span class="change update">Xin làm GV</span>' : ''}
          ${u.students ? `<span class="badge">👧 ${u.students} HS</span>` : ''}${u.disabled_at ? '<span class="change deactivate">🔒 Đã khóa</span>' : ''}</td>
        <td>${u.bookings}</td><td>${esc(u.created_at.slice(0, 10))}</td>
        <td>${u.role === 'admin' ? '' : u.disabled_at ? `<button class="ghost small-btn" data-user-lock="${u.id}|0">🔓 Mở khóa</button>` : `<button class="ghost danger small-btn" data-user-lock="${u.id}|1">🔒 Khóa</button>`}</td>
      </tr>`).join('')}</tbody>`
    : `<tbody><tr><td>${empty('Không có người dùng phù hợp bộ lọc.')}</td></tr></tbody>`;
}

// ---------- events ----------
function joinMatch(id) {
  run(async () => { await api(`/api/matches/${id}/join`, { method: 'POST' }); toast('Đã tham gia kèo!'); reload(); });
}

document.addEventListener('click', (e) => {
  const link = e.target.closest('[data-auth-link]');
  if (link) { e.preventDefault(); switchAuth(link.dataset.authLink); return; }

  const t = e.target.closest('button');
  if (!t) return;
  const d = t.dataset;

  if (d.view) show(d.view);
  else if (d.auth) switchAuth(d.auth);
  else if (d.openAuth) openAuth('', d.openAuth);
  else if (d.date) pickDate(d.date);
  else if (d.courtPick) pickCourt(Number(d.courtPick));
  else if (d.slot) pickHour(Number(d.slot));
  else if ('clearSlots' in d) { clearSelection(); renderSlots(); renderCourts(); renderBookBar(); }
  else if (t.id === 'btn-proceed') proceedBooking();
  else if ('gotoMatches' in d) show('matches');
  else if (d.join) requireLogin('Đăng nhập để tham gia kèo này.', () => joinMatch(d.join));
  else if (d.leave) run(async () => { await api(`/api/matches/${d.leave}/leave`, { method: 'POST' }); toast('Đã rời kèo'); reload(); });
  else if (d.cancel) {
    const paid = Number(d.paid) || 0;
    if (confirm(`Hủy lượt đặt sân này? Kèo ghép (nếu có) cũng sẽ bị hủy.${paid ? `\n\n💳 Lượt này đã thanh toán online ${money(paid)}. Khoản này sẽ được ghi vào danh sách cần hoàn tiền và sân sẽ liên hệ hoàn tiền theo quy định.` : ''}`)) {
      run(async () => { const r = await api(`/api/bookings/${d.cancel}`, { method: 'DELETE' }); toast(refundToast('Đã hủy đặt sân', r.refund_amount)); reload(); });
    }
  }
  else if (d.seriesCancel) {
    if (confirm('Hủy tất cả các buổi sắp tới của lịch cố định này?\n\nCác buổi đã thanh toán online sẽ được ghi vào danh sách cần hoàn tiền.')) {
      run(async () => { const r = await api(`/api/series/${d.seriesCancel}`, { method: 'DELETE' }); toast(refundToast(`Đã hủy ${r.cancelled} buổi${r.kept.length ? ` · ${r.kept.length} buổi quá sát giờ nên giữ lại` : ''}`, r.refund_amount)); reload(); });
    }
  }
  else if (d.refundDone) {
    const note = prompt('Ghi chú hoàn tiền (gửi kèm cho khách), VD: "Đã chuyển khoản VCB ngày 12/12":', '');
    if (note !== null) run(async () => { await api(`/api/admin/refunds/${d.refundDone}`, { method: 'PUT', body: { note } }); toast('Đã ghi nhận hoàn tiền và báo cho khách'); loadRefunds(); });
  }
  else if (d.saveCourt) saveCourt(d.saveCourt);
  else if (d.template) downloadTemplate(d.template);
  else if (t.id === 'btn-bell') toggleNotices();
  else if (t.id === 'btn-notice-read') run(async () => { await api('/api/notifications/read', { method: 'POST' }); await loadNotices(); });
  else if (d.noticeView) { toggleNotices(false); show(d.noticeView); }
  else if ('openProfile' in d) openProfile();
  else if (d.profileTab) switchProfileTab(d.profileTab);
  else if (d.closeDialog) $('#' + d.closeDialog).close();
  else if (d.sendOtp) sendOtp(d.sendOtp, t);
  else if (d.learnTab) switchLearnTab(d.learnTab);
  else if ('clearCourtFilter' in d) { $('#area-filter').value = ''; $('#court-q').value = ''; $('#near-radius').value = '0'; onCourtFilterChange(); }
  else if (t.id === 'btn-near') toggleNear();
  else if (t.id === 'btn-here') fillHere();
  else if (d.courtInfo) run(() => openCourtInfo(Number(d.courtInfo)));
  else if (d.reviewCourt) run(() => openCourtInfo(Number(d.reviewCourt), { review: true }));
  else if (d.courtPickInfo) { pickCourt(Number(d.courtPickInfo)); $('#dlg-court').close(); $('#book-bar').scrollIntoView({ block: 'center', behavior: 'smooth' }); }
  else if (d.gallery) { $('#gallery-main').src = photoUrl(d.gallery); t.parentElement.querySelectorAll('.thumb').forEach((x) => x.classList.toggle('on', x === t)); }
  else if (d.courtAdmin) run(() => openCourtAdmin(Number(d.courtAdmin)));
  else if (d.photoDel) { if (confirm('Xóa ảnh này?')) run(async () => { await api(`/api/admin/court-photos/${d.photoDel}`, { method: 'DELETE' }); refreshCourtPhotos(); }); }
  else if (d.photoCover) run(async () => { await api(`/api/admin/court-photos/${d.photoCover}/cover`, { method: 'POST' }); toast('Đã đặt làm ảnh bìa'); refreshCourtPhotos(); });
  else if (d.adminTab) switchAdminTab(d.adminTab);
  else if (d.adminTeacher) run(() => openAdminTeacher(Number(d.adminTeacher)));
  else if (d.adminStudent) run(() => openAdminStudent(Number(d.adminStudent)));
  else if (d.adminCourseCancel) { const [cid, tid] = d.adminCourseCancel.split('|'); const reason = prompt('Hủy các buổi còn lại của khóa này? Nhập lý do (gửi phụ huynh & giáo viên):', ''); if (reason !== null) run(async () => { const r = await api(`/api/admin/courses/${cid}`, { method: 'DELETE', body: { reason } }); toast(`Đã hủy khóa (${r.cancelled_sessions} buổi)`); openAdminTeacher(Number(tid)); loadAdminTeachers(); }); }
  else if (d.adminPaid) { const [eid, sid] = d.adminPaid.split('|'); if (confirm('Xác nhận đã thu đủ học phí cho đăng ký này?')) run(async () => { await api(`/api/admin/enrollments/${eid}/paid`, { method: 'POST' }); toast('Đã ghi nhận thu học phí'); openAdminStudent(Number(sid)); loadAdminStudents(); }); }
  else if (d.adminUnenroll) { const [eid, sid] = d.adminUnenroll.split('|'); const reason = prompt('Hủy đăng ký này? Nhập lý do (gửi phụ huynh):', ''); if (reason !== null) run(async () => { await api(`/api/admin/enrollments/${eid}`, { method: 'DELETE', body: { reason } }); toast('Đã hủy đăng ký'); openAdminStudent(Number(sid)); loadAdminStudents(); }); }
  else if (d.courtDel) { if (confirm('Xóa sân này? Chỉ xóa được sân chưa có lịch sử đặt.')) run(async () => { await api(`/api/admin/courts/${d.courtDel}`, { method: 'DELETE' }); toast('Đã xóa sân'); loadAdmin(); }); }
  else if (d.userLock) { const [uid, on] = d.userLock.split('|'); if (confirm(on === '1' ? 'Khóa tài khoản này? Người dùng sẽ bị đăng xuất và không đăng nhập được.' : 'Mở khóa tài khoản này?')) run(async () => { await api(`/api/admin/users/${uid}/lock`, { method: 'PUT', body: { locked: on === '1' } }); toast(on === '1' ? 'Đã khóa tài khoản' : 'Đã mở khóa'); loadAdmin(); }); }
  else if (d.teacherProfile) run(() => openTeacherProfile(Number(d.teacherProfile)));
  else if (d.docDel) { if (confirm('Xóa file minh chứng này?')) run(async () => { await api(`/api/teacher/documents/${d.docDel}`, { method: 'DELETE' }); toast('Đã xóa'); loadDocs(); }); }
  else if (d.docSet) { const [id, st] = d.docSet.split('|'); const note = st === 'rejected' ? prompt('Lý do (gửi cho giáo viên):', 'Ảnh mờ / không đọc được thông tin') : ''; if (note !== null) run(async () => { await api(`/api/admin/teacher-documents/${id}`, { method: 'PUT', body: { status: st, admin_note: note } }); toast(st === 'verified' ? 'Đã xác minh' : 'Đã từ chối'); loadAdminTeachers(); }); }
  else if (d.enrollCourse) requireLogin('Đăng nhập để đăng ký khóa học.', () => run(() => openEnroll('course', Number(d.enrollCourse))));
  else if (d.enrollSlot) requireLogin('Đăng nhập để đặt buổi học.', () => run(() => openEnroll('slot', Number(d.enrollSlot))));
  else if ('studentNew' in d) openStudentForm();
  else if (d.studentEdit) run(async () => openStudentForm((await api('/api/students')).find((s) => s.id === Number(d.studentEdit))));
  else if (d.studentDel) { if (confirm('Xóa hồ sơ học sinh này?')) run(async () => { await api(`/api/students/${d.studentDel}`, { method: 'DELETE' }); if (selectedStudent === Number(d.studentDel)) selectedStudent = null; toast('Đã xóa hồ sơ'); loadStudents(); }); }
  else if (d.studentRecord) run(() => loadRecord(Number(d.studentRecord)));
  else if (d.enrollPay) run(async () => goPay((await api(`/api/enrollments/${d.enrollPay}/pay`, { method: 'POST' })).pay_url));
  else if (d.enrollCancel) { if (confirm('Hủy đăng ký lớp này? Học phí đã đóng (nếu có) xử lý theo quy định của sân/giáo viên.')) run(async () => { await api(`/api/enrollments/${d.enrollCancel}`, { method: 'DELETE' }); toast('Đã hủy đăng ký'); loadStudents(); }); }
  else if (d.sessionOpen) run(() => openSession(Number(d.sessionOpen)));
  else if (d.attend) { t.closest('.attend-pick').querySelectorAll('.attend').forEach((b) => { b.classList.remove('on', 'present', 'absent', 'excused'); }); t.classList.add('on', d.attend); }
  else if (d.noteSend) sendNote(Number(d.noteSend), t);
  else if (t.id === 'btn-save-attendance') saveAttendance();
  else if ('cancelSession' in d) { const reason = prompt('Lý do hủy buổi học (gửi cho phụ huynh):', ''); if (reason !== null) run(async () => { await api(`/api/teach/sessions/${openSessionId}`, { method: 'DELETE', body: { reason } }); $('#dlg-session').close(); toast('Đã hủy buổi học và báo phụ huynh'); loadTeach(); }); }
  else if (d.courseCancel) { const reason = prompt('Hủy toàn bộ các buổi còn lại của khóa? Nhập lý do (gửi cho phụ huynh):', ''); if (reason !== null) run(async () => { const r = await api(`/api/teach/courses/${d.courseCancel}`, { method: 'DELETE', body: { reason } }); toast(`Đã hủy khóa học (${r.cancelled_sessions} buổi)`); loadTeach(); }); }
  else if (d.teacherSet) { const [uid, st] = d.teacherSet.split('|'); const note = st === 'approved' ? '' : prompt('Ghi chú cho giáo viên (tùy chọn):', ''); if (note !== null) run(async () => { await api(`/api/admin/teachers/${uid}`, { method: 'PUT', body: { status: st, admin_note: note } }); toast('Đã cập nhật'); loadAdminTeachers(); }); }
  else if (t.id === 'btn-course-check') run(async () => { const r = await api('/api/teach/courses/check', { method: 'POST', body: courseBody($('#form-course')) }); renderConflicts(r.dates, r.conflicts, true); });
  else if (t.id === 'btn-course-skip') submitCourse(true);
  else if (d.pay) run(async () => goPay((await api(`/api/bookings/${d.pay}/pay`, { method: 'POST' })).pay_url));
  else if (d.rate) openRate(Number(d.rate));
  else if (d.rateScore) submitRating(Number(d.rateMatch), Number(d.rateUser), Number(d.rateScore));
  else if (d.dayShift) shiftAdminDay(Number(d.dayShift));
  else if ('dayToday' in d) { $('#admin-date').value = today(); run(loadAdmin); }
  else if (d.testChannel) testNotify(d.testChannel, t.closest('.input-row').querySelector('input').value);
  else if (d.testRow) testNotify(d.testRow, t.closest('.input-row').querySelector('input').value);
  else if (d.saveNotifyCourt) saveNotifyCourt(d.saveNotifyCourt);
  else if (d.retryNotify) run(async () => { await api(`/api/admin/notify/${d.retryNotify}/retry`, { method: 'POST' }); toast('Đang gửi lại'); setTimeout(() => run(refreshNotify), 1500); });
  else if (d.useChat) { $('#form-notify').telegram_chat.value = d.useChat; navigator.clipboard?.writeText(d.useChat).catch(() => {}); toast(`Đã điền và sao chép chat ID ${d.useChat}`); }
  else if (t.id === 'btn-find-chats') findTelegramChats();
  else if (t.id === 'btn-regen-secret') { if (confirm('Tạo secret mới? Hệ thống bên sân phải cập nhật secret mới để xác thực.')) saveNotify(null, { regenerate_secret: true }); }
  else if (t.id === 'btn-copy-secret') navigator.clipboard?.writeText($('#webhook-secret').value).then(() => toast('Đã sao chép secret'), () => $('#webhook-secret').select());
  else if (t.id === 'btn-sheet-apply') applySheet();
  else if (t.id === 'btn-logout') run(async () => { await pushForgetDevice(); await api('/api/logout', { method: 'POST' }); state.user = null; renderShell(); });
  else if (t.id === 'book-cancel') $('#dlg-book').close();
  else if (t.id === 'auth-close') $('#dlg-auth').close();
});

$('#dlg-auth').addEventListener('close', () => { afterLogin = null; $('#auth-error').textContent = ''; });

$('#form-login').addEventListener('submit', (e) => { e.preventDefault(); authSubmit('/api/login', e.target); });
$('#form-register').addEventListener('submit', (e) => {
  e.preventDefault();
  if (!checkPhone(true)) return;
  if (!$('#reg-terms').checked) { $('#auth-error').textContent = 'Bạn cần đồng ý Điều khoản sử dụng và Chính sách bảo mật'; return; }
  if (bookingPolicy.require_phone_otp && !/^\d{6}$/.test(e.target.code.value.trim())) {
    $('#auth-error').textContent = 'Hãy bấm “Gửi mã xác thực” và nhập mã 6 số gửi tới số điện thoại';
    return;
  }
  const form = e.target;
  (bookingPolicy.require_phone_otp ? otpProof('register', form) : Promise.resolve({}))
    .then((proof) => authSubmit('/api/register', form, { accept_terms: true, ...proof }))
    .catch((err) => { $('#auth-error').textContent = err.message; });
});

function checkPhone(showError = false) {
  const input = $('#reg-phone');
  const hint = $('#reg-phone-hint');
  const value = input.value.trim();
  const ok = VNPhone.isValid(value);
  input.setCustomValidity(ok || !value ? '' : 'Số điện thoại không hợp lệ');
  input.classList.toggle('invalid', !ok && (showError || value.replace(/\D/g, '').length >= 10));
  input.classList.toggle('valid', ok);
  hint.textContent = ok ? `✓ ${VNPhone.format(value)}`
    : input.classList.contains('invalid') ? 'Số di động VN không hợp lệ (10 số, đầu 03, 05, 07, 08, 09)'
    : 'Số di động Việt Nam 10 số (có thể nhập +84)';
  hint.className = 'field-hint' + (ok ? ' ok' : input.classList.contains('invalid') ? ' bad' : '');
  if (!ok && showError) $('#auth-error').textContent = 'Vui lòng nhập số điện thoại di động Việt Nam hợp lệ';
  else if (ok) $('#auth-error').textContent = '';
  return ok;
}
$('#reg-phone').addEventListener('input', () => checkPhone());
$('#reg-phone').addEventListener('blur', () => $('#reg-phone').value.trim() && checkPhone(true));
$('#form-book').addEventListener('submit', submitBooking);
$('#book-open').addEventListener('change', (e) => ($('#book-match').disabled = !e.target.checked));
$('#book-type').addEventListener('change', updateSplit);
$('#book-date').addEventListener('change', (e) => pickDate(e.target.value));
$('#admin-date').addEventListener('change', () => run(loadAdmin));
['#f-type', '#f-level', '#f-available', '#f-area'].forEach((s) => $(s).addEventListener('change', () => run(loadMatches)));
$('#form-sheet').addEventListener('submit', previewSheet);
$('#form-notify').addEventListener('submit', saveNotify);
$('#area-filter').addEventListener('change', onCourtFilterChange);
$('#near-radius').addEventListener('change', onCourtFilterChange);
// a full Google Maps link already contains the pin position
$('#form-court-info').map_url.addEventListener('change', (e) => {
  const f = e.target.form;
  const u = e.target.value;
  const m = u.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/) || u.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/) || u.match(/[?&](?:q|query|ll|destination)=(-?\d+\.\d+)(?:,|%2C)\s*(-?\d+\.\d+)/i);
  if (m && !f.coords.value) { f.coords.value = `${Number(m[1])}, ${Number(m[2])}`; toast('Đã lấy tọa độ từ link bản đồ'); }
});
function fillHere() {
  if (!navigator.geolocation) return toast('Trình duyệt không hỗ trợ lấy vị trí', true);
  navigator.geolocation.getCurrentPosition(
    (p) => { $('#form-court-info').coords.value = `${p.coords.latitude.toFixed(6)}, ${p.coords.longitude.toFixed(6)}`; toast(`Đã lấy vị trí (sai số khoảng ${Math.round(p.coords.accuracy)} m)`); },
    () => toast('Không lấy được vị trí — hãy cho phép truy cập vị trí', true),
    { enableHighAccuracy: true, timeout: 10000 },
  );
}
$('#court-q').addEventListener('input', onCourtFilterChange);
$('#form-court-info').addEventListener('submit', (e) => {
  e.preventDefault();
  const f = e.target;
  const body = { description: f.description.value, address: f.address.value, map_url: f.map_url.value, district: f.district.value, city: f.city.value, coords: f.coords.value, amenities: [...f.querySelectorAll('[name=amenities]:checked')].map((x) => x.value) };
  run(async () => { await api(`/api/admin/courts/${editingCourt}/info`, { method: 'PUT', body }); toast('Đã lưu thông tin sân'); $('#dlg-court-admin').close(); loadAreas(); });
});
$('#court-photo-input').addEventListener('change', (e) => { if (e.target.files.length) run(() => uploadCourtPhotos(e.target.files).finally(() => (e.target.value = ''))); });
$('#teacher-q').addEventListener('input', renderAdminTeachers);
$('#teacher-status').addEventListener('change', renderAdminTeachers);
$('#student-q').addEventListener('input', renderAdminStudents);
$('#student-filter').addEventListener('change', renderAdminStudents);
$('#user-q').addEventListener('input', () => renderAdminUsers());
$('#user-role').addEventListener('change', () => renderAdminUsers());
$('#court-range').addEventListener('change', () => run(loadCourtStats));
function submitCourse(skip = false) {
  run(async () => {
    try {
      const r = await api('/api/teach/courses', { method: 'POST', body: { ...courseBody($('#form-course')), skip_conflicts: skip } });
      toast(`Đã mở khóa học với ${r.sessions} buổi — sân đã được giữ`);
      $('#form-course').reset();
      $('#course-check').innerHTML = '';
      loadTeach();
    } catch (err) {
      if (err.data?.conflicts) {
        const r = await api('/api/teach/courses/check', { method: 'POST', body: courseBody($('#form-course')) });
        renderConflicts(r.dates, r.conflicts, true);
        toast(err.message, true);
      } else throw err;
    }
  });
}
$('#form-course').addEventListener('submit', (e) => { e.preventDefault(); submitCourse(false); });
$('#form-slot').addEventListener('submit', (e) => {
  e.preventDefault();
  const fd = Object.fromEntries(new FormData(e.target));
  for (const k of ['court_id', 'start_hour', 'end_hour', 'capacity', 'fee']) fd[k] = Number(fd[k]);
  run(async () => { await api('/api/teach/slots', { method: 'POST', body: fd }); toast('Đã mở buổi học — sân đã được giữ'); e.target.title.value = ''; e.target.note.value = ''; loadTeach(); });
});
$('#form-doc').addEventListener('submit', (e) => { e.preventDefault(); uploadDoc(e.target); });
$('#form-doc').file.addEventListener('change', (e) => {
  const f = e.target.files[0];
  $('#doc-file-label').textContent = f ? `📎 ${f.name} · ${(f.size / 1024 / 1024).toFixed(1)}MB` : '📤 Chọn ảnh (JPG, PNG, WEBP) hoặc PDF · tối đa 5MB';
  if (f && !$('#form-doc').title.value) $('#form-doc').title.value = f.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').slice(0, 120);
});
document.addEventListener('change', (e) => {
  const cb = e.target.closest('[data-doc-public]');
  if (cb) run(async () => { await api(`/api/teacher/documents/${cb.dataset.docPublic}`, { method: 'PATCH', body: { is_public: cb.checked } }); toast(cb.checked ? 'Đã bật công khai' : 'Đã chuyển sang riêng tư'); });
});
$('#form-apply').addEventListener('submit', (e) => {
  e.preventDefault();
  run(async () => { await api('/api/teacher/apply', { method: 'POST', body: Object.fromEntries(new FormData(e.target)) }); state.user = (await api('/api/me')).user; toast('Đã gửi hồ sơ — vui lòng chờ duyệt'); loadTeach(); });
});
$('#form-teacher-profile').addEventListener('submit', (e) => {
  e.preventDefault();
  run(async () => { await api('/api/teacher/profile', { method: 'PUT', body: Object.fromEntries(new FormData(e.target)) }); document.activeElement?.blur(); toast('Đã lưu hồ sơ giáo viên'); });
});
$('#form-student').addEventListener('submit', (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  const id = f.id;
  delete f.id;
  $('#student-error').textContent = '';
  run(async () => {
    try {
      await api(id ? `/api/students/${id}` : '/api/students', { method: id ? 'PUT' : 'POST', body: f });
      $('#dlg-student').close();
      toast(id ? 'Đã lưu hồ sơ' : 'Đã thêm học sinh');
      if ($('#dlg-enroll').open && enrollTarget) openEnroll(enrollTarget.kind, enrollTarget.id);
      else if (learnTab === 'students') loadStudents();
    } catch (err) { $('#student-error').textContent = err.message; }
  });
});
$('#form-enroll').addEventListener('submit', (e) => {
  e.preventDefault();
  const studentId = Number($('#enroll-student').value);
  if (!studentId) { $('#enroll-error').textContent = 'Hãy thêm hồ sơ học sinh trước.'; return; }
  const body = { student_id: studentId, [enrollTarget.kind === 'course' ? 'course_id' : 'session_id']: enrollTarget.id, voucher_code: enrollVoucher() };
  const btn = $('#enroll-submit');
  if (btn.disabled) return;
  btn.disabled = true;
  run(async () => {
    try {
      const r = await api('/api/enrollments', { method: 'POST', body });
      $('#dlg-enroll').close();
      if (r.pay_url) return goPay(r.pay_url);
      toast('✅ Đăng ký thành công!');
      loadCatalog();
    } catch (err) { $('#enroll-error').textContent = err.message; }
  }).finally(() => { btn.disabled = false; });
});
document.addEventListener('click', (e) => {
  if (e.target.closest('[data-student-new-link]')) { e.preventDefault(); openStudentForm(); }
});
$('#form-payment').addEventListener('submit', (e) => {
  e.preventDefault();
  const f = e.target;
  const body = {
    enabled: f.enabled.checked, mode: f.mode.value, tmn_code: f.tmn_code.value, hash_secret: f.hash_secret.value,
    deposit_percent: Number(f.deposit_percent.value), hold_minutes: Number(f.hold_minutes.value), public_base_url: f.public_base_url.value,
  };
  run(async () => {
    await api('/api/admin/payment', { method: 'PUT', body });
    f.hash_secret.value = '';
    document.activeElement?.blur();
    renderPayment(await api('/api/admin/payment'));
    await loadPolicy();
    toast('Đã lưu cài đặt thanh toán');
  });
});
document.addEventListener('click', (e) => {
  const a = e.target.closest('[data-open-terms]');
  if (a) { e.preventDefault(); openTerms(a.dataset.openTerms); }
});
$('#form-policy').addEventListener('submit', (e) => {
  e.preventDefault();
  const body = Object.fromEntries([...new FormData(e.target)].filter(([k]) => k !== 'require_phone_otp').map(([k, v]) => [k, Number(v || 0)]));
  body.require_phone_otp = e.target.require_phone_otp.checked;
  run(async () => { bookingPolicy = await api('/api/admin/policy', { method: 'PUT', body }); fillPolicyForm(bookingPolicy); toast('Đã lưu quy định đặt sân'); });
});
$('#form-forgot').addEventListener('submit', (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  $('#auth-error').textContent = '';
  run(async () => {
    try {
      const { user } = await api('/api/password/reset', { method: 'POST', body: { ...f, ...(await otpProof('forgot', e.target)) } });
      const next = afterLogin;
      afterLogin = null;
      state.user = user;
      e.target.reset();
      $('#dlg-auth').close();
      renderShell();
      toast('Đã đặt lại mật khẩu và đăng nhập');
      if (next) next();
    } catch (err) {
      $('#auth-error').textContent = err.message;
    }
  });
});
$('#form-profile').addEventListener('submit', (e) => profileSubmit(e,
  (f) => api('/api/me', { method: 'PUT', body: f }),
  () => toast('Đã lưu thông tin')));
$('#form-phone').addEventListener('submit', (e) => profileSubmit(e,
  async (f) => api('/api/me/phone', { method: 'PUT', body: { ...f, ...(await otpProof('phone', $('#form-phone'))) } }),
  () => { toast('Đã đổi số điện thoại'); $('#dlg-profile').close(); }));
$('#form-password').addEventListener('submit', (e) => profileSubmit(e,
  (f) => {
    if (f.next !== f.confirm) throw new Error('Mật khẩu nhập lại không khớp');
    return api('/api/me/password', { method: 'PUT', body: { current: f.current, next: f.next } });
  },
  () => { toast('Đã đổi mật khẩu'); $('#dlg-profile').close(); }));
document.addEventListener('click', (e) => {
  // close the notification panel when clicking elsewhere
  if (!$('#notice-panel').hidden && !e.target.closest('#notice-panel, #btn-bell')) toggleNotices(false);
});
function fillPolicyForm(p) {
  const f = $('#form-policy');
  if (f.contains(document.activeElement)) return;
  f.cancel_hours.value = p.cancel_hours;
  f.max_active.value = p.max_active;
  f.max_hours.value = p.max_hours;
  f.max_days_ahead.value = p.max_days_ahead ?? 60;
  f.require_phone_otp.checked = p.require_phone_otp;
}
$('#sheet-url').addEventListener('input', () => {
  // editing the link invalidates the previous preview
  if ($('#sheet-url').value.trim() !== previewedUrl) $('#btn-sheet-apply').disabled = true;
});
$('#court-open').innerHTML = hourOptions(0, 23, 6);
$('#court-close').innerHTML = hourOptions(1, 24, 22);

$('#form-court').addEventListener('submit', (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  run(async () => {
    await api('/api/admin/courts', {
      method: 'POST',
      body: { name: f.name, price: Number(f.price), open_hour: Number(f.open_hour), close_hour: Number(f.close_hour) },
    });
    e.target.reset();
    $('#court-open').value = 6;
    $('#court-close').value = 22;
    toast('Đã thêm sân');
    loadAdmin();
  });
});

// ---------- init ----------
$('#year').textContent = new Date().getFullYear();
$('#book-date').value = $('#book-date').min = today();
$('#admin-date').value = today();
(async () => {
  try { state.user = (await api('/api/me')).user; } catch { /* offline */ }
  try { await loadPolicy(); } catch { /* keep defaults */ }
  try { await loadAreas(); } catch { /* filter stays empty */ }
  handlePaymentReturn();
  captureInvite();
  const deep = readDeepLink(); // growth.js: #court= / #match= / #course= / #view=
  renderShell();
  openDeepLink(deep);
  run(loadPolicy);
})();
