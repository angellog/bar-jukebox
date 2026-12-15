require('dotenv').config();
const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const { v4: uuidv4 } = require('uuid');
const WebSocket = require('ws');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');
const { version: APP_VERSION } = require('../package.json');

const QueuePlayDB = require('./database');
const SpotifyService = require('./spotify');
const { PlaybackEngine, GENRES, VENUE_PRESETS, defaultGenres } = require('./engine');
const billing = require('./billing');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const PORT = process.env.PORT || 3000;
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;
const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL) {
  console.error('[FATAL] DATABASE_URL environment variable is required');
  process.exit(1);
}

const db = new QueuePlayDB(DATABASE_URL);
const spotify = new SpotifyService(
  process.env.SPOTIFY_CLIENT_ID,
  process.env.SPOTIFY_CLIENT_SECRET,
  `${BASE_URL}/auth/spotify/callback`
);

const STATE_SECRET = process.env.SESSION_SECRET || process.env.SUPER_ADMIN_KEY || process.env.SALT || 'queueplay-state';

// Legacy hashes were unsalted-per-user SHA-256; new ones are scrypt ("scrypt$salt$hash").
function legacyHash(password) {
  return crypto.createHash('sha256').update(password + (process.env.SALT || 'queueplay-salt')).digest('hex');
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored) return false;
  if (stored.startsWith('scrypt$')) {
    const [, salt, hash] = stored.split('$');
    const candidate = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(hash, 'hex');
    return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
  }
  const candidate = Buffer.from(legacyHash(password));
  const expected = Buffer.from(stored);
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

// Signed OAuth state so a Spotify account can only be bound to the venue that started the flow.
function signState(venueId) {
  const ts = Date.now().toString(36);
  const sig = crypto.createHmac('sha256', STATE_SECRET).update(`${venueId}.${ts}`).digest('hex').slice(0, 32);
  return `${venueId}.${ts}.${sig}`;
}

function verifyState(state) {
  const parts = (state || '').split('.');
  if (parts.length !== 3) return null;
  const [venueId, ts, sig] = parts;
  const expected = crypto.createHmac('sha256', STATE_SECRET).update(`${venueId}.${ts}`).digest('hex').slice(0, 32);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  if (Date.now() - parseInt(ts, 36) > 15 * 60 * 1000) return null;
  return venueId;
}

app.set('trust proxy', 1);
app.use(cors({ origin: false }));
app.use(express.json());
app.use(cookieParser());
app.use('/assets', express.static(path.join(__dirname, '..', 'public', 'assets')));

// Railway's edge sets X-Real-IP to the visitor's address; req.ip there is a proxy hop
// that changes between requests. Only trust the header when running on Railway.
const BEHIND_RAILWAY = !!process.env.RAILWAY_ENVIRONMENT;
function clientIp(req) {
  const real = BEHIND_RAILWAY && req.headers['x-real-ip'];
  return (typeof real === 'string' && real.trim()) || req.ip || req.socket?.remoteAddress || '0.0.0.0';
}

function guestIdentity(req, res, next) {
  let guestId = req.cookies.qp_guest;
  if (!guestId) {
    guestId = uuidv4();
    res.cookie('qp_guest', guestId, { maxAge: 365 * 24 * 60 * 60 * 1000, httpOnly: true, sameSite: 'lax' });
  }
  req.guestId = guestId;
  req.guestIp = clientIp(req);
  next();
}

app.use(guestIdentity);

async function resolveVenue(req, res, next) {
  try {
    const slug = req.params.venueSlug;
    if (!slug) return res.status(400).json({ error: 'Venue slug required' });

    const venue = await db.getVenueBySlug(slug);
    if (!venue) return res.status(404).json({ error: 'Venue not found' });

    req.venue = venue;
    next();
  } catch (error) {
    console.error('[Resolve Venue Error]', error.message);
    res.status(500).json({ error: 'Internal server error' });
  }
}

// Admin sessions: signed, httpOnly cookie per venue ("qp_admin_<slug>"), valid 30 days.
// The x-admin-key header still works for scripted/API access.
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function sessionCookieName(slug) {
  return `qp_admin_${slug}`;
}

// Sessions are bound to the current password: changing or resetting it signs out every device.
function passwordFingerprint(venue) {
  return crypto.createHash('sha256').update(String(venue.admin_password_hash || '')).digest('hex').slice(0, 16);
}

function signSession(venue) {
  const exp = (Date.now() + SESSION_TTL_MS).toString(36);
  const sig = crypto.createHmac('sha256', STATE_SECRET)
    .update(`session.${venue.id}.${exp}.${passwordFingerprint(venue)}`).digest('hex');
  return `${exp}.${sig}`;
}

function verifySession(token, venue) {
  const [exp, sig] = (token || '').split('.');
  if (!exp || !sig) return false;
  const expected = crypto.createHmac('sha256', STATE_SECRET)
    .update(`session.${venue.id}.${exp}.${passwordFingerprint(venue)}`).digest('hex');
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return false;
  return Date.now() < parseInt(exp, 36);
}

function setAdminSession(res, venue) {
  res.cookie(sessionCookieName(venue.slug), signSession(venue), {
    maxAge: SESSION_TTL_MS,
    httpOnly: true,
    sameSite: 'lax',
    secure: BASE_URL.startsWith('https://'),
    path: '/'
  });
}

// ---- Brute-force protection: count failed logins per IP (+ venue) in a sliding window ----
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const loginFailures = new Map(); // key -> { count, first }

function loginBlocked(key, limit) {
  const entry = loginFailures.get(key);
  if (!entry) return 0;
  if (Date.now() - entry.first > LOGIN_WINDOW_MS) { loginFailures.delete(key); return 0; }
  return entry.count >= limit ? Math.ceil((entry.first + LOGIN_WINDOW_MS - Date.now()) / 60000) : 0;
}

function recordLoginFailure(key) {
  const entry = loginFailures.get(key);
  if (!entry || Date.now() - entry.first > LOGIN_WINDOW_MS) loginFailures.set(key, { count: 1, first: Date.now() });
  else entry.count++;
}

setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of loginFailures) if (now - entry.first > LOGIN_WINDOW_MS) loginFailures.delete(key);
}, 5 * 60 * 1000).unref();

