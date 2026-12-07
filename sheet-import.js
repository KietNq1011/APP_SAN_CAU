// Parses the admin's Google Sheet (two tabs exported as CSV) into courts + price table.
//
// Tab "San":     Ten san | Mo cua | Dong cua | Gia mac dinh | Hoat dong
// Tab "BangGia": San | Ngay | Tu gio | Den gio | Gia
//
// Headers are matched loosely (case, accents and spaces are ignored).

const SHEET_COURTS = 'San';
const SHEET_PRICES = 'BangGia';

const DAY_LABELS = { all: 'Mọi ngày', weekday: 'T2–T6', weekend: 'T7–CN' };

const normalize = (s) =>
  String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'd')
    .toLowerCase().replace(/[^a-z0-9]/g, '');

const COURT_COLUMNS = {
  name: ['tensan', 'san', 'ten'],
  open: ['mocua', 'giomo', 'giomocua', 'mo'],
  close: ['dongcua', 'giodong', 'giodongcua', 'dong'],
  price: ['giamacdinh', 'giagoc', 'gia', 'giachung'],
  active: ['hoatdong', 'trangthai', 'active'],
};
const PRICE_COLUMNS = {
  court: ['san', 'tensan'],
  days: ['ngay', 'loaingay', 'apdung'],
  start: ['tugio', 'batdau', 'tu', 'giobatdau'],
  end: ['dengio', 'ketthuc', 'den', 'gioketthuc'],
  price: ['gia', 'giatien', 'giagio', 'dongia'],
};
const COLUMN_LABELS = {
  name: 'Tên sân', open: 'Mở cửa', close: 'Đóng cửa', price: 'Giá mặc định', active: 'Hoạt động',
  court: 'Sân', days: 'Ngày', start: 'Từ giờ', end: 'Đến giờ',
};
const REQUIRED_COURT = ['name', 'open', 'close', 'price'];
const REQUIRED_PRICE = ['court', 'days', 'start', 'end', 'price'];

const DAY_ALIASES = {
  all: ['all', 'moingay', 'tatca', 'hangngay', 't2cn', 'thu2chunhat', 'cangay'],
  weekday: ['weekday', 'ngaythuong', 't2t6', 'thu2thu6', 'thu2den6', 't2dent6'],
  weekend: ['weekend', 'cuoituan', 't7cn', 'thu7chunhat', 't7dencn', 'thu7cn'],
};

// RFC 4180 CSV parser (handles quotes, escaped quotes, CRLF, newlines inside quotes)
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const s = String(text).replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

// "6", "06", "6h", "06:00", "17:00:00", "24" -> integer hour; anything else -> NaN
function parseHour(v) {
  const m = String(v ?? '').trim().toLowerCase().match(/^(\d{1,2})\s*(?:h|g|giờ|gio)?\s*(?::\s*(\d{2})(?::\d{2})?)?$/);
  if (!m) return NaN;
  if (m[2] && m[2] !== '00') return NaN; // only whole hours are bookable
  return Number(m[1]);
}

// "80000", "80,000", "80.000", "80.000 đ", "80k" -> 80000
function parseMoney(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) return NaN;
  const k = s.match(/^(\d+(?:[.,]\d+)?)\s*k$/);
  if (k) return Math.round(Number(k[1].replace(',', '.')) * 1000);
  const digits = s.replace(/[^\d]/g, '');
  return digits ? Number(digits) : NaN;
}

function parseDays(v) {
  const key = normalize(v);
  return Object.keys(DAY_ALIASES).find((d) => DAY_ALIASES[d].includes(key)) || null;
}

function parseActive(v) {
  const key = normalize(v);
  if (!key) return true;
  if (['co', 'x', 'true', '1', 'yes', 'y', 'bat', 'mo', 'hoatdong'].includes(key)) return true;
  if (['khong', 'false', '0', 'no', 'n', 'tat', 'dong', 'ngung', 'ngunghoatdong'].includes(key)) return false;
  return null;
}

function mapHeader(headerRow, columns) {
  const keys = headerRow.map(normalize);
  const map = {};
  for (const [field, aliases] of Object.entries(columns)) {
    const idx = keys.findIndex((k) => aliases.includes(k));
    if (idx >= 0) map[field] = idx;
  }
  return map;
}

const isBlankRow = (row) => row.every((c) => !String(c).trim());

