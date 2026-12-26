const tabButtons = document.querySelectorAll('.tab-button');
const tabPanels = {
  login: document.getElementById('login-form'),
  register: document.getElementById('register-form')
};
const loginForm = document.getElementById('login-form');
const registerForm = document.getElementById('register-form');
const streamForm = document.getElementById('stream-form');
const scrobbleForm = document.getElementById('scrobble-form');
const status = document.getElementById('status');
const audioPlayer = document.getElementById('audio-player');
const trackTitle = document.getElementById('track-title');
const trackArtist = document.getElementById('track-artist');
const nowPlaying = document.getElementById('now-playing');
let currentUser = null;
let lastfmAuthToken = null;
let playbackStartedAt = null;
let streamDuration = null;

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers
    }
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'The request could not be completed.');
  return result;
}

function showStatus(message, isError = false) {
  status.textContent = message;
  status.classList.toggle('error', isError);
}

function setAccount(user) {
  currentUser = user;
  const signedIn = Boolean(user);
  document.querySelector('.tabs').hidden = signedIn;
  document.getElementById('account-summary').hidden = !signedIn;
  loginForm.hidden = signedIn;
  registerForm.hidden = signedIn;

  if (signedIn) {
    document.getElementById('account-name').textContent = `${user.displayName} (${user.email})`;
    loadSettings();
  } else {
    document.getElementById('account-name').textContent = '';
  }
}

function applySettings(settings) {
  for (const [name, value] of Object.entries(settings)) {
    const field = scrobbleForm.elements.namedItem(name);
    if (field && field.type !== 'password') {
      if (field.type === 'checkbox') field.checked = value;
      else field.value = value || '';
    }
  }

  const savedSecrets = {
    lastfmApiSecret: settings.hasLastfmApiSecret,
    lastfmSessionKey: settings.hasLastfmSessionKey,
    librefmPassword: settings.hasLibrefmPassword,
    listenbrainzToken: settings.hasListenbrainzToken,
    customToken: settings.hasCustomToken
  };
  for (const [name, saved] of Object.entries(savedSecrets)) {
    const hint = document.querySelector(`[data-secret-for="${name}"]`);
    if (hint) hint.textContent = saved ? 'A secret is saved; leave blank to keep it.' : '';
  }
  document.getElementById('lastfm-session-status').textContent =
    settings.hasLastfmSessionKey ? 'Last.fm is connected.' : 'Connect Last.fm to save a session.';
}

async function loadSettings() {
  try {
    const result = await api('/api/me');
    if (result.user) applySettings(result.settings);
  } catch (error) {
    showStatus(error.message, true);
  }
}

for (const button of tabButtons) {
  button.addEventListener('click', () => {
    const tabName = button.dataset.tab;
    for (const item of tabButtons) {
      const active = item === button;
      item.classList.toggle('active', active);
      item.setAttribute('aria-selected', active.toString());
    }
    Object.entries(tabPanels).forEach(([name, panel]) => {
      panel.classList.toggle('active', name === tabName);
    });
    showStatus('');
  });
}

async function submitAccountForm(event, endpoint) {
  event.preventDefault();
  const form = event.currentTarget;
  const body = Object.fromEntries(new FormData(form).entries());
  if (endpoint === '/api/register' && body.password !== body.confirmPassword) {
    showStatus('Passwords do not match.', true);
    return;
  }
  delete body.confirmPassword;

  try {
    const result = await api(endpoint, {
      method: 'POST',
      body: JSON.stringify(body)
    });
    form.reset();
    setAccount(result.user);
    showStatus(`Signed in as ${result.user.displayName}.`);
  } catch (error) {
    showStatus(error.message, true);
  }
}

loginForm.addEventListener('submit', (event) => submitAccountForm(event, '/api/login'));
registerForm.addEventListener('submit', (event) => submitAccountForm(event, '/api/register'));

document.getElementById('logout-btn').addEventListener('click', async () => {
  try {
    await api('/api/logout', { method: 'POST' });
    scrobbleForm.reset();
    document.querySelectorAll('[data-secret-for]').forEach((hint) => {
      hint.textContent = '';
    });
    lastfmAuthToken = null;
    document.getElementById('lastfm-auth-link').hidden = true;
    document.getElementById('lastfm-finish-btn').hidden = true;
    document.getElementById('lastfm-session-status').textContent = '';
    setAccount(null);
    showStatus('Signed out.');
  } catch (error) {
    showStatus(error.message, true);
  }
});

document.getElementById('lastfm-authorize-btn').addEventListener('click', async () => {
  if (!currentUser) {
    showStatus('Sign in before connecting Last.fm.', true);
    return;
  }
  try {
    const result = await api('/api/lastfm/auth-token', { method: 'POST' });
    lastfmAuthToken = result.token;
    const authLink = document.getElementById('lastfm-auth-link');
    authLink.href = result.authorizationUrl;
    authLink.hidden = false;
    document.getElementById('lastfm-finish-btn').hidden = false;
    showStatus('Authorize the app in the new Last.fm page, then return here to finish connecting.');
  } catch (error) {
    showStatus(error.message, true);
  }
});