function isVenueAdmin(req) {
  if (!req.venue) return false;
  const headerKey = req.headers['x-admin-key'];
  if (headerKey && headerKey === req.venue.admin_key) return true;
  return verifySession(req.cookies[sessionCookieName(req.venue.slug)], req.venue);
}

function venueAdminAuth(req, res, next) {
  if (!req.venue) return res.status(400).json({ error: 'Venue not resolved' });
  if (!isVenueAdmin(req)) return res.status(401).json({ error: 'Please log in again' });
  next();
}

function superAdminAuth(req, res, next) {
  const limitKey = `super|${clientIp(req)}`;
  const wait = loginBlocked(limitKey, 20);
  if (wait) return res.status(429).json({ error: `Too many attempts. Try again in ${wait} minute(s).` });
  const key = String(req.headers['x-super-key'] || '');
  const expected = String(process.env.SUPER_ADMIN_KEY || '');
  const ok = expected && key.length === expected.length && crypto.timingSafeEqual(Buffer.from(key), Buffer.from(expected));
  if (!ok) {
    recordLoginFailure(limitKey);
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

// Returns a valid OAuth access token for the venue's connected Spotify account, refreshing if needed.
async function getVenueSpotifyToken(venue, { force = false } = {}) {
  if (!venue.spotify_connected || !venue.spotify_refresh_token) return null;
  const expiresAt = new Date(venue.spotify_token_expires_at).getTime();
  if (!force && venue.spotify_access_token && Date.now() < expiresAt - 60 * 1000) {
    return venue.spotify_access_token;
  }
  const tokens = await spotify.refreshToken(venue.spotify_refresh_token);
  await db.updateVenueSpotifyTokens(venue.id, tokens);
  venue.spotify_access_token = tokens.access_token;
  venue.spotify_refresh_token = tokens.refresh_token;
  venue.spotify_token_expires_at = tokens.expires_at;
  return tokens.access_token;
}

const NOT_REGISTERED_MSG = "Spotify blocked this venue's Spotify account: it isn't on QueuePlay's allowed users list. Ask QueuePlay support to add it, or reconnect Spotify with an account that's already allowed.";

const NOT_CONNECTED_MSG = "This venue hasn't connected Spotify yet. Ask the staff to connect it in the admin dashboard.";

// Venue setting wins (0 = no cooldown); fall back to the plan default when unset.
function cooldownMinutes(venue, plan) {
  return venue.rate_limit_minutes ?? plan.rate_limit_minutes;
}

function clampInt(value, min, max) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return undefined;
  return Math.min(Math.max(n, min), max);
}

const venueClients = new Map();
const venuePlayers = new Map();

const engine = new PlaybackEngine({
  db,
  spotify,
  getToken: async (venue, opts) => {
    const token = await getVenueSpotifyToken(venue, opts);
    if (!token) throw Object.assign(new Error('Spotify not connected'), { status: 400 });
    return token;
  },
  broadcast: (venueId, type, data) => broadcastToVenue(venueId, type, data)
});

function parseCookies(header) {
  const out = {};
  (header || '').split(';').forEach(part => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}

function nowPlayingKey(np) {
  if (!np) return '';
  const started = np.started_at instanceof Date ? np.started_at.toISOString() : String(np.started_at);
  return `${np.song_id}|${started}`;
}

// Serialize advances per venue so concurrent "next" requests can't skip several songs.
const advanceLocks = new Map();
function withVenueLock(venueId, fn) {
  const prev = advanceLocks.get(venueId) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  advanceLocks.set(venueId, run);
  run.finally(() => { if (advanceLocks.get(venueId) === run) advanceLocks.delete(venueId); });
  return run;
}

// Moves to the next queued song and broadcasts the now_playing row (with started_at).
async function advanceVenue(venueId) {
  const next = await db.playNext(venueId);
  if (!next) await db.clearNowPlaying(venueId);
  const nowPlaying = next ? await db.getNowPlaying(venueId) : null;
  broadcastToVenue(venueId, 'now_playing', nowPlaying);
  broadcastToVenue(venueId, 'queue_updated', { queue: await db.getQueue(venueId) });
  return nowPlaying;
}

wss.on('connection', async (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const venueParam = url.searchParams.get('venue');
  if (!venueParam) { ws.close(); return; }

  let venueId;
  let venue;
  try {
    venue = (await db.getVenueById(venueParam)) || (await db.getVenueBySlug(venueParam));
    if (!venue) { ws.close(); return; }
    venueId = venue.id;
  } catch (error) {
    console.error('[WS Resolve Error]', error.message);
    ws.close();
    return;
  }

  // Only one player tab per venue: each player is a separate Spotify device on the same
  // account, and two of them fight over playback (music stops and starts).
  if (url.searchParams.get('role') === 'player') {
    const cookies = parseCookies(req.headers.cookie);
    if (!verifySession(cookies[sessionCookieName(venue.slug)], venue)) {
      ws.close(4001, 'Unauthorized');
      return;
    }
    const previous = venuePlayers.get(venueId);
    if (previous && previous !== ws && previous.readyState === WebSocket.OPEN) {
      previous.send(JSON.stringify({ type: 'player_replaced' }));
      previous.close(4000, 'Replaced by another player');
    }
    venuePlayers.set(venueId, ws);
    ws.on('close', () => {
      if (venuePlayers.get(venueId) === ws) venuePlayers.delete(venueId);
    });
  }

  if (!venueClients.has(venueId)) venueClients.set(venueId, new Set());
  venueClients.get(venueId).add(ws);

  try {
    const [queue, nowPlaying] = await Promise.all([
      db.getQueue(venueId),
      db.getNowPlaying(venueId)
    ]);

    ws.send(JSON.stringify({ type: 'init', queue, nowPlaying }));
  } catch (error) {
    console.error('[WS Init Error]', error.message);
  }

  ws.on('close', () => {
    const clients = venueClients.get(venueId);
    if (clients) {
      clients.delete(ws);
      if (clients.size === 0) venueClients.delete(venueId);
    }
  });
});

function broadcastToVenue(venueId, type, data) {
  const clients = venueClients.get(venueId);
  if (!clients) return;
  const message = JSON.stringify({ type, data });
  clients.forEach(client => {
    if (client.readyState === WebSocket.OPEN) client.send(message);
  });
}

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'landing.html'));
});

