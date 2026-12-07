// Admin → 📈 Thống kê: visitors, booking funnel, traffic sources. Plain SVG/HTML, no chart library.
let statsDays = 30;
let statsData = null;
const SOURCE_NAME = { direct: 'Truy cập trực tiếp', facebook: 'Facebook', zalo: 'Zalo', google: 'Google', tiktok: 'TikTok', instagram: 'Instagram', youtube: 'YouTube', coccoc: 'Cốc Cốc', bing: 'Bing' };
const compact = (n) => (n >= 1e6 ? `${(n / 1e6).toLocaleString('vi-VN', { maximumFractionDigits: 1 })}Tr` : n >= 1e4 ? `${(n / 1e3).toLocaleString('vi-VN', { maximumFractionDigits: 1 })}N` : n.toLocaleString('vi-VN'));
const dm = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;

async function loadStats() {
  const box = $('#stats-body');
  box.classList.add('loading'); // keep the previous render while refetching
  try { statsData = await api(`/api/admin/analytics?days=${statsDays}`); } finally { box.classList.remove('loading'); }
  document.querySelectorAll('[data-stats-days]').forEach((b) => b.classList.toggle('active', Number(b.dataset.statsDays) === statsDays));
  renderStats();
}

function delta(cur, prev, unit = '') {
  if (!prev && !cur) return '';
  if (!prev) return '<small class="delta up">mới</small>';
  const d = unit === '%' ? Math.round((cur - prev) * 10) / 10 : Math.round(((cur - prev) / prev) * 100);
  const cls = d > 0 ? 'up' : d < 0 ? 'down' : 'flat';
  const sign = d > 0 ? '▲ +' : d < 0 ? '▼ ' : '';
  return `<small class="delta ${cls}">${sign}${d.toLocaleString('vi-VN')}${unit === '%' ? ' điểm' : '%'} <span>so với ${statsDays} ngày trước</span></small>`;
}

function renderStats() {
  const { totals: t, prev: p, daily, funnel, sources, devices, courts } = statsData;
  $('#stats-range').textContent = `${dm(statsData.from)} – ${dm(statsData.to)}`;
  const tile = (label, v, d) => `<div class="stat-tile"><small>${label}</small><strong>${v}</strong>${d}</div>`;
  const devTotal = devices.reduce((a, x) => a + x.visitors, 0);
  const mobile = devices.find((x) => x.device === 'mobile')?.visitors || 0;
  $('#stats-figures').innerHTML = `
    <div class="stat-hero"><small>Khách truy cập</small><strong>${compact(t.visitors)}</strong>${delta(t.visitors, p.visitors)}
      <span class="muted small">${devTotal ? `📱 ${Math.round((mobile / devTotal) * 100)}% dùng điện thoại` : ''}</span></div>
    <div class="stat-tiles">
      ${tile('Khách mới', compact(t.new_visitors), delta(t.new_visitors, p.new_visitors))}
      ${tile('Lượt xem trang', compact(t.pageviews), delta(t.pageviews, p.pageviews))}
      ${tile('Đăng ký tài khoản', compact(t.signups), delta(t.signups, p.signups))}
      ${tile('Lượt đặt sân', compact(t.bookings), delta(t.bookings, p.bookings))}
      ${tile('Tỷ lệ chuyển đổi', `${t.conversion.toLocaleString('vi-VN')}%`, delta(t.conversion, p.conversion, '%'))}
    </div>`;
  lineChart($('#stats-line'), daily.map((d) => ({ x: d.day, y: d.visitors })), { unit: 'khách' });
  $('#stats-daily-table').innerHTML = `<thead><tr><th>Ngày</th><th>Khách truy cập</th><th>Lượt đặt sân</th></tr></thead><tbody>${
    daily.slice().reverse().map((d) => `<tr><td>${dm(d.day)}</td><td>${d.visitors}</td><td>${d.bookings}</td></tr>`).join('')}</tbody>`;
  renderFunnel(funnel);
  const maxV = Math.max(1, ...sources.map((s) => s.visitors));
  $('#stats-sources').innerHTML = sources.length
    ? `<thead><tr><th>Nguồn</th><th>Khách</th><th>Đăng ký</th><th>Đặt sân</th></tr></thead><tbody>${sources.map((s) => `<tr>
        <td><b>${esc(SOURCE_NAME[s.source] || s.source)}</b>${s.campaign ? `<br><small class="muted">chiến dịch: ${esc(s.campaign)}</small>` : ''}</td>
        <td><span class="inline-bar"><i style="width:${(s.visitors / maxV) * 100}%"></i></span>${s.visitors}</td>
        <td>${s.signups}</td><td>${s.bookers}${s.visitors ? ` <small class="muted">(${Math.round((s.bookers / s.visitors) * 100)}%)</small>` : ''}</td></tr>`).join('')}</tbody>`
    : `<tbody><tr><td>${empty('Chưa có dữ liệu truy cập trong khoảng này.')}</td></tr></tbody>`;
  $('#stats-courts').innerHTML = courts.length
    ? `<thead><tr><th>Sân</th><th>Người xem / chọn</th><th>Lượt đặt</th></tr></thead><tbody>${courts.map((c) => `<tr><td>${esc(c.name)}</td><td>${c.viewers}</td><td>${c.bookings}</td></tr>`).join('')}</tbody>`
    : `<tbody><tr><td>${empty('Chưa có lượt xem sân.')}</td></tr></tbody>`;
}

