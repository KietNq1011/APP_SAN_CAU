// Small in-memory sliding-window limiter. Enough for a single server process;
// if the site ever runs on several processes/machines, move this to a shared store (e.g. Redis).
module.exports = function limiter({ windowMs, max }) {
  const hits = new Map(); // key → timestamps (ms) inside the window
  const live = (key) => {
    const now = Date.now();
    const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (list.length) hits.set(key, list); else hits.delete(key);
    return list;
  };
  setInterval(() => { for (const key of hits.keys()) live(key); }, windowMs).unref();
  return {
    blocked: (key) => live(key).length >= max,
    hit: (key) => { const list = live(key); list.push(Date.now()); hits.set(key, list); },
    reset: (key) => hits.delete(key),
    // minutes until the oldest hit leaves the window (for the error message)
    retryMinutes: (key) => { const list = live(key); return list.length ? Math.max(1, Math.ceil((windowMs - (Date.now() - list[0])) / 60000)) : 0; },
  };
};