app.get('/pricing', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'pricing.html'));
});

app.get('/guide', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'guide.html'));
});

app.get('/hotels', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'hotels.html'));
});

app.get('/privacy', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'privacy.html'));
});

app.get('/terms', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'terms.html'));
});

app.get('/changelog', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'changelog.html'));
});

app.get('/login', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'login.html'));
});

// Public, non-secret settings the static pages need.
app.get('/api/public-config', (req, res) => {
  res.json({ supportEmail: process.env.SUPPORT_EMAIL || null });
});

app.get('/register', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'register.html'));
});

app.get('/v/:venueSlug', resolveVenue, (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'guest', 'index.html'));
});

app.get('/admin/:venueSlug', resolveVenue, (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'admin', 'index.html'));
});

app.get('/player/:venueSlug', resolveVenue, (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'player', 'index.html'));
});

app.get('/superadmin', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'superadmin', 'index.html'));
});

app.get('/api/venue/:venueSlug', resolveVenue, (req, res) => {
  const v = req.venue;
  res.json({
    id: v.id,
    slug: v.slug,
    name: v.name,
    type: v.type,
    logo_url: v.logo_url,
    brand_primary: v.brand_primary,
    brand_secondary: v.brand_secondary,
    brand_accent: v.brand_accent,
    brand_bg_dark: v.brand_bg_dark,
    brand_bg_card: v.brand_bg_card,
    brand_text: v.brand_text,
    brand_text_secondary: v.brand_text_secondary,
    brand_radius: v.brand_radius,
    brand_font: v.brand_font,
    welcome_message: v.welcome_message,
    page_title: v.page_title,
    custom_css: v.custom_css,
    rate_limit_minutes: v.rate_limit_minutes,
    songs_per_guest: v.songs_per_guest,
    show_queue_position: v.show_queue_position,
    show_album_art: v.show_album_art,
    spotify_connected: v.spotify_connected,
    plan_id: v.plan_id
  });
});

app.get('/api/venue/:venueSlug/search', resolveVenue, async (req, res) => {
  try {
    const { q } = req.query;
    if (!q || q.trim().length === 0) return res.status(400).json({ error: 'Search query required' });

    if (!process.env.SPOTIFY_CLIENT_ID || !process.env.SPOTIFY_CLIENT_SECRET) {
      return res.status(503).json({ error: 'Spotify API not configured' });
    }

    const userToken = await getVenueSpotifyToken(req.venue).catch(e => {
      console.error('[Spotify Refresh Error]', e.message);
      return null;
    });
    let results;
    try {
      results = await spotify.search(q, 10, userToken);
    } catch (error) {
      if (error.status === 403 && !userToken) return res.status(503).json({ error: NOT_CONNECTED_MSG });
      throw error;
    }

    if (!req.venue.allow_explicit) {
      results = results.filter(r => !r.explicit);
    }

    res.json({ results });
  } catch (error) {
    console.error('[Search Error]', error.message);
    res.status(502).json({ error: error.notRegistered
      ? "This venue's music isn't set up right now. Please let the staff know."
      : 'Search is unavailable right now. Please try again.' });
  }
});

app.get('/api/venue/:venueSlug/queue', resolveVenue, async (req, res) => {
  try {
    const queue = await db.getQueue(req.venue.id);
    res.json({ queue });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch queue' });
  }
});

app.post('/api/venue/:venueSlug/queue', resolveVenue, async (req, res) => {
  try {
    const { songId, guestName } = req.body;
    if (!songId) return res.status(400).json({ error: 'Song ID required' });

    const venue = req.venue;
    const plan = await db.getPlan(venue.plan_id);

    await db.createOrUpdateGuestSession(venue.id, req.guestId, req.guestIp);

    const rateCheck = await db.canGuestRequest(venue.id, req.guestId, cooldownMinutes(venue, plan));
    if (!rateCheck.allowed) {
      return res.status(429).json({
        error: 'Rate limit exceeded',
        timeRemaining: rateCheck.timeRemaining,
        message: `Please wait ${Math.ceil(rateCheck.timeRemaining / 60)} minute(s) before adding another song`
      });
    }

    const songsToday = await db.getGuestSongsToday(venue.id, req.guestId);
    const maxPerDay = Math.min(venue.songs_per_guest || plan.max_songs_per_day, plan.max_songs_per_day);
    if (songsToday >= maxPerDay) {
      return res.status(429).json({
        error: 'Daily limit reached',
        message: `You have reached your daily song limit`
      });
    }

    const userToken = await getVenueSpotifyToken(venue).catch(() => null);
    let song;
    try {
      song = await spotify.getTrack(songId, userToken);
    } catch (error) {
      if (error.status === 403 && !userToken) return res.status(503).json({ error: NOT_CONNECTED_MSG });
      throw error;
    }
    song.addedBy = req.guestId;
    song.guestName = guestName || '';

    const result = await db.addToQueue(venue.id, song);

    await db.updateGuestLastRequest(venue.id, req.guestId);

    const queue = await db.getQueue(venue.id);
    broadcastToVenue(venue.id, 'queue_updated', { queue });

    engine.nudge(venue.id);

    res.json({
      success: true,
      position: result.position,
      nextRequestIn: (cooldownMinutes(venue, plan)) * 60
    });
  } catch (error) {
    console.error('[Queue Add Error]', error.message);
    const code = error.message.includes('already in the queue') || error.message.includes('full') ? 409 : 500;
    res.status(code).json({ error: code === 409 ? error.message : 'Could not add that song. Please try again.' });
  }
});

app.delete('/api/venue/:venueSlug/queue/:id', resolveVenue, venueAdminAuth, async (req, res) => {
  try {
    const success = await db.removeFromQueue(req.venue.id, parseInt(req.params.id));
    if (success) {
      const queue = await db.getQueue(req.venue.id);
      broadcastToVenue(req.venue.id, 'queue_updated', { queue });
      res.json({ success: true });
    } else {
      res.status(404).json({ error: 'Queue item not found' });
    }
  } catch (error) {
    res.status(500).json({ error: 'Failed to remove from queue' });
  }
});

app.get('/api/venue/:venueSlug/now-playing', resolveVenue, async (req, res) => {
  const nowPlaying = await db.getNowPlaying(req.venue.id);
  res.json({ nowPlaying });
});