function readTable(csv, sheetName, columns, required, errors) {
  const rows = parseCsv(csv);
  const headerIdx = rows.findIndex((r) => !isBlankRow(r));
  if (headerIdx < 0) {
    errors.push({ sheet: sheetName, row: null, message: `Tab "${sheetName}" đang trống` });
    return [];
  }
  const map = mapHeader(rows[headerIdx], columns);
  const missing = required.filter((f) => map[f] == null);
  if (missing.length) {
    errors.push({ sheet: sheetName, row: headerIdx + 1, message: `Thiếu cột: ${missing.map((f) => COLUMN_LABELS[f]).join(', ')}` });
    return [];
  }
  return rows.slice(headerIdx + 1)
    .map((cells, i) => ({ cells, row: headerIdx + i + 2 }))
    .filter(({ cells }) => !isBlankRow(cells))
    .map(({ cells, row }) => {
      const get = (f) => (map[f] == null ? '' : String(cells[map[f]] ?? '').trim());
      return { row, get };
    });
}

// Returns { courts, prices, errors }. Nothing is applied when errors is non-empty.
function parseWorkbook({ courtsCsv, pricesCsv }) {
  const errors = [];
  const err = (sheet, row, message) => errors.push({ sheet, row, message });

  const courts = [];
  const byName = new Map();
  for (const { row, get } of readTable(courtsCsv, SHEET_COURTS, COURT_COLUMNS, REQUIRED_COURT, errors)) {
    const name = get('name');
    const open = parseHour(get('open'));
    const close = parseHour(get('close'));
    const priceRaw = get('price');
    const price = parseMoney(priceRaw);
    const active = parseActive(get('active'));
    if (!name) { err(SHEET_COURTS, row, 'Thiếu tên sân'); continue; }
    if (name.length > 50) { err(SHEET_COURTS, row, 'Tên sân quá dài (tối đa 50 ký tự)'); continue; }
    if (byName.has(name.toLowerCase())) { err(SHEET_COURTS, row, `Tên sân "${name}" bị trùng`); continue; }
    if (!Number.isInteger(open) || !Number.isInteger(close) || open < 0 || close > 24 || open >= close) {
      err(SHEET_COURTS, row, `Giờ mở/đóng cửa không hợp lệ ("${get('open')}" – "${get('close')}"), cần dạng 6 hoặc 06:00, mở < đóng, tối đa 24`);
      continue;
    }
    if (!Number.isInteger(price) || price < 0) { err(SHEET_COURTS, row, priceRaw ? `Giá mặc định không hợp lệ: "${priceRaw}"` : 'Thiếu giá mặc định'); continue; }
    if (active == null) { err(SHEET_COURTS, row, `Cột Hoạt động không hiểu được: "${get('active')}" (dùng Có / Không)`); continue; }
    const court = { name, open, close, price, active };
    courts.push(court);
    byName.set(name.toLowerCase(), court);
  }
  if (!courts.length && !errors.length) err(SHEET_COURTS, null, 'Chưa có sân nào');

  const prices = [];
  for (const { row, get } of readTable(pricesCsv, SHEET_PRICES, PRICE_COLUMNS, REQUIRED_PRICE, errors)) {
    const courtName = get('court');
    const court = byName.get(courtName.toLowerCase());
    const days = parseDays(get('days'));
    const start = parseHour(get('start'));
    const end = parseHour(get('end'));
    const price = parseMoney(get('price'));
    if (!court) { err(SHEET_PRICES, row, `Sân "${courtName}" không có trong tab "${SHEET_COURTS}"`); continue; }
    if (!days) { err(SHEET_PRICES, row, `Cột Ngày không hợp lệ: "${get('days')}" (dùng T2-T6, T7-CN hoặc Mọi ngày)`); continue; }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start >= end) {
      err(SHEET_PRICES, row, `Khung giờ không hợp lệ ("${get('start')}" – "${get('end')}")`);
      continue;
    }
    if (start < court.open || end > court.close) {
      err(SHEET_PRICES, row, `Khung ${start}h–${end}h nằm ngoài giờ mở cửa của ${court.name} (${court.open}h–${court.close}h)`);
      continue;
    }
    if (!Number.isInteger(price) || price < 0) { err(SHEET_PRICES, row, `Giá không hợp lệ: "${get('price')}"`); continue; }
    const clash = prices.find((p) => p.court === court.name && p.days === days && p.start < end && start < p.end);
    if (clash) {
      err(SHEET_PRICES, row, `Trùng khung giờ với dòng ${clash.row} (${court.name}, ${DAY_LABELS[days]}, ${clash.start}h–${clash.end}h)`);
      continue;
    }
    prices.push({ row, court: court.name, days, start, end, price });
  }

  return { courts, prices, errors };
}

// Accepts any Google Sheets URL containing /spreadsheets/d/<id>
function sheetIdFromUrl(url) {
  const m = String(url || '').match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]{10,})/);
  return m && m[1] !== 'e' ? m[1] : null;
}

const csvUrl = (origin, id, sheetName) =>
  `${origin}/spreadsheets/d/${id}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(sheetName)}`;

module.exports = {
  SHEET_COURTS, SHEET_PRICES, DAY_LABELS,
  parseCsv, parseHour, parseMoney, parseDays, parseActive, parseWorkbook, sheetIdFromUrl, csvUrl,
};
