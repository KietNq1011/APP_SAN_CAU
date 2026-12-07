// Vietnamese mobile phone validation — shared by server (require) and browser (window.VNPhone).
(function (root) {
  // Mobile prefixes after the 2018 renumbering (10 digits, leading 0):
  // Viettel 032–039, 086, 096–098 · Vinaphone 081–085, 088, 091, 094 · Mobifone 070, 076–079, 089, 090, 093
  // Vietnamobile 052, 056, 058, 092 · Gmobile 059, 099 · Itel 087 · Reddi 055
  const MOBILE_RE = /^0(3[2-9]|5[25689]|7[06-9]|8[1-9]|9[0-9])\d{7}$/;

  // Strips spaces, dots, dashes, parentheses and converts +84 / 84 to leading 0.
  function normalize(input) {
    let s = String(input || '').replace(/[\s.\-()]/g, '');
    if (s.startsWith('+84')) s = '0' + s.slice(3);
    else if (/^84\d{9}$/.test(s)) s = '0' + s.slice(2);
    return s;
  }

  function isValid(input) {
    return MOBILE_RE.test(normalize(input));
  }

  // 0912345678 -> 0912 345 678
  function format(input) {
    const s = normalize(input);
    return MOBILE_RE.test(s) ? `${s.slice(0, 4)} ${s.slice(4, 7)} ${s.slice(7)}` : String(input || '');
  }

  const api = { normalize, isValid, format };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VNPhone = api;
})(typeof window !== 'undefined' ? window : globalThis);