// Body { current } (optional): the now-playing key the caller believes is current.
// If it no longer matches, someone else already advanced, so we don't skip again.
app.post('/api/venue/:venueSlug/play-next', resolveVenue, venueAdminAuth, async (req, res) => {
  const venueId = req.venue.id;
  const expected = req.body && typeof req.body.current === 'string' ? req.body.current : null;
  if (engine.status(venueId).running) {
    try {
      await engine.skip(venueId);
      return res.json({ success: true, advanced: true, nowPlaying: await db.getNowPlaying(venueId) });
    } catch (error) {
      console.error('[Skip Error]', error.message);
      return res.status(502).json({ error: 'Spotify could not skip right now' });
    }
  }
  try {
    const result = await withVenueLock(venueId, async () => {
      if (expected !== null) {
        const current = await db.getNowPlaying(venueId);
        if (nowPlayingKey(current) !== expected) return { advanced: false, nowPlaying: current };
      }
      return { advanced: true, nowPlaying: await advanceVenue(venueId) };
    });
    res.json({
      success: true,
      advanced: result.advanced,
      nowPlaying: result.nowPlaying,
      ...(result.nowPlaying ? {} : { message: 'Queue is empty' })
    });
  } catch (error) {
    console.error('[Play Next Error]', error.message);
    res.status(500).json({ error: 'Failed to play next' });
  }
});

app.get('/api/venue/:venueSlug/rate-limit', resolveVenue, async (req, res) => {
  try {
    const plan = await db.getPlan(req.venue.plan_id);
    const rateCheck = await db.canGuestRequest(req.venue.id, req.guestId, cooldownMinutes(req.venue, plan));
    res.json({ ...rateCheck, rateLimitMinutes: cooldownMinutes(req.venue, plan) });
  } catch (error) {
    res.status(500).json({ error: 'Failed to check rate limit' });
  }
});

app.post('/api/venue/:venueSlug/admin/login', resolveVenue, async (req, res) => {
  const { password } = req.body;
  if (!password) return res.status(400).json({ error: 'Password required' });
  const limitKey = `venue|${clientIp(req)}|${req.venue.id}`;
  const wait = loginBlocked(limitKey, 10);
  if (wait) return res.status(429).json({ error: `Too many wrong passwords. Try again in ${wait} minute(s).` });
  if (!verifyPassword(password, req.venue.admin_password_hash)) {
    recordLoginFailure(limitKey);
    return res.status(401).json({ error: 'Invalid password' });
  }
  loginFailures.delete(limitKey);
  if (!req.venue.admin_password_hash.startsWith('scrypt$')) {
    // Upgrade first so the session is bound to the new hash.
    const upgraded = hashPassword(password);
    try {
      await db.updateVenuePasswordHash(req.venue.id, upgraded);
      req.venue.admin_password_hash = upgraded;
    } catch (e) {
      console.error('[Rehash Error]', e.message);
    }
  }
  setAdminSession(res, req.venue);
  res.json({ success: true, venue: { id: req.venue.id, slug: req.venue.slug, name: req.venue.name } });
});

app.post('/api/venue/:venueSlug/admin/logout', resolveVenue, (req, res) => {
  res.clearCookie(sessionCookieName(req.venue.slug), { path: '/' });
  res.json({ success: true });
});

app.post('/api/venue/:venueSlug/admin/password', resolveVenue, venueAdminAuth, async (req, res) => {
  const { current, next } = req.body || {};
  if (!current || !next) return res.status(400).json({ error: 'Enter your current and new password' });
  if (String(next).length < 6) return res.status(400).json({ error: 'New password must be at least 6 characters' });
  if (!verifyPassword(String(current), req.venue.admin_password_hash)) {
    return res.status(401).json({ error: 'Current password is wrong' });
  }
  const hash = hashPassword(String(next));
  await db.updateVenuePasswordHash(req.venue.id, hash);
  req.venue.admin_password_hash = hash;
  setAdminSession(res, req.venue); // keep this device signed in; all others are signed out
  res.json({ success: true });
});

app.get('/api/venue/:venueSlug/admin/session', resolveVenue, (req, res) => {
  res.json({ authenticated: isVenueAdmin(req) });
});

app.get('/api/venue/:venueSlug/admin/stats', resolveVenue, venueAdminAuth, async (req, res) => {
  const stats = await db.getVenueStats(req.venue.id);
  res.json(stats);
});

app.get('/api/venue/:venueSlug/admin/history', resolveVenue, venueAdminAuth, async (req, res) => {
  const history = await db.getHistory(req.venue.id, parseInt(req.query.limit) || 50);
  res.json({ history });
});

app.put('/api/venue/:venueSlug/admin/branding', resolveVenue, venueAdminAuth, async (req, res) => {
  const plan = await db.getPlan(req.venue.plan_id);
  if (!plan.custom_branding && req.venue.plan_id !== 'free') {
    return res.status(403).json({ error: 'Custom branding requires Starter plan or above' });
  }
  await db.updateVenueBranding(req.venue.id, req.body);
  res.json({ success: true });
});

app.put('/api/venue/:venueSlug/admin/config', resolveVenue, venueAdminAuth, async (req, res) => {
  try {
    const plan = await db.getPlan(req.venue.plan_id);
    const b = req.body || {};
    const config = {
      rate_limit_minutes: clampInt(b.rate_limit_minutes, 0, 120),
      songs_per_guest: clampInt(b.songs_per_guest, 1, plan.max_songs_per_day),
      max_queue_size: clampInt(b.max_queue_size, 1, plan.max_queue_size),
      allow_explicit: b.allow_explicit === undefined ? undefined : (Number(b.allow_explicit) ? 1 : 0),
      auto_play: b.auto_play === undefined ? undefined : (Number(b.auto_play) ? 1 : 0)
    };
    await db.updateVenueConfig(req.venue.id, config);
    res.json({ success: true, config });
  } catch (error) {
    console.error('[Config Error]', error.message);
    res.status(500).json({ error: 'Failed to save settings' });
  }
});

app.post('/api/venue/:venueSlug/admin/clear-queue', resolveVenue, venueAdminAuth, async (req, res) => {
  await db.clearQueue(req.venue.id);
  await db.clearNowPlaying(req.venue.id);
  broadcastToVenue(req.venue.id, 'queue_updated', { queue: [] });
  broadcastToVenue(req.venue.id, 'now_playing', null);
  res.json({ success: true });
});