// ---------- tooltip (one shared element; text via textContent) ----------
const tip = document.createElement('div');
tip.className = 'chart-tip';
tip.hidden = true;
document.body.append(tip);
function showTip(x, y, value, label) {
  tip.replaceChildren();
  const v = document.createElement('b'); v.textContent = value;
  const l = document.createElement('small'); l.textContent = label;
  tip.append(v, l);
  tip.hidden = false;
  const w = tip.offsetWidth;
  tip.style.left = `${Math.min(innerWidth - w - 8, Math.max(8, x - w / 2))}px`;
  tip.style.top = `${y - tip.offsetHeight - 12}px`;
}
const hideTip = () => (tip.hidden = true);

// ---------- single-series line chart with crosshair ----------
function niceMax(v) {
  if (v <= 4) return 4;
  const mag = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 2.5, 5, 10].map((m) => m * mag).find((m) => m >= v);
}

function lineChart(host, pts, { unit }) {
  const W = Math.max(280, host.clientWidth);
  const H = 220;
  const m = { l: 40, r: 44, t: 14, b: 28 };
  const max = niceMax(Math.max(...pts.map((p) => p.y), 0));
  const x = (i) => m.l + (pts.length < 2 ? 0 : (i / (pts.length - 1)) * (W - m.l - m.r));
  const y = (v) => m.t + (1 - v / max) * (H - m.t - m.b);
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(max * f));
  const line = pts.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.y).toFixed(1)}`).join('');
  const area = `${line}L${x(pts.length - 1).toFixed(1)},${y(0)}L${x(0).toFixed(1)},${y(0)}Z`;
  const xl = [...new Set([0, Math.floor((pts.length - 1) / 2), pts.length - 1])];
  const last = pts[pts.length - 1];
  host.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Khách truy cập theo ngày">
    ${ticks.map((v) => `<line class="grid" x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}"/><text class="tick" x="${m.l - 8}" y="${y(v) + 4}" text-anchor="end">${compact(v)}</text>`).join('')}
    ${xl.map((i) => `<text class="tick" x="${x(i)}" y="${H - 8}" text-anchor="${i === 0 ? 'start' : i === pts.length - 1 ? 'end' : 'middle'}">${dm(pts[i].x)}</text>`).join('')}
    <path class="area" d="${area}"/><path class="line" d="${line}"/>
    <circle class="dot" cx="${x(pts.length - 1)}" cy="${y(last.y)}" r="4"/>
    <text class="end-label" x="${x(pts.length - 1) + 8}" y="${y(last.y) + 4}">${compact(last.y)}</text>
    <line class="crosshair" y1="${m.t}" y2="${y(0)}" visibility="hidden"/>
    <circle class="dot hover" r="4" visibility="hidden"/>
    <rect class="hit" x="${m.l - 10}" y="0" width="${W - m.l - m.r + 20}" height="${H}" tabindex="0" aria-label="Di chuột hoặc dùng phím mũi tên để xem từng ngày"/>
  </svg>`;
  const svg = host.querySelector('svg');
  const hair = svg.querySelector('.crosshair');
  const hdot = svg.querySelector('.dot.hover');
  const hit = svg.querySelector('.hit');
  let idx = pts.length - 1;
  const focusAt = (i) => {
    idx = Math.max(0, Math.min(pts.length - 1, i));
    const px = x(idx);
    hair.setAttribute('x1', px); hair.setAttribute('x2', px); hair.setAttribute('visibility', 'visible');
    hdot.setAttribute('cx', px); hdot.setAttribute('cy', y(pts[idx].y)); hdot.setAttribute('visibility', 'visible');
    const r = svg.getBoundingClientRect();
    showTip(r.left + px, r.top + y(pts[idx].y), `${pts[idx].y.toLocaleString('vi-VN')} ${unit}`, fmtDate(pts[idx].x));
  };
  const clear = () => { hair.setAttribute('visibility', 'hidden'); hdot.setAttribute('visibility', 'hidden'); hideTip(); };
  hit.addEventListener('pointermove', (e) => {
    const r = svg.getBoundingClientRect();
    const rel = (e.clientX - r.left - m.l) / (W - m.l - m.r);
    focusAt(Math.round(rel * (pts.length - 1)));
  });
  hit.addEventListener('pointerleave', clear);
  hit.addEventListener('blur', clear);
  hit.addEventListener('focus', () => focusAt(idx));
  hit.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') { e.preventDefault(); focusAt(idx - 1); }
    if (e.key === 'ArrowRight') { e.preventDefault(); focusAt(idx + 1); }
  });
}

// ---------- funnel: horizontal bars, value at the tip ----------
function renderFunnel(steps) {
  const top = Math.max(1, steps[0].n);
  $('#stats-funnel').innerHTML = steps.map((s, i) => {
    const pct = Math.round((s.n / top) * 100);
    const fromPrev = i && steps[i - 1].n ? Math.round((s.n / steps[i - 1].n) * 100) : null;
    return `<div class="funnel-row" tabindex="0" data-tip-value="${s.n.toLocaleString('vi-VN')} khách" data-tip-label="${esc(s.step)}${fromPrev != null ? ` · ${fromPrev}% từ bước trước` : ''}">
      <span class="funnel-label">${esc(s.step)}</span>
      <span class="funnel-track"><i style="width:calc((100% - 6rem) * ${Math.max(pct, s.n ? 1 : 0) / 100})"></i><b>${compact(s.n)} <small>${pct}%</small></b></span>
    </div>`;
  }).join('');
}
document.addEventListener('pointermove', (e) => {
  const row = e.target.closest?.('.funnel-row');
  if (row) showTip(e.clientX, e.clientY - 4, row.dataset.tipValue, row.dataset.tipLabel);
  else if (!e.target.closest?.('#stats-line')) hideTip();
});
document.addEventListener('focusin', (e) => {
  const row = e.target.closest?.('.funnel-row');
  if (row) { const r = row.getBoundingClientRect(); showTip(r.left + r.width / 2, r.top, row.dataset.tipValue, row.dataset.tipLabel); }
});
document.addEventListener('focusout', (e) => { if (e.target.closest?.('.funnel-row')) hideTip(); });

document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-stats-days]');
  if (b) { statsDays = Number(b.dataset.statsDays); run(loadStats); }
});
let statsResize;
addEventListener('resize', () => {
  clearTimeout(statsResize);
  statsResize = setTimeout(() => { if (statsData && !$('#stats-line').closest('[hidden]')) lineChart($('#stats-line'), statsData.daily.map((d) => ({ x: d.day, y: d.visitors })), { unit: 'khách' }); }, 150);
});
