const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const { createServer } = require('../server');

async function startServer(options = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brillouinzonex-'));
  const server = createServer({ dataDir, ...options });
  let activeServer = server;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    dataDir,
    server,
    baseUrl,
    replaceServer(nextServer) {
      activeServer = nextServer;
      this.server = nextServer;
      this.baseUrl = `http://127.0.0.1:${nextServer.address().port}`;
    },
    async stop() {
      const closing = new Promise((resolve, reject) => {
        activeServer.close((error) => error ? reject(error) : resolve());
      });
      activeServer.closeAllConnections();
      await closing;
    },
    async close() {
      await this.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  };
}

async function request(baseUrl, endpoint, { cookie, ...options } = {}) {
  const headers = new Headers(options.headers);
  if (cookie) headers.set('Cookie', cookie);
  if (options.body) headers.set('Content-Type', 'application/json');
  const response = await fetch(`${baseUrl}${endpoint}`, { ...options, headers });
  return {
    response,
    body: await response.json(),
    cookie: response.headers.get('set-cookie')?.split(';')[0]
  };
}

test('accounts persist, settings are protected, and ListenBrainz receives completed tracks', async () => {
  let submittedListen;
  const app = await startServer({
    fetchImpl: async (url, options) => {
      assert.equal(url, 'https://api.listenbrainz.org/1/submit-listens');
      submittedListen = { url, options };
      return { ok: true };
    }
  });
  try {
    const page = await fetch(app.baseUrl);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /BrillouinZonex/);
    assert.equal((await fetch(`${app.baseUrl}/favicon.ico`)).status, 204);

    const anonymous = await request(app.baseUrl, '/api/scrobble-settings', {
      method: 'PUT',
      body: JSON.stringify({})
    });
    assert.equal(anonymous.response.status, 401);

    const registration = await request(app.baseUrl, '/api/register', {
      method: 'POST',
      body: JSON.stringify({
        displayName: 'Test Listener',
        email: 'listener@example.com',
        password: 'correct horse battery'
      })
    });
    assert.equal(registration.response.status, 200);
    assert.ok(registration.cookie.startsWith('bz_session='));
    assert.deepEqual(registration.body.user, {
      displayName: 'Test Listener',
      email: 'listener@example.com'
    });

    const badLogin = await request(app.baseUrl, '/api/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'listener@example.com', password: 'incorrect password' })
    });
    assert.equal(badLogin.response.status, 401);

    const saved = await request(app.baseUrl, '/api/scrobble-settings', {
      cookie: registration.cookie,
      method: 'PUT',
      body: JSON.stringify({
        lastfmEnabled: false,
        lastfmApiKey: '',
        lastfmApiSecret: '',
        librefmEnabled: false,
        librefmUsername: '',
        librefmPassword: '',
        listenbrainzEnabled: true,
        listenbrainzToken: 'private-listenbrainz-token',
        customEnabled: false,
        customEndpoint: '',
        customToken: ''
      })
    });
    assert.equal(saved.response.status, 200);
    assert.equal(saved.body.settings.hasListenbrainzToken, true);
    assert.equal(JSON.stringify(saved.body).includes('private-listenbrainz-token'), false);

    const storedData = fs.readFileSync(path.join(app.dataDir, 'data.json'), 'utf8');
    assert.equal(storedData.includes('private-listenbrainz-token'), false);

    await app.stop();
    const restarted = createServer({
      dataDir: app.dataDir,
      fetchImpl: async (url, options) => {
        submittedListen = { url, options };
        return { ok: true };
      }
    });
    await new Promise((resolve) => restarted.listen(0, '127.0.0.1', resolve));
    app.replaceServer(restarted);

    const current = await request(app.baseUrl, '/api/me', { cookie: registration.cookie });
    assert.equal(current.body.user.email, 'listener@example.com');
    assert.equal(current.body.settings.listenbrainzEnabled, true);

    const scrobble = await request(app.baseUrl, '/api/scrobble', {
      cookie: registration.cookie,
      method: 'POST',
      body: JSON.stringify({ title: 'Track One', artist: 'Example Artist' })
    });
    assert.equal(scrobble.response.status, 200);
    assert.deepEqual(scrobble.body.providers, ['ListenBrainz']);
    assert.equal(submittedListen.options.headers.Authorization, 'Token private-listenbrainz-token');
    assert.equal(JSON.parse(submittedListen.options.body).payload[0].track_metadata.track_name, 'Track One');

    await request(app.baseUrl, '/api/logout', {
      cookie: registration.cookie,
      method: 'POST'
    });
    const signedOut = await request(app.baseUrl, '/api/me', { cookie: registration.cookie });
    assert.equal(signedOut.body.user, null);
  } finally {
    await app.close();
  }
});

