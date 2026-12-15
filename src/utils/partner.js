// Partner apps (e.g. the FeetBit store) can send guests to /v/<venue>?back=<their URL>&from=<their name>: the guest
// page then shows a "← Back to <name>" link. Only origins listed in PARTNER_ORIGINS (comma-separated, exact match)
// are honoured, so the jukebox can never be used to bounce people to an arbitrary site.

function parseOrigins(raw) {
  return String(raw || '').split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean);
}

/** The back link to show, or null. `origins` = the allow-list. */
function partnerLink(back, from, origins) {
  let u;
  try { u = new URL(String(back || '')); } catch { return null; }
  const local = u.protocol === 'http:' && /^(localhost|127\.0\.0\.1)$/.test(u.hostname);
  if (u.protocol !== 'https:' && !local) return null;
  if (!origins.includes(u.origin)) return null;
  const label = String(from || '').replace(/[^\p{L}\p{N} &'.-]/gu, '').trim().slice(0, 24) || u.hostname;
  return { url: u.href, label };
}

module.exports = { parseOrigins, partnerLink };