document.getElementById('lastfm-finish-btn').addEventListener('click', async () => {
  if (!lastfmAuthToken) {
    showStatus('Request a Last.fm authorization link first.', true);
    return;
  }
  try {
    await api('/api/lastfm/session', {
      method: 'POST',
      body: JSON.stringify({ token: lastfmAuthToken })
    });
    lastfmAuthToken = null;
    document.getElementById('lastfm-auth-link').hidden = true;
    document.getElementById('lastfm-finish-btn').hidden = true;
    await loadSettings();
    showStatus('Last.fm connected.');
  } catch (error) {
    showStatus(error.message, true);
  }
});

scrobbleForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!currentUser) {
    showStatus('Sign in before saving scrobble settings.', true);
    return;
  }

  const formData = new FormData(scrobbleForm);
  const payload = Object.fromEntries(formData.entries());
  for (const name of ['lastfmEnabled', 'librefmEnabled', 'listenbrainzEnabled', 'customEnabled']) {
    payload[name] = formData.get(name) === 'on';
  }

  try {
    const result = await api('/api/scrobble-settings', {
      method: 'PUT',
      body: JSON.stringify(payload)
    });
    applySettings(result.settings);
    for (const field of scrobbleForm.querySelectorAll('input[type="password"]')) {
      field.value = '';
    }
    showStatus('Scrobble settings saved to your account.');
  } catch (error) {
    showStatus(error.message, true);
  }
});

streamForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!currentUser) {
    showStatus('Sign in before loading a stream.', true);
    return;
  }

  const button = document.getElementById('stream-btn');
  button.disabled = true;
  try {
    const result = await api('/api/stream', {
      method: 'POST',
      body: JSON.stringify({ url: document.getElementById('stream-url').value.trim() })
    });
    audioPlayer.pause();
    audioPlayer.removeAttribute('src');
    audioPlayer.load();
    playbackStartedAt = null;
    streamDuration = result.duration;
    audioPlayer.src = result.streamUrl;
    audioPlayer.load();
    trackTitle.value = result.title || 'Unknown track';
    trackArtist.value = result.artist || '';
    nowPlaying.textContent = `Ready: ${trackTitle.value}${trackArtist.value ? ` — ${trackArtist.value}` : ''}`;
    showStatus('Stream ready. Press Play to start listening.');
  } catch (error) {
    showStatus(error.message, true);
  } finally {
    button.disabled = false;
  }
});

document.getElementById('play-btn').addEventListener('click', async () => {
  if (!audioPlayer.src) {
    showStatus('Load a YouTube stream before playing.', true);
    return;
  }
  try {
    await audioPlayer.play();
  } catch (error) {
    showStatus(`Unable to play this stream: ${error.message}`, true);
  }
});

audioPlayer.addEventListener('play', () => {
  if (playbackStartedAt === null) playbackStartedAt = Math.floor(Date.now() / 1000);
  const title = trackTitle.value.trim() || 'Unknown track';
  const artist = trackArtist.value.trim() || 'Unknown artist';
  nowPlaying.textContent = `Now playing: ${title} — ${artist}`;
  showStatus('Playback started.');
});

document.getElementById('pause-btn').addEventListener('click', () => {
  audioPlayer.pause();
  if (audioPlayer.src && !audioPlayer.ended) {
    nowPlaying.textContent = `Paused: ${trackTitle.value.trim() || 'Unknown track'}`;
  }
});

document.getElementById('stop-btn').addEventListener('click', () => {
  audioPlayer.pause();
  if (audioPlayer.src) audioPlayer.currentTime = 0;
  playbackStartedAt = null;
  nowPlaying.textContent = 'Now playing: Nothing yet';
});

audioPlayer.addEventListener('ended', async () => {
  const title = trackTitle.value.trim();
  const artist = trackArtist.value.trim();
  const timestamp = playbackStartedAt || Math.floor(Date.now() / 1000);
  playbackStartedAt = null;
  const duration = Number.isFinite(audioPlayer.duration)
    ? Math.floor(audioPlayer.duration)
    : streamDuration;
  nowPlaying.textContent = `Finished: ${title || 'Unknown track'}`;
  if (!currentUser) {
    showStatus('Track finished. Sign in and configure a scrobble provider to submit it.');
    return;
  }
  if (!title || !artist) {
    showStatus('Track finished. Add a title and artist to submit it.', true);
    return;
  }
  try {
    const result = await api('/api/scrobble', {
      method: 'POST',
      body: JSON.stringify({
        title,
        artist,
        timestamp,
        duration: Number.isFinite(duration) ? Math.floor(duration) : undefined
      })
    });
    const successes = `Scrobbled to ${result.providers.join(' and ')}.`;
    const failures = result.failedProviders.length
      ? ` Failed for ${result.failedProviders.join(' and ')}.`
      : '';
    showStatus(successes + failures, result.failedProviders.length > 0);
  } catch (error) {
    showStatus(error.message, true);
  }
});

api('/api/me')
  .then((result) => {
    setAccount(result.user);
    if (!result.user) showStatus('Sign in or register to save settings and scrobble tracks.');
  })
  .catch((error) => showStatus(error.message, true));
