// Fills [data-brand="path"] elements from window.BRAND; missing values become "[… cần điền]" placeholders.
(function () {
  const B = window.BRAND || {};
  const get = (path) => path.split('.').reduce((o, k) => (o == null ? o : o[k]), B);
  document.querySelectorAll('[data-brand]').forEach((el) => {
    const v = get(el.dataset.brand);
    if (v) { el.textContent = v; el.classList.remove('ph'); }
    else { el.textContent = el.dataset.ph || '[cần điền]'; el.classList.add('ph'); }
  });
  document.querySelectorAll('[data-qr]').forEach((el) => {
    if (B.qr) { el.classList.remove('ph'); el.innerHTML = `<img src="${B.qr}" alt="QR">`; }
    else { el.classList.add('ph'); el.innerHTML = 'MÃ QR<br>đặt sân<br><small>[cần điền]</small>'; }
  });
  // hide lines whose optional value is missing (only where marked data-optional)
  document.querySelectorAll('[data-optional]').forEach((el) => { if (!get(el.dataset.optional)) el.remove(); });
})();
