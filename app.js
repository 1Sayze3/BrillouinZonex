const tabButtons = document.querySelectorAll('.tab-button');
const tabPanels = {
  login: document.getElementById('login-form'),
  register: document.getElementById('register-form')
};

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
  });
}

const loginForm = document.getElementById('login-form');
const registerForm = document.getElementById('register-form');
const scrobbleForm = document.getElementById('scrobble-form');
const status = document.getElementById('status');

loginForm.addEventListener('submit', (event) => {
  event.preventDefault();
  status.textContent = 'Login request prepared (frontend only).';
});

registerForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const data = new FormData(registerForm);
  if (data.get('password') !== data.get('confirmPassword')) {
    status.textContent = 'Passwords do not match.';
    return;
  }
  status.textContent = 'Registration request prepared (frontend only).';
});

const nowPlaying = document.getElementById('now-playing');
const trackTitle = document.getElementById('track-title');
const trackArtist = document.getElementById('track-artist');

function updateNowPlaying(state) {
  const title = trackTitle.value.trim() || 'Unknown track';
  const artist = trackArtist.value.trim() || 'Unknown artist';
  nowPlaying.innerHTML = `<strong>Now playing:</strong> ${title} — ${artist} (${state})`;
}

document.getElementById('play-btn').addEventListener('click', () => updateNowPlaying('playing'));
document.getElementById('pause-btn').addEventListener('click', () => updateNowPlaying('paused'));
document.getElementById('stop-btn').addEventListener('click', () => {
  nowPlaying.innerHTML = '<strong>Now playing:</strong> Nothing yet';
});

scrobbleForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const formData = new FormData(scrobbleForm);
  const payload = Object.fromEntries(formData.entries());

  payload.lastfmEnabled = formData.get('lastfmEnabled') === 'on';
  payload.librefmEnabled = formData.get('librefmEnabled') === 'on';
  payload.listenbrainzEnabled = formData.get('listenbrainzEnabled') === 'on';
  payload.customEnabled = formData.get('customEnabled') === 'on';

  localStorage.setItem('scrobbleSettings', JSON.stringify(payload));
  status.textContent = 'Scrobbling settings saved in local storage.';
});

(function loadScrobbleSettings() {
  const raw = localStorage.getItem('scrobbleSettings');
  if (!raw) {
    return;
  }

  try {
    const settings = JSON.parse(raw);
    Object.entries(settings).forEach(([key, value]) => {
      const field = scrobbleForm.elements.namedItem(key);
      if (!field) {
        return;
      }
      if (field.type === 'checkbox') {
        field.checked = Boolean(value);
      } else {
        field.value = value;
      }
    });
  } catch {
    status.textContent = 'Unable to load saved scrobble settings.';
  }
})();
