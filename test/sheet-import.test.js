// Parsing the admin's Google Sheet (courts + price table) — pure functions, no server needed
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const S = require('../sheet-import');

describe('đọc từng ô', () => {
  test('parseCsv: dấu ngoặc kép, dấu phẩy và xuống dòng trong ô, CRLF, BOM', () => {
    assert.deepEqual(S.parseCsv('a,"b,c","d""e"\r\nf,"g\nh"'), [['a', 'b,c', 'd"e'], ['f', 'g\nh']]);
    assert.deepEqual(S.parseCsv('﻿a,b\n'), [['a', 'b']]);
    assert.deepEqual(S.parseCsv(''), []);
  });

  test('parseHour: nhận giờ chẵn, từ chối giờ lẻ phút và chữ', () => {
    for (const [v, h] of [['6', 6], ['06', 6], ['6h', 6], ['06:00', 6], ['17:00:00', 17], ['24', 24], [' 8 giờ ', 8]]) assert.equal(S.parseHour(v), h, v);
    for (const v of ['6:30', 'abc', '', null]) assert.ok(Number.isNaN(S.parseHour(v)), String(v));
  });

  test('parseMoney: các cách viết tiền thường gặp', () => {
    for (const v of ['80000', '80,000', '80.000', '80.000 đ', '80k', '80 K']) assert.equal(S.parseMoney(v), 80000, v);
    assert.equal(S.parseMoney('1,5k'), 1500);
    for (const v of ['', 'abc', null]) assert.ok(Number.isNaN(S.parseMoney(v)), String(v));
  });

  test('parseDays: T2-T6 / T7-CN / Mọi ngày, có dấu hay không', () => {
    assert.equal(S.parseDays('T2-T6'), 'weekday');
    assert.equal(S.parseDays('Ngày thường'), 'weekday');
    assert.equal(S.parseDays('T7 - CN'), 'weekend');
    assert.equal(S.parseDays('Cuối tuần'), 'weekend');
    assert.equal(S.parseDays('Mọi ngày'), 'all');
    assert.equal(S.parseDays('Thứ 2 - Chủ nhật'), 'all');
    assert.equal(S.parseDays('Thứ hai'), null);
  });

  test('parseActive: trống = có; Có/Không; giá trị lạ = không hiểu', () => {
    assert.equal(S.parseActive(''), true);
    assert.equal(S.parseActive('Có'), true);
    assert.equal(S.parseActive('x'), true);
    assert.equal(S.parseActive('Không'), false);
    assert.equal(S.parseActive('Ngừng hoạt động'), false);
    assert.equal(S.parseActive('có lẽ'), null);
  });

  test('sheetIdFromUrl / csvUrl', () => {
    assert.equal(S.sheetIdFromUrl('https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOp_-9/edit#gid=0'), '1AbCdEfGhIjKlMnOp_-9');
    assert.equal(S.sheetIdFromUrl('https://docs.google.com/spreadsheets/d/e/2PACX-1vQabc/pubhtml'), null);
    assert.equal(S.sheetIdFromUrl('https://example.com'), null);
    assert.equal(S.csvUrl('https://docs.google.com', 'ID', 'Bảng Giá'),
      `https://docs.google.com/spreadsheets/d/ID/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent('Bảng Giá')}`);
  });
});

describe('parseWorkbook', () => {
  const COURTS_HEAD = 'Tên sân,Mở cửa,Đóng cửa,Giá mặc định,Hoạt động';
  const PRICES_HEAD = 'Sân,Ngày,Từ giờ,Đến giờ,Giá';

  test('bảng hợp lệ → danh sách sân và bảng giá', () => {
    const r = S.parseWorkbook({
      courtsCsv: `${COURTS_HEAD}\nSân A,6,22,"80,000",Có\n,,,,\nSân B,06:00,23,100k,\n`,
      pricesCsv: `${PRICES_HEAD}\nSân A,T2-T6,17,22,120000\nsân a,T7-CN,6:00,22,"100.000"\n`,
    });
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.courts, [
      { name: 'Sân A', open: 6, close: 22, price: 80000, active: true },
      { name: 'Sân B', open: 6, close: 23, price: 100000, active: true },
    ]);
    assert.deepEqual(r.prices, [
      { row: 2, court: 'Sân A', days: 'weekday', start: 17, end: 22, price: 120000 },
      { row: 3, court: 'Sân A', days: 'weekend', start: 6, end: 22, price: 100000 },
    ]);
  });

  test('tên cột viết khác (không dấu, hoa thường) vẫn nhận', () => {
    const r = S.parseWorkbook({ courtsCsv: 'TEN SAN,mo cua,dong cua,gia\nA,6,22,1', pricesCsv: 'san,ngay,tu gio,den gio,gia\nA,moi ngay,6,7,2' });
    assert.deepEqual(r.errors, []);
    assert.equal(r.prices[0].days, 'all');
  });

  test('tab trống / thiếu cột', () => {
    const empty = S.parseWorkbook({ courtsCsv: '', pricesCsv: '' });
    assert.deepEqual(empty.errors.map((e) => e.message), ['Tab "San" đang trống', 'Tab "BangGia" đang trống']);
    const missing = S.parseWorkbook({ courtsCsv: 'Tên sân,Mở cửa\nA,6', pricesCsv: PRICES_HEAD });
    assert.deepEqual(missing.errors[0], { sheet: 'San', row: 1, message: 'Thiếu cột: Đóng cửa, Giá mặc định' });
  });

  test('báo lỗi từng dòng, kèm số dòng trong Sheet', () => {
    const r = S.parseWorkbook({
      courtsCsv: [COURTS_HEAD, 'A,8,6,80000', 'B,6,22,80000', 'b,6,22,1', 'C,6,22,80000,có lẽ', 'D,6,22,abc'].join('\n'),
      pricesCsv: [PRICES_HEAD, 'B,T2-T6,5,8,1', 'B,T2-T6,17,20,1', 'B,T2-T6,19,21,1', 'Z,T2-T6,6,7,1', 'B,Thứ hai,6,7,1', 'B,T7-CN,9,8,1'].join('\n'),
    });
    const got = r.errors.map((e) => `${e.sheet}:${e.row} ${e.message}`);
    const expect = [
      [/^San:2 Giờ mở\/đóng cửa không hợp lệ/],
      [/^San:4 Tên sân "b" bị trùng/],
      [/^San:5 Cột Hoạt động không hiểu được/],
      [/^San:6 Giá mặc định không hợp lệ: "abc"/],
      [/^BangGia:2 Khung 5h–8h nằm ngoài giờ mở cửa của B/],
      [/^BangGia:4 Trùng khung giờ với dòng 3/],
      [/^BangGia:5 Sân "Z" không có trong tab "San"/],
      [/^BangGia:6 Cột Ngày không hợp lệ/],
      [/^BangGia:7 Khung giờ không hợp lệ/],
    ];
    assert.equal(got.length, expect.length, got.join('\n'));
    expect.forEach(([re], i) => assert.match(got[i], re));
    assert.deepEqual(r.courts.map((c) => c.name), ['B']);
    assert.deepEqual(r.prices.map((p) => p.row), [3]);
  });
});