app.post('/api/venue/:venueSlug/admin/reset-limits', resolveVenue, venueAdminAuth, async (req, res) => {
  await db.resetGuestLimits(req.venue.id);
  res.json({ success: true });
});

app.get('/api/venue/:venueSlug/qr', resolveVenue, async (req, res) => {
  try {
    const url = `${BASE_URL}/v/${req.venue.slug}`;
    const qr = await QRCode.toDataURL(url, {
      width: parseInt(req.query.size) || 400,
      margin: 2,
      color: { dark: req.venue.brand_primary || '#8b5cf6', light: '#ffffff' }
    });
    res.json({ qr, url });
  } catch (error) {
    res.status(500).json({ error: 'Failed to generate QR code' });
  }
});

// Print-quality QR (SVG). Brand colours too light to scan reliably fall back to near-black.
function scannableColor(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
  if (!m) return '#111111';
  const n = parseInt(m[1], 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance > 0.25 ? '#111111' : `#${m[1]}`;
}

app.get('/api/venue/:venueSlug/qr.svg', resolveVenue, async (req, res) => {
  try {
    const svg = await QRCode.toString(`${BASE_URL}/v/${req.venue.slug}`, {
      type: 'svg', margin: 1, errorCorrectionLevel: 'M',
      color: { dark: scannableColor(req.venue.brand_primary), light: '#ffffff' }
    });
    res.type('image/svg+xml').set('Cache-Control', 'public, max-age=300').send(svg);
  } catch (error) {
    res.status(500).send('QR failed');
  }
});

// Printable table cards / poster for a venue (public: it only shows the public guest link).
app.get('/v/:venueSlug/print', resolveVenue, (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'print.html'));
});

app.get('/api/venue/:venueSlug/admin/full', resolveVenue, venueAdminAuth, async (req, res) => {
  const v = req.venue;
  const { spotify_access_token, spotify_refresh_token, admin_password_hash, ...safe } = v;
  const plan = await db.getPlan(v.plan_id);
  res.json({ venue: safe, plan });
});

app.get('/auth/spotify/connect/:venueSlug', resolveVenue, (req, res) => {
  if (!isVenueAdmin(req)) return res.redirect(`/admin/${req.venue.slug}`);
  if (!process.env.SPOTIFY_CLIENT_ID || !process.env.SPOTIFY_CLIENT_SECRET) {
    return res.send(`
      <div style="font-family: sans-serif; max-width: 500px; margin: 5rem auto; padding: 2rem; border: 1px solid #ddd; border-radius: 8px; box-shadow: 0 4px 12px rgba(0,0,0,0.1); background-color: #121212; color: #fff;">
        <h2 style="color: #f43f5e; margin-bottom: 1rem;">QueuePlay Spotify Credentials Not Configured</h2>
        <p style="color: #bfbfbf; line-height: 1.5;">The QueuePlay platform owner has not configured Spotify credentials yet.</p>
        <p style="color: #bfbfbf; line-height: 1.5;">These are QueuePlay's own Developer App credentials — venues just click "Connect" using their personal Spotify account.</p>
        <p style="color: #bfbfbf;"><strong>To fix this (platform owner):</strong></p>
        <ol style="color: #bfbfbf; padding-left: 1.25rem; line-height: 1.8;">
          <li>Go to <a href="https://developer.spotify.com/dashboard" target="_blank" style="color: #a78bfa; text-decoration: underline;">Spotify Developer Dashboard</a></li>
          <li>Create an app (or use an existing one) named "QueuePlay"</li>
          <li>Add this Redirect URI: <br><code style="background: rgba(255,255,255,0.08); padding: 2px 6px; border-radius: 4px; font-family: monospace; display: inline-block; margin: 4px 0;">${BASE_URL}/auth/spotify/callback</code></li>
          <li>Set <code>SPOTIFY_CLIENT_ID</code> and <code>SPOTIFY_CLIENT_SECRET</code> in Railway environment variables</li>
        </ol>
        <a href="/admin/${req.venue.slug}" style="display: inline-block; margin-top: 1.5rem; padding: 0.6rem 1.25rem; background: #8b5cf6; color: white; text-decoration: none; border-radius: 6px; font-weight: 600;">Back to Dashboard</a>
      </div>
    `);
  }
  if (req.query.return === 'player') {
    res.cookie('qp_oauth_return', 'player', { maxAge: 15 * 60 * 1000, httpOnly: true, sameSite: 'lax' });
  } else {
    res.clearCookie('qp_oauth_return');
  }
  const authUrl = spotify.getAuthUrl(signState(req.venue.id));
  res.redirect(authUrl);
});

app.get('/auth/spotify/callback', async (req, res) => {
  try {
    const { code, state, error: authError } = req.query;
    if (authError) return res.redirect('/?spotify=denied');
    const venueId = verifyState(state);
    if (!code || !venueId) return res.status(400).send('Invalid or expired Spotify authorization. Please try connecting again from your dashboard.');

    const tokens = await spotify.exchangeCode(code);

    // Check Spotify will actually serve this account before calling it connected.
    try {
      const me = await spotify.getMe(tokens.access_token);
      tokens.email = me.email;
      console.log(`[Spotify Connect] venue ${venueId} -> ${me.email || 'unknown email'} (${me.product || 'unknown plan'})`);
    } catch (e) {
      if (e.notRegistered) {
        console.error(`[Spotify Connect] venue ${venueId}: account not on the allowed users list`);
        const back = await db.getVenueById(venueId);
        return res.status(403).send(`<!DOCTYPE html><meta name="viewport" content="width=device-width,initial-scale=1">
<body style="font-family:system-ui;max-width:560px;margin:48px auto;padding:0 20px;line-height:1.5">
<h2>Spotify refused this account</h2>
<p>The Spotify account you just signed in with is <b>not on QueuePlay's allowed users list</b>, so Spotify blocks it. Nothing was changed.</p>
<ol>
<li>Go to <a href="https://www.spotify.com/account/overview/" target="_blank" rel="noopener">spotify.com/account</a> and check which email you're signed in with.</li>
<li>That exact email must be listed in the Spotify Developer Dashboard → QueuePlay app → User Management.</li>
<li>If it's the wrong account, log out at spotify.com, log in with the venue's account, then connect again.</li>
</ol>
<p><a href="/admin/${back ? back.slug : ''}">← Back to the dashboard</a></p></body>`);
      }
      console.error('[Spotify Connect] profile check failed:', e.message);
    }

    await db.updateVenueSpotifyTokens(venueId, tokens);

    const venue = await db.getVenueById(venueId);


    const slug = venue ? venue.slug : '';
    const backToPlayer = req.cookies.qp_oauth_return === 'player';
    res.clearCookie('qp_oauth_return');
    res.redirect(backToPlayer ? `/player/${slug}` : `/admin/${slug}?spotify=connected`);
  } catch (error) {
    console.error('[Spotify OAuth Error]', error.message);
    res.status(500).send(`Spotify connection failed: ${error.message.replace(/[<>&]/g, '')}. Please try again from your dashboard.`);
  }
});

