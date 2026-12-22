// Fixed-window rate limits, in memory (a restart resets them, which is fine at this scale).
export function rateLimiter() {
  const hits = new Map(); // key -> { n, reset }
  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.reset <= now) hits.delete(k);
  }, 10 * 60e3).unref();

  /** Counts one hit; returns false once `max` hits happened within `windowMs`. */
  return function allow(key, max, windowMs) {
    const now = Date.now();
    let h = hits.get(key);
    if (!h || h.reset <= now) hits.set(key, (h = { n: 0, reset: now + windowMs }));
    h.n++;
    return h.n <= max;
  };
}