test('Last.fm authorization stores a session and submits a signed scrobble', async () => {
  let submittedScrobble;
  const app = await startServer({
    fetchImpl: async (url, options) => {
      assert.equal(url, 'https://ws.audioscrobbler.com/2.0/');
      const params = new URLSearchParams(options.body);
      if (params.get('method') === 'auth.getToken') {
        return Response.json({ token: 'authorization-token' });
      }
      if (params.get('method') === 'auth.getSession') {
        const signatureParams = Object.fromEntries(params);
        const signature = signatureParams.api_sig;
        delete signatureParams.api_sig;
        delete signatureParams.format;
        const expected = crypto.createHash('md5').update(
          `${Object.keys(signatureParams).sort().map((name) => `${name}${signatureParams[name]}`).join('')}client-api-secret`
        ).digest('hex');
        assert.equal(signature, expected);
        assert.equal(signatureParams.token, 'authorization-token');
        return Response.json({ session: { key: 'lastfm-session-secret', name: 'listener' } });
      }

      submittedScrobble = params;
      return Response.json({ scrobbles: { '@attr': { accepted: 1 } } });
    }
  });

  try {
    const registration = await request(app.baseUrl, '/api/register', {
      method: 'POST',
      body: JSON.stringify({
        displayName: 'Last.fm Listener',
        email: 'lastfm@example.com',
        password: 'correct horse battery'
      })
    });
    const cookie = registration.cookie;
    const saved = await request(app.baseUrl, '/api/scrobble-settings', {
      cookie,
      method: 'PUT',
      body: JSON.stringify({
        lastfmEnabled: true,
        lastfmApiKey: 'client-api-key',
        lastfmApiSecret: 'client-api-secret',
        librefmEnabled: false,
        librefmUsername: '',
        listenbrainzEnabled: false,
        customEnabled: false,
        customEndpoint: ''
      })
    });
    assert.equal(saved.response.status, 200);
    assert.equal(saved.body.settings.hasLastfmApiSecret, true);

    const tokenResponse = await request(app.baseUrl, '/api/lastfm/auth-token', {
      cookie,
      method: 'POST'
    });
    assert.equal(tokenResponse.body.token, 'authorization-token');
    assert.match(tokenResponse.body.authorizationUrl, /last\.fm\/api\/auth/);

    const session = await request(app.baseUrl, '/api/lastfm/session', {
      cookie,
      method: 'POST',
      body: JSON.stringify({ token: tokenResponse.body.token })
    });
    assert.equal(session.response.status, 200);
    const settings = await request(app.baseUrl, '/api/me', { cookie });
    assert.equal(settings.body.settings.hasLastfmSessionKey, true);

    const scrobble = await request(app.baseUrl, '/api/scrobble', {
      cookie,
      method: 'POST',
      body: JSON.stringify({
        title: 'Signed Track',
        artist: 'Test Artist',
        timestamp: 1700000000,
        duration: 90
      })
    });
    assert.equal(scrobble.response.status, 200);
    assert.deepEqual(scrobble.body.providers, ['Last.fm']);
    assert.equal(submittedScrobble.get('method'), 'track.scrobble');
    assert.equal(submittedScrobble.get('sk'), 'lastfm-session-secret');
    assert.equal(submittedScrobble.get('track'), 'Signed Track');
    assert.equal(submittedScrobble.get('duration'), '90');

    const signature = submittedScrobble.get('api_sig');
    const signatureParams = Object.fromEntries(submittedScrobble);
    delete signatureParams.api_sig;
    delete signatureParams.format;
    const expected = crypto.createHash('md5').update(
      `${Object.keys(signatureParams).sort().map((name) => `${name}${signatureParams[name]}`).join('')}client-api-secret`
    ).digest('hex');
    assert.equal(signature, expected);
  } finally {
    await app.close();
  }
});