app.get('/api/venue/:venueSlug/spotify-token', resolveVenue, venueAdminAuth, async (req, res) => {
  try {
    const venue = req.venue;
    if (!venue.spotify_connected) {
      return res.status(400).json({ error: 'Spotify not connected' });
    }

    res.json({ token: await getVenueSpotifyToken(venue) });
  } catch (error) {
    console.error('[Spotify Token Error]', error.message);
    res.status(500).json({ error: 'Failed to get Spotify token. Try reconnecting Spotify in the admin dashboard.' });
  }
});

// ============================================
// MUSIC: speaker (device) selection, background music, transport controls
// ============================================

async function venueToken(req, res) {
  try {
    const token = await getVenueSpotifyToken(req.venue);
    if (!token) res.status(400).json({ error: 'Connect Spotify first' });
    return token;
  } catch (error) {
    res.status(502).json({ error: 'Could not reach Spotify. Try reconnecting Spotify.' });
    return null;
  }
}

app.get('/api/venue/:venueSlug/admin/music', resolveVenue, venueAdminAuth, (req, res) => {
  const v = req.venue;
  res.json({
    status: engine.status(v.id),
    playback: { mode: v.playback_mode, deviceId: v.playback_device_id, deviceName: v.playback_device_name },
    autofill: {
      enabled: !!v.autofill_enabled,
      source: v.autofill_source,
      genres: (v.autofill_genres || '').split(',').map(g => g.trim()).filter(Boolean),
      defaultGenres: defaultGenres(v.type),
      playlistUri: v.autofill_playlist_uri,
      playlistName: v.autofill_playlist_name
    },
    genreOptions: GENRES,
    venueType: v.type
  });
});

app.get('/api/venue/:venueSlug/admin/devices', resolveVenue, venueAdminAuth, async (req, res) => {
  const token = await venueToken(req, res);
  if (!token) return;
  try {
    const devices = await spotify.getDevices(token);
    res.json({ devices: devices.map(d => ({ id: d.id, name: d.name, type: d.type, active: d.is_active, restricted: d.is_restricted, volume: d.volume_percent })) });
  } catch (error) {
    console.error('[Devices Error]', error.message);
    res.status(502).json({ error: error.notRegistered ? NOT_REGISTERED_MSG : 'Could not load Spotify devices' });
  }
});

app.put('/api/venue/:venueSlug/admin/playback', resolveVenue, venueAdminAuth, async (req, res) => {
  const { mode, deviceId, deviceName } = req.body || {};
  if (!['browser', 'device'].includes(mode)) return res.status(400).json({ error: 'mode must be browser or device' });
  if (mode === 'device' && !deviceId) return res.status(400).json({ error: 'Choose a device' });
  await db.updateVenuePlayback(req.venue.id, {
    playback_mode: mode,
    playback_device_id: mode === 'device' ? String(deviceId) : null,
    playback_device_name: mode === 'device' ? String(deviceName || 'Spotify device').slice(0, 100) : null
  });
  res.json({ success: true });
});

app.put('/api/venue/:venueSlug/admin/autofill', resolveVenue, venueAdminAuth, async (req, res) => {
  const b = req.body || {};
  const fields = {};
  if (b.enabled !== undefined) fields.autofill_enabled = b.enabled ? 1 : 0;
  if (b.source !== undefined) {
    if (!['genre', 'playlist'].includes(b.source)) return res.status(400).json({ error: 'source must be genre or playlist' });
    fields.autofill_source = b.source;
  }
  if (Array.isArray(b.genres)) {
    fields.autofill_genres = b.genres.map(g => String(g).trim().toLowerCase()).filter(Boolean).slice(0, 8).join(',');
  }
  if (b.playlist !== undefined) {
    const raw = String(b.playlist || '').trim();
    if (!raw) {
      fields.autofill_playlist_uri = null;
      fields.autofill_playlist_name = null;
    } else {
      const m = raw.match(/playlist[/:]([A-Za-z0-9]{10,})/);
      if (!m) return res.status(400).json({ error: 'Paste a Spotify playlist link (open.spotify.com/playlist/...)' });
      const uri = `spotify:playlist:${m[1]}`;
      let name = b.playlistName || null;
      const token = await getVenueSpotifyToken(req.venue).catch(() => null);
      if (token && !name) {
        name = await spotify.getPlaylist(token, m[1]).then(p => p.name).catch(() => null);
      }
      fields.autofill_playlist_uri = uri;
      fields.autofill_playlist_name = name || 'Spotify playlist';
    }
  }
  await db.updateVenuePlayback(req.venue.id, fields);
  engine.nudge(req.venue.id);
  res.json({ success: true });
});

app.get('/api/venue/:venueSlug/admin/playlists', resolveVenue, venueAdminAuth, async (req, res) => {
  const token = await venueToken(req, res);
  if (!token) return;
  try {
    res.json({ playlists: await spotify.getMyPlaylists(token) });
  } catch (error) {
    const reconnect = error.status === 401 || error.status === 403;
    res.status(reconnect ? 403 : 502).json({
      error: reconnect ? 'Reconnect Spotify to let QueuePlay read your playlists' : 'Could not load playlists'
    });
  }
});

