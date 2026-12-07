// Shared helpers for user-uploaded files (teacher proof, court photos).
// Files are stored outside public/ with random names and served through the API.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.resolve(process.env.UPLOAD_ROOT || path.join(__dirname, 'uploads'));

// Trust the file's first bytes, never the name or the browser's Content-Type
function sniff(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', ext: 'png' };
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  if (buf.length > 5 && buf.toString('ascii', 0, 5) === '%PDF-') return { mime: 'application/pdf', ext: 'pdf' };
  return null;
}

function store(dir, buf, ext) {
  fs.mkdirSync(dir, { recursive: true });
  const filename = `${crypto.randomBytes(16).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(dir, filename), buf);
  return filename;
}

function remove(dir, filename) {
  fs.rm(path.join(dir, path.basename(filename)), { force: true }, () => {});
}

// Sends a stored file with headers that stop it from being treated as HTML/script
function send(res, dir, filename, mime, { cache = 'private, no-cache', downloadName } = {}) {
  const file = path.join(dir, path.basename(filename));
  if (!fs.existsSync(file)) return false;
  res.set({
    'Content-Type': mime,
    'Content-Disposition': `inline${downloadName ? `; filename="${downloadName}"` : ''}`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
    'Cache-Control': cache,
  });
  res.sendFile(file);
  return true;
}

module.exports = { ROOT, sniff, store, remove, send };