test('YouTube streams require an account and proxy range requests through yt-dlp metadata', async () => {
  let spawnCount = 0;
  let upstreamRequest;
  const app = await startServer({
    ytDlpPath: 'test-yt-dlp',
    spawnImpl: (command, args, options) => {
      spawnCount += 1;
      assert.equal(command, 'test-yt-dlp');
      assert.ok(args.includes('--ignore-config'));
      assert.ok(args.includes('--no-playlist'));
      assert.ok(args.includes('--js-runtimes'));
      assert.ok(args.includes('node'));
      assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      process.nextTick(() => {
        child.stdout.on('end', () => {
          child.stderr.end();
          child.emit('close', 0);
        });
        child.stdout.end(JSON.stringify({
          url: 'https://r1---sn.googlevideo.com/audio',
          ext: 'webm',
          http_headers: { 'User-Agent': 'yt-dlp-test-agent' },
          title: 'Streamed Song',
          artist: 'Stream Artist',
          duration: 42
        }));
      });
      return child;
    },
    fetchImpl: async (url, options) => {
      upstreamRequest = { url, options };
      return new Response(Buffer.from('audio-data'), {
        status: 206,
        headers: {
          'Content-Range': 'bytes 0-9/100',
          'Content-Length': '10'
        }
      });
    }
  });
  try {
    const anonymous = await request(app.baseUrl, '/api/stream', {
      method: 'POST',
      body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=abcdefghijk' })
    });
    assert.equal(anonymous.response.status, 401);

    const registration = await request(app.baseUrl, '/api/register', {
      method: 'POST',
      body: JSON.stringify({
        displayName: 'Stream Listener',
        email: 'stream@example.com',
        password: 'correct horse battery'
      })
    });
    const invalidUrl = await request(app.baseUrl, '/api/stream', {
      cookie: registration.cookie,
      method: 'POST',
      body: JSON.stringify({ url: 'http://127.0.0.1/admin' })
    });
    assert.equal(invalidUrl.response.status, 400);
    assert.equal(spawnCount, 0);

    const loaded = await request(app.baseUrl, '/api/stream', {
      cookie: registration.cookie,
      method: 'POST',
      body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=abcdefghijk' })
    });
    assert.equal(loaded.response.status, 200, JSON.stringify(loaded.body));
    assert.equal(loaded.body.title, 'Streamed Song');
    assert.equal(loaded.body.artist, 'Stream Artist');
    assert.equal(loaded.body.duration, 42);
    assert.match(loaded.body.streamUrl, /^\/api\/stream\/[A-Za-z0-9_-]{32}$/);

    const audio = await fetch(`${app.baseUrl}${loaded.body.streamUrl}`, {
      headers: {
        Cookie: registration.cookie,
        Range: 'bytes=0-9'
      }
    });
    assert.equal(audio.status, 206);
    assert.equal(audio.headers.get('content-type'), 'audio/webm');
    assert.equal(audio.headers.get('content-range'), 'bytes 0-9/100');
    assert.equal(await audio.text(), 'audio-data');
    assert.equal(upstreamRequest.url, 'https://r1---sn.googlevideo.com/audio');
    assert.equal(upstreamRequest.options.headers.get('User-Agent'), 'yt-dlp-test-agent');
    assert.equal(upstreamRequest.options.headers.get('Range'), 'bytes=0-9');

    const unauthorized = await fetch(`${app.baseUrl}${loaded.body.streamUrl}`);
    assert.equal(unauthorized.status, 401);
  } finally {
    await app.close();
  }
});