app.post('/api/venue/:venueSlug/admin/music/:action', resolveVenue, venueAdminAuth, async (req, res) => {
  const id = req.venue.id;
  try {
    switch (req.params.action) {
      case 'start': await engine.start(id); break;
      case 'stop': await engine.stop(id); break;
      case 'pause': await engine.pause(id); break;
      case 'resume': await engine.resume(id); break;
      case 'skip': await engine.skip(id); break;
      default: return res.status(404).json({ error: 'Unknown action' });
    }
    res.json({ success: true, status: engine.status(id) });
  } catch (error) {
    console.error(`[Music ${req.params.action} Error]`, error.message);
    const msg = error.status === 404
      ? 'Speaker not found. Open Spotify on that device (or the Player page) and try again.'
      : error.notRegistered ? NOT_REGISTERED_MSG
      : error.status === 400 ? error.message : 'Spotify could not do that right now.';
    res.status(error.status === 400 ? 400 : 502).json({ error: msg, status: engine.status(id) });
  }
});

// The browser Player page reports its Web Playback SDK device id.
app.post('/api/venue/:venueSlug/player/device', resolveVenue, venueAdminAuth, async (req, res) => {
  const deviceId = req.body && req.body.deviceId;
  if (!deviceId) return res.status(400).json({ error: 'deviceId required' });
  try {
    const attached = await engine.attachBrowserDevice(req.venue.id, String(deviceId));
    res.json({ success: true, attached, status: engine.status(req.venue.id) });
  } catch (error) {
    console.error('[Player Device Error]', error.message);
    res.status(502).json({ error: 'Could not start playback on this browser' });
  }
});

app.post('/api/register', async (req, res) => {
  try {
    const { name, type, email, password, slug, spotifyEmail } = req.body;
    if (!name || !password) return res.status(400).json({ error: 'Name and password required' });
    if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });

    const desiredSlug = slug || name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    if (!desiredSlug) return res.status(400).json({ error: 'Please choose a venue name with letters or numbers' });
    const existing = await db.slugExists(desiredSlug);
    if (existing) return res.status(409).json({ error: 'This URL is already taken. Try a different name or custom URL.' });

    const passwordHash = hashPassword(password);
    const result = await db.createVenue({
      name,
      type: type || 'cafe',
      email,
      spotify_email: typeof spotifyEmail === 'string' && /^\S+@\S+\.\S+$/.test(spotifyEmail.trim()) ? spotifyEmail.trim().slice(0, 200) : null,
      slug: desiredSlug,
      password_hash: passwordHash
    });

    setAdminSession(res, { id: result.id, slug: result.slug, admin_password_hash: passwordHash });
    res.json({
      success: true,
      venue: {
        id: result.id,
        slug: result.slug,
        guestUrl: `${BASE_URL}/v/${result.slug}`,
        adminUrl: `${BASE_URL}/admin/${result.slug}`,
        playerUrl: `${BASE_URL}/player/${result.slug}`
      }
    });
  } catch (error) {
    console.error('[Register Error]', error.message);
    res.status(500).json({ error: 'Registration failed' });
  }
});

app.get('/api/plans', async (req, res) => {
  const plans = await db.getAllPlans();
  res.json({ plans, currency: billing.CURRENCY, periods: Object.keys(billing.PERIODS).map(Number) });
});

// ============================================
// BILLING (Flutterwave, prepaid)
// ============================================

// Verifies a transaction with Flutterwave and, if everything matches our
// pending payment, activates the plan. Safe to call more than once.
async function settlePayment(txRef, transactionId) {
  const payment = await db.getPaymentByTxRef(txRef);
  if (!payment) return { ok: false, reason: 'unknown_payment' };
  if (payment.status === 'successful') return { ok: true, payment, already: true };
  if (!transactionId) return { ok: false, reason: 'missing_transaction', payment };

  const tx = await billing.verifyTransaction(transactionId);
  const matches = tx && tx.status === 'successful' && tx.tx_ref === payment.tx_ref &&
    tx.currency === payment.currency && Number(tx.amount) >= Number(payment.amount);
  if (!matches) {
    if (tx && ['failed', 'cancelled'].includes(tx.status)) await db.markPaymentFailed(txRef, transactionId);
    console.warn('[Billing] Verification mismatch', { txRef, status: tx && tx.status, amount: tx && tx.amount, currency: tx && tx.currency });
    return { ok: false, reason: 'not_verified', payment };
  }
  const venue = await db.applySuccessfulPayment(txRef, tx.id, tx.payment_type);
  if (venue) console.log(`[Billing] ${venue.slug}: ${payment.plan_id} +${payment.months} month(s) via ${tx.payment_type}`);
  return { ok: true, payment, venue };
}

app.get('/api/venue/:venueSlug/admin/billing', resolveVenue, venueAdminAuth, async (req, res) => {
  const v = req.venue;
  const [plans, payments] = await Promise.all([db.getAllPlans(), db.getPayments(v.id)]);
  res.json({
    enabled: billing.billingEnabled(),
    currency: billing.CURRENCY,
    periods: Object.entries(billing.PERIODS).map(([months, charged]) => ({ months: Number(months), charged })),
    current: { planId: v.plan_id, status: v.subscription_status, expiresAt: v.subscription_expires_at },
    plans: plans.map(p => ({ id: p.id, name: p.name, monthly: p.price_ugx_monthly, features: p.features })),
    payments: payments.map(p => ({
      txRef: p.tx_ref, planId: p.plan_id, months: p.months, amount: p.amount, currency: p.currency,
      status: p.status, method: p.payment_type, createdAt: p.created_at, paidAt: p.paid_at
    })),
    contactEmail: process.env.SUPPORT_EMAIL || null
  });
});

app.post('/api/venue/:venueSlug/admin/billing/checkout', resolveVenue, venueAdminAuth, async (req, res) => {
  if (!billing.billingEnabled()) return res.status(503).json({ error: 'Online payments are not switched on yet. Please contact us to upgrade.' });
  const planId = String(req.body.planId || '');
  const months = parseInt(req.body.months, 10);
  const amount = billing.priceFor(planId, months);
  if (!amount) return res.status(400).json({ error: 'Choose a plan and period' });
  const email = String(req.body.email || req.venue.email || '').trim();
  if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Enter an email for the receipt' });

  const plan = await db.getPlan(planId);
  const txRef = billing.newTxRef(req.venue.id);
  await db.createPayment({ venueId: req.venue.id, txRef, planId, months, amount, currency: billing.CURRENCY });
  try {
    const link = await billing.createCheckout({
      txRef, amount, venue: req.venue, planName: plan.name, months, customerEmail: email,
      redirectUrl: `${BASE_URL}/billing/return`
    });
    if (!link) throw new Error('No checkout link returned');
    res.json({ link });
  } catch (error) {
    console.error('[Billing Checkout Error]', error.message);
    await db.markPaymentFailed(txRef);
    res.status(502).json({ error: 'Could not start the payment. Please try again.' });
  }
});

