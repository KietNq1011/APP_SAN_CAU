#!/usr/bin/env node
// Fills Sân 1–4 with SAMPLE info (area, approximate coordinates, amenities, description)
// and ILLUSTRATIVE photos from scripts/demo-photos, through the admin API — the same
// validation as typing it in the admin page. Replace with real data later in Quản trị → Sân cầu.
//
// Usage:  node scripts/seed-demo-courts.js [baseUrl] [--force]
//   baseUrl  default http://localhost:3000 (server must be running)
//   --force  replace photos that a court already has
// Admin login: ADMIN_EMAIL / ADMIN_PASSWORD env vars (default admin@sancau.local / admin123)
const fs = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
const BASE = (args.find((a) => /^https?:\/\//.test(a)) || 'http://localhost:3000').replace(/\/+$/, '');
const FORCE = args.includes('--force');
const PHOTO_DIR = path.join(__dirname, 'demo-photos');
const NOTE = '⚠️ Thông tin mẫu để xem thử giao diện — hãy thay bằng thông tin thật trong Quản trị → Sân cầu.';

// Coordinates are rough district centres, only so "Gần tôi" and the map have something to show.
const COURTS = [
  {
    name: 'Sân 1', district: 'Quận 7', city: 'TP. Hồ Chí Minh', coords: '10.7340, 106.7218',
    address: 'Địa chỉ mẫu · Quận 7, TP. Hồ Chí Minh',
    amenities: ['parking', 'shower', 'locker', 'water', 'lighting', 'racket', 'shuttle', 'seating'],
    description: `Sân thảm xanh tiêu chuẩn, trần cao, đèn LED chống chói. Có khu ghế chờ và quầy cho thuê vợt ngay cạnh sân. ${NOTE}`,
  },
  {
    name: 'Sân 2', district: 'Quận 7', city: 'TP. Hồ Chí Minh', coords: '10.7295, 106.7045',
    address: 'Địa chỉ mẫu · Quận 7, TP. Hồ Chí Minh',
    amenities: ['parking', 'water', 'lighting', 'wifi', 'seating'],
    description: `Sân thảm xanh dương, thoáng mát, phù hợp đánh đơn và luyện tập buổi sáng. ${NOTE}`,
  },
  {
    name: 'Sân 3', district: 'Bình Thạnh', city: 'TP. Hồ Chí Minh', coords: '10.8106, 106.7091',
    address: 'Địa chỉ mẫu · Bình Thạnh, TP. Hồ Chí Minh',
    amenities: ['parking', 'shower', 'water', 'shuttle', 'canteen', 'wifi'],
    description: `Sân thảm cam, trần cao, có căn tin và quầy bán cầu. Thuận tiện cho nhóm đánh đôi buổi tối. ${NOTE}`,
  },
  {
    name: 'Sân 4 (VIP)', district: 'Thủ Đức', city: 'TP. Hồ Chí Minh', coords: '10.8494, 106.7537',
    address: 'Địa chỉ mẫu · Thủ Đức, TP. Hồ Chí Minh',
    amenities: ['parking', 'shower', 'locker', 'aircon', 'water', 'lighting', 'racket', 'shuttle', 'wifi', 'canteen', 'mat', 'seating'],
    description: `Sân VIP thảm thi đấu, có máy lạnh và phòng chờ riêng, phù hợp thi đấu giao hữu và tập luyện nâng cao. ${NOTE}`,
  },
];

let cookie = '';
async function call(method, url, body, headers = {}) {
  const res = await fetch(BASE + url, {
    method,
    headers: { cookie, ...(body && !Buffer.isBuffer(body) ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body == null ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body),
  });
  const sc = res.headers.get('set-cookie');
  if (sc) cookie = sc.split(';')[0];
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${url} → ${res.status} ${data.error || ''}`);
  return data;
}

(async () => {
  try {
    await call('POST', '/api/login', { email: process.env.ADMIN_EMAIL || 'admin@sancau.local', password: process.env.ADMIN_PASSWORD || 'admin123' });
  } catch (err) {
    console.error(`Không đăng nhập được admin tại ${BASE} — server có đang chạy không? (${err.message})`);
    process.exit(1);
  }
  const courts = await call('GET', '/api/admin/courts');
  for (const [i, demo] of COURTS.entries()) {
    const court = courts.find((c) => c.name === demo.name) || courts[i];
    if (!court) { console.log(`- bỏ qua "${demo.name}": không có sân tương ứng`); continue; }
    const { name, ...info } = demo;
    await call('PUT', `/api/admin/courts/${court.id}/info`, info);

    const current = await call('GET', `/api/courts/${court.id}`);
    if (current.photos.length && !FORCE) {
      console.log(`✓ ${court.name}: đã cập nhật thông tin (giữ ${current.photos.length} ảnh sẵn có — dùng --force để thay)`);
      continue;
    }
    for (const id of FORCE ? current.photos : []) await call('DELETE', `/api/admin/court-photos/${id}`);
    const files = fs.readdirSync(PHOTO_DIR).filter((f) => f.startsWith(`court${i + 1}-`)).sort();
    for (const f of files) {
      await call('POST', `/api/admin/courts/${court.id}/photos`, fs.readFileSync(path.join(PHOTO_DIR, f)), { 'Content-Type': 'image/jpeg' });
    }
    console.log(`✓ ${court.name}: đã cập nhật thông tin + ${files.length} ảnh minh họa`);
  }
  console.log('\nXong. Mở trang Đặt sân và bấm ℹ️ / 📍 trên từng thẻ sân để xem.');
})().catch((err) => { console.error('Lỗi:', err.message); process.exit(1); });
