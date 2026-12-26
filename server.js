const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { promisify } = require('node:util');

const scrypt = promisify(crypto.scrypt);
const SESSION_MAX_AGE = 7 * 24 * 60 * 60 * 1000;
const BODY_LIMIT = 64 * 1024;
const STATIC_FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']]
]);
const SECRET_FIELDS = [
  'lastfmApiSecret',
  'lastfmSessionKey',
  'librefmPassword',
  'listenbrainzToken',
  'customToken'
];

function writeJson(filePath, value) {
  const temporaryPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temporaryPath, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(temporaryPath, filePath);
}

function readJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

function encrypt(value, key) {
  if (!value) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: encrypted.toString('base64')
  };
}

function decrypt(value, key) {
  if (!value) return '';
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(value.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(value.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(value.data, 'base64')),
    decipher.final()
  ]).toString('utf8');
}

function json(res, status, body, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers
  });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    let tooLarge = false;
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      if (tooLarge) return;
      if (Buffer.byteLength(body) + Buffer.byteLength(chunk) > BODY_LIMIT) {
        tooLarge = true;
        reject(Object.assign(new Error('Request body is too large.'), { status: 413 }));
        return;
      }
      body += chunk;
    });
    req.on('end', () => {
      if (tooLarge) return;
      try {
        resolve(JSON.parse(body || '{}'));
      } catch {
        reject(Object.assign(new Error('Request body must be valid JSON.'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function readCookie(req, name) {
  const cookie = req.headers.cookie?.split(';').map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`));
  return cookie ? cookie.slice(name.length + 1) : '';
}

function sessionCookie(token, secure = false, clear = false) {
  const parts = [
    `bz_session=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict'
  ];
  if (secure) parts.push('Secure');
  parts.push(clear ? 'Max-Age=0' : `Max-Age=${SESSION_MAX_AGE / 1000}`);
  return parts.join('; ');
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function safeSettings(user) {
  const settings = user.scrobbleSettings;
  return {
    lastfmEnabled: settings.lastfmEnabled,
    lastfmApiKey: settings.lastfmApiKey,
    hasLastfmApiSecret: Boolean(settings.lastfmApiSecret),
    hasLastfmSessionKey: Boolean(settings.lastfmSessionKey),
    librefmEnabled: settings.librefmEnabled,
    librefmUsername: settings.librefmUsername,
    hasLibrefmPassword: Boolean(settings.librefmPassword),
    listenbrainzEnabled: settings.listenbrainzEnabled,
    hasListenbrainzToken: Boolean(settings.listenbrainzToken),
    customEnabled: settings.customEnabled,
    customEndpoint: settings.customEndpoint,
    hasCustomToken: Boolean(settings.customToken)
  };
}

function lastfmSignature(params, secret) {
  const canonical = Object.keys(params)
    .filter((name) => name !== 'format' && name !== 'callback' && name !== 'api_sig')
    .sort()
    .map((name) => `${name}${params[name]}`)
    .join('');
  return crypto.createHash('md5').update(`${canonical}${secret}`).digest('hex');
}

async function callLastFm(fetchImpl, params, apiKey, apiSecret) {
  const signedParams = { ...params, api_key: apiKey };
  signedParams.api_sig = lastfmSignature(signedParams, apiSecret);
  const response = await fetchImpl('https://ws.audioscrobbler.com/2.0/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...signedParams, format: 'json' }),
    signal: AbortSignal.timeout(10000)
  });
  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error('Last.fm returned an invalid response.');
  }
  if (!response.ok || !result || typeof result !== 'object' || result.error) {
    throw new Error('Last.fm rejected the request.');
  }
  return result;
}

function createServer({ dataDir = path.join(__dirname, '.data'), fetchImpl = fetch } = {}) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const keyPath = path.join(dataDir, 'encryption.key');
  let key;
  try {
    key = fs.readFileSync(keyPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    key = crypto.randomBytes(32);
    fs.writeFileSync(keyPath, key, { mode: 0o600, flag: 'wx' });
  }
  if (key.length !== 32) throw new Error('Invalid encryption key.');

  const storePath = path.join(dataDir, 'data.json');
  const store = readJson(storePath, { users: [], sessions: [] });
  const loginAttempts = new Map();
  const save = () => writeJson(storePath, store);

  function currentUser(req) {
    const token = readCookie(req, 'bz_session');
    if (!token) return null;
    const now = Date.now();
    const tokenHash = hashToken(token);
    const session = store.sessions.find((item) => item.tokenHash === tokenHash);
    if (!session || session.expiresAt <= now) {
      store.sessions = store.sessions.filter((item) => item.expiresAt > now);
      return null;
    }
    return store.users.find((user) => user.id === session.userId) || null;
  }

  const app = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const secure = Boolean(req.socket.encrypted) || process.env.COOKIE_SECURE === 'true';

      if (req.method === 'GET' && url.pathname === '/api/me') {
        const user = currentUser(req);
        if (!user) return json(res, 200, { user: null });
        const settings = safeSettings(user);
        return json(res, 200, {
          user: { displayName: user.displayName, email: user.email },
          settings
        });
      }

      if (req.method === 'POST' && ['/api/register', '/api/login'].includes(url.pathname)) {
        const ip = req.socket.remoteAddress || 'unknown';
        const attempt = loginAttempts.get(ip) || { count: 0, resetAt: Date.now() + 15 * 60 * 1000 };
        if (attempt.resetAt <= Date.now()) {
          attempt.count = 0;
          attempt.resetAt = Date.now() + 15 * 60 * 1000;
        }
        if (attempt.count >= 10) {
          return json(res, 429, { error: 'Too many attempts. Please try again later.' });
        }
        loginAttempts.set(ip, attempt);

        const body = await readBody(req);
        const isRegister = url.pathname === '/api/register';
        const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        const password = typeof body.password === 'string' ? body.password : '';
        if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
            password.length < 8 || password.length > 200) {
          attempt.count += 1;
          return json(res, 400, { error: 'Enter a valid email and a password of at least 8 characters.' });
        }

        let user;
        if (isRegister) {
          const displayName = typeof body.displayName === 'string' ? body.displayName.trim() : '';
          if (!displayName || displayName.length > 80) {
            attempt.count += 1;
            return json(res, 400, { error: 'Display name must be between 1 and 80 characters.' });
          }
          if (store.users.some((item) => item.email === email)) {
            attempt.count += 1;
            return json(res, 409, { error: 'An account with that email already exists.' });
          }
          const salt = crypto.randomBytes(16);
          const passwordHash = await scrypt(password, salt, 64);
          if (store.users.some((item) => item.email === email)) {
            attempt.count += 1;
            return json(res, 409, { error: 'An account with that email already exists.' });
          }
          user = {
            id: crypto.randomUUID(),
            displayName,
            email,
            passwordSalt: salt.toString('hex'),
            passwordHash: passwordHash.toString('hex'),
            scrobbleSettings: {
              lastfmEnabled: false,
              lastfmApiKey: '',
              lastfmApiSecret: null,
              lastfmSessionKey: null,
              librefmEnabled: false,
              librefmUsername: '',
              librefmPassword: null,
              listenbrainzEnabled: false,
              listenbrainzToken: null,
              customEnabled: false,
              customEndpoint: '',
              customToken: null
            }
          };
          store.users.push(user);
        } else {
          user = store.users.find((item) => item.email === email);
          const suppliedHash = await scrypt(password, Buffer.from(user?.passwordSalt || '0', 'hex'), 64);
          const storedHash = Buffer.from(user?.passwordHash || '0'.repeat(128), 'hex');
          if (!user || !crypto.timingSafeEqual(suppliedHash, storedHash)) {
            attempt.count += 1;
            return json(res, 401, { error: 'Email or password is incorrect.' });
          }
        }

        attempt.count = 0;
        const token = crypto.randomBytes(32).toString('base64url');
        store.sessions.push({
          tokenHash: hashToken(token),
          userId: user.id,
          expiresAt: Date.now() + SESSION_MAX_AGE
        });
        save();
        return json(res, 200, {
          user: { displayName: user.displayName, email: user.email }
        }, { 'Set-Cookie': sessionCookie(token, secure) });
      }

      if (req.method === 'POST' && url.pathname === '/api/logout') {
        const token = readCookie(req, 'bz_session');
        store.sessions = store.sessions.filter((item) => item.tokenHash !== hashToken(token));
        save();
        return json(res, 200, { ok: true }, {
          'Set-Cookie': sessionCookie('', secure, true)
        });
      }

      if (req.method === 'PUT' && url.pathname === '/api/scrobble-settings') {
        const user = currentUser(req);
        if (!user) return json(res, 401, { error: 'Sign in to save scrobble settings.' });
        const body = await readBody(req);
        const settings = user.scrobbleSettings;
        for (const field of [
          'lastfmEnabled',
          'librefmEnabled',
          'listenbrainzEnabled',
          'customEnabled'
        ]) {
          if (typeof body[field] !== 'boolean') {
            return json(res, 400, { error: `Invalid setting: ${field}.` });
          }
          settings[field] = body[field];
        }
        for (const field of ['lastfmApiKey', 'librefmUsername']) {
          if (typeof body[field] !== 'string' || body[field].length > 500) {
            return json(res, 400, { error: `Invalid setting: ${field}.` });
          }
          settings[field] = body[field].trim();
        }
        if (typeof body.customEndpoint !== 'string' || body.customEndpoint.length > 2000) {
          return json(res, 400, { error: 'Invalid custom tracker endpoint.' });
        }
        if (body.customEndpoint) {
          try {
            const endpoint = new URL(body.customEndpoint);
            if (!['http:', 'https:'].includes(endpoint.protocol)) throw new Error();
          } catch {
            return json(res, 400, { error: 'Custom tracker endpoint must be an HTTP or HTTPS URL.' });
          }
        }
        settings.customEndpoint = body.customEndpoint.trim();
        for (const field of SECRET_FIELDS) {
          const value = body[field];
          if (value === undefined) continue;
          if (typeof value !== 'string' || value.length > 4000) {
            return json(res, 400, { error: `Invalid setting: ${field}.` });
          }
          if (value.trim()) settings[field] = encrypt(value.trim(), key);
        }
        save();
        const result = safeSettings(user);
        return json(res, 200, { settings: result });
      }

      if (req.method === 'POST' && url.pathname === '/api/lastfm/auth-token') {
        const user = currentUser(req);
        if (!user) return json(res, 401, { error: 'Sign in to connect Last.fm.' });
        const apiKey = user.scrobbleSettings.lastfmApiKey;
        if (!apiKey) {
          return json(res, 409, { error: 'Save your Last.fm API key before connecting.' });
        }
        const response = await fetchImpl('https://ws.audioscrobbler.com/2.0/', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ method: 'auth.getToken', api_key: apiKey, format: 'json' }),
          signal: AbortSignal.timeout(10000)
        });
        let result;
        try {
          result = await response.json();
        } catch {
          return json(res, 502, { error: 'Last.fm returned an invalid authorization response.' });
        }
        if (!response.ok || !result || typeof result !== 'object' ||
            result.error || typeof result.token !== 'string') {
          return json(res, 502, { error: 'Unable to start Last.fm authorization.' });
        }
        const authorizationUrl = new URL('https://www.last.fm/api/auth/');
        authorizationUrl.searchParams.set('api_key', apiKey);
        authorizationUrl.searchParams.set('token', result.token);
        return json(res, 200, { token: result.token, authorizationUrl: authorizationUrl.href });
      }

      if (req.method === 'POST' && url.pathname === '/api/lastfm/session') {
        const user = currentUser(req);
        if (!user) return json(res, 401, { error: 'Sign in to connect Last.fm.' });
        const body = await readBody(req);
        const settings = user.scrobbleSettings;
        if (!settings.lastfmApiKey || !settings.lastfmApiSecret) {
          return json(res, 409, { error: 'Save your Last.fm API key and secret before connecting.' });
        }
        if (typeof body.token !== 'string' || !body.token.trim() || body.token.length > 1024) {
          return json(res, 400, { error: 'Request a Last.fm authorization token first.' });
        }

        let result;
        try {
          result = await callLastFm(fetchImpl, {
            method: 'auth.getSession',
            token: body.token.trim()
          }, settings.lastfmApiKey, decrypt(settings.lastfmApiSecret, key));
        } catch {
          return json(res, 502, { error: 'Last.fm did not authorize this session. Approve the request and try again.' });
        }
        if (typeof result?.session?.key !== 'string') {
          return json(res, 502, { error: 'Last.fm did not return a session key.' });
        }
        settings.lastfmSessionKey = encrypt(result.session.key, key);
        save();
        return json(res, 200, { connected: true });
      }

      if (req.method === 'POST' && url.pathname === '/api/scrobble') {
        const user = currentUser(req);
        if (!user) return json(res, 401, { error: 'Sign in to submit a scrobble.' });
        const body = await readBody(req);
        if (typeof body.title !== 'string' || !body.title.trim() || body.title.length > 500 ||
            typeof body.artist !== 'string' || !body.artist.trim() || body.artist.length > 500) {
          return json(res, 400, { error: 'A track title and artist are required.' });
        }
        const settings = user.scrobbleSettings;
        if (!settings.lastfmEnabled && !settings.listenbrainzEnabled) {
          return json(res, 409, { error: 'Enable Last.fm or ListenBrainz to submit scrobbles.' });
        }
        if (settings.lastfmEnabled &&
            (!settings.lastfmApiKey || !settings.lastfmApiSecret || !settings.lastfmSessionKey)) {
          return json(res, 409, { error: 'Connect Last.fm and save its API credentials before scrobbling.' });
        }
        if (settings.listenbrainzEnabled && !settings.listenbrainzToken) {
          return json(res, 409, { error: 'Save a ListenBrainz user token before scrobbling.' });
        }
        if (body.timestamp !== undefined &&
            (!Number.isSafeInteger(body.timestamp) || body.timestamp < 1 ||
             body.timestamp > Math.floor(Date.now() / 1000) + 60)) {
          return json(res, 400, { error: 'Invalid track start time.' });
        }
        if (body.duration !== undefined &&
            (!Number.isSafeInteger(body.duration) || body.duration < 1 || body.duration > 86400)) {
          return json(res, 400, { error: 'Invalid track duration.' });
        }

        const timestamp = body.timestamp || Math.floor(Date.now() / 1000);
        const providers = [];
        const failedProviders = [];
        if (settings.lastfmEnabled) {
          const params = {
            method: 'track.scrobble',
            artist: body.artist.trim(),
            track: body.title.trim(),
            timestamp,
            sk: decrypt(settings.lastfmSessionKey, key)
          };
          if (body.duration) params.duration = body.duration;
          try {
            await callLastFm(fetchImpl, params, settings.lastfmApiKey,
              decrypt(settings.lastfmApiSecret, key));
            providers.push('Last.fm');
          } catch {
            failedProviders.push('Last.fm');
          }
        }
        if (settings.listenbrainzEnabled) {
          try {
            const response = await fetchImpl('https://api.listenbrainz.org/1/submit-listens', {
              method: 'POST',
              headers: {
                Authorization: `Token ${decrypt(settings.listenbrainzToken, key)}`,
                'Content-Type': 'application/json'
              },
              body: JSON.stringify({
                listen_type: 'single',
                payload: [{
                  listened_at: timestamp,
                  track_metadata: {
                    artist_name: body.artist.trim(),
                    track_name: body.title.trim()
                  }
                }]
              }),
              signal: AbortSignal.timeout(10000)
            });
            if (!response.ok) throw new Error('ListenBrainz rejected the scrobble.');
            providers.push('ListenBrainz');
          } catch {
            failedProviders.push('ListenBrainz');
          }
        }
        if (providers.length === 0) {
          return json(res, 502, { error: `Scrobbling failed for ${failedProviders.join(' and ')}.` });
        }
        return json(res, 200, { ok: true, providers, failedProviders });
      }

      if (req.method === 'GET' && STATIC_FILES.has(url.pathname)) {
        const [fileName, contentType] = STATIC_FILES.get(url.pathname);
        const contents = fs.readFileSync(path.join(__dirname, fileName));
        res.writeHead(200, {
          'Content-Type': contentType,
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'self'; connect-src 'self' https://api.listenbrainz.org; media-src 'self' blob:; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
        });
        return res.end(contents);
      }

      if (req.method === 'GET' && url.pathname === '/favicon.ico') {
        res.writeHead(204);
        return res.end();
      }

      return json(res, 404, { error: 'Not found.' });
    } catch (error) {
      if (res.headersSent || res.destroyed) return;
      if (error.status) return json(res, error.status, { error: error.message });
      console.error(error);
      return json(res, 500, { error: 'The request could not be completed.' });
    }
  });

  return app;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '127.0.0.1';
  createServer().listen(port, host, () => {
    console.log(`BrillouinZonex is available at http://${host}:${port}`);
  });
}

module.exports = { createServer };