// Flutterwave sends the customer back here: ?status=...&tx_ref=...&transaction_id=...
app.get('/billing/return', async (req, res) => {
  const { tx_ref: txRef, transaction_id: transactionId, status } = req.query;
  const payment = txRef ? await db.getPaymentByTxRef(String(txRef)) : null;
  const venue = payment ? await db.getVenueById(payment.venue_id) : null;
  if (!payment || !venue) return res.redirect('/login');
  let outcome = 'failed';
  try {
    if (status === 'cancelled') {
      await db.markPaymentFailed(payment.tx_ref, transactionId);
      outcome = 'cancelled';
    } else {
      const result = await settlePayment(payment.tx_ref, transactionId);
      outcome = result.ok ? 'success' : (result.reason === 'not_verified' ? 'pending' : 'failed');
    }
  } catch (error) {
    console.error('[Billing Return Error]', error.message);
    outcome = 'pending';
  }
  res.redirect(`/admin/${venue.slug}?billing=${outcome}`);
});

// Flutterwave webhook. Configure the URL and a secret hash in the Flutterwave dashboard.
app.post('/api/webhooks/flutterwave', async (req, res) => {
  if (!billing.webhookAuthentic(req.headers['verif-hash'])) return res.status(401).end();
  const event = req.body || {};
  const data = event.data || {};
  res.status(200).json({ received: true }); // acknowledge quickly; verification happens below
  if ((event.event === 'charge.completed' || event['event.type']) && data.tx_ref && data.id) {
    settlePayment(String(data.tx_ref), data.id).catch(e => console.error('[Billing Webhook Error]', e.message));
  }
});

app.get('/api/superadmin/stats', superAdminAuth, async (req, res) => {
  const stats = await db.getPlatformStats();
  res.json(stats);
});

app.get('/api/superadmin/export', superAdminAuth, async (req, res) => {
  try {
    const data = await db.exportAll();
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    res.setHeader('Content-Disposition', `attachment; filename="queueplay-backup-${stamp}.json"`);
    res.setHeader('Cache-Control', 'no-store');
    res.json(data);
  } catch (error) {
    console.error('[Export Error]', error.message);
    res.status(500).json({ error: 'Backup failed' });
  }
});

app.get('/api/superadmin/venues', superAdminAuth, async (req, res) => {
  const venues = await db.getAllVenues();
  res.json({ venues });
});

app.put('/api/superadmin/venues/:id/plan', superAdminAuth, async (req, res) => {
  const { planId } = req.body;
  await db.updateVenuePlan(req.params.id, planId);
  res.json({ success: true });
});

// Generates a temporary password, shown once to the platform owner to pass on to the venue.
app.post('/api/superadmin/venues/:id/reset-password', superAdminAuth, async (req, res) => {
  const venue = await db.getVenueById(req.params.id);
  if (!venue) return res.status(404).json({ error: 'Venue not found' });
  const alphabet = 'abcdefghjkmnpqrstuvwxyzACDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(12);
  const temp = Array.from(bytes, b => alphabet[b % alphabet.length]).join('');
  await db.updateVenuePasswordHash(venue.id, hashPassword(temp));
  res.json({ success: true, temporaryPassword: temp, adminUrl: `${BASE_URL}/admin/${venue.slug}` });
});

app.delete('/api/superadmin/venues/:id', superAdminAuth, async (req, res) => {
  await db.deleteVenue(req.params.id);
  res.json({ success: true });
});

app.get('/api/health', async (req, res) => {
  let database = 'ok';
  try {
    await db.pool.query('SELECT 1');
  } catch (error) {
    database = 'error';
  }
  res.status(database === 'ok' ? 200 : 503).json({
    status: database === 'ok' ? 'ok' : 'degraded',
    version: APP_VERSION,
    database,
    spotify: !!(process.env.SPOTIFY_CLIENT_ID && process.env.SPOTIFY_CLIENT_SECRET)
  });
});

async function start() {
  try {
    await db.initializeSchema();
    engine.resumeAll().catch(e => console.error('[Engine Resume Error]', e.message));
    // Data retention (see /privacy): erase guest IP addresses after 30 days, daily.
    const purge = () => db.purgeOldGuestData(30).catch(e => console.error('[Retention Error]', e.message));
    purge();
    setInterval(purge, 24 * 60 * 60 * 1000).unref();
    // Billing: lapse expired prepaid plans to Free (hourly).
    const expire = () => db.expireLapsedPlans().catch(e => console.error('[Expiry Error]', e.message));
    expire();
    setInterval(expire, 60 * 60 * 1000).unref();

    server.listen(PORT, () => {
      console.log('');
      console.log('  ╔══════════════════════════════════════╗');
      console.log(`  ║        QUEUEPLAY SERVER v${APP_VERSION.padEnd(11)}║`);
      console.log('  ║         (PostgreSQL Edition)          ║');
      console.log('  ╠══════════════════════════════════════╣');
      console.log(`  ║  Server:   ${BASE_URL.padEnd(25)}║`);
      console.log(`  ║  Database: PostgreSQL                ║`);
      console.log(`  ║  Spotify:  ${process.env.SPOTIFY_CLIENT_ID ? 'Connected'.padEnd(25) : 'Not configured'.padEnd(25)}║`);
      console.log('  ╚══════════════════════════════════════╝');
      console.log('');
    });
  } catch (err) {
    console.error('[FATAL] Failed to initialize database:', err.message);
    process.exit(1);
  }
}

start();

async function shutdown(signal) {
  console.log(`\n  ${signal} received, shutting down...`);
  wss.clients.forEach(client => client.terminate());
  server.close(async () => {
    await db.close().catch(() => {});
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 8000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

module.exports = app;
