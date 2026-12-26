# BrillouinZonex

A small, self-hosted YouTube audio streamer with user accounts, saved scrobble settings, and Last.fm and ListenBrainz submissions.

## Run locally

Requires Node.js 20 or newer. From the repository directory:

```sh
npm start
```

Install a current version of `yt-dlp` on the host. YouTube extraction also uses the Node.js runtime, which is already required to run the app. Open <http://127.0.0.1:3000>, sign in, and paste a YouTube video URL in the player. Audio is resolved by the server and streamed to the browser; it is not saved to disk. Playback uses the browser's audio player; mpv is not required.

Create an account to save settings. To submit completed tracks, enable ListenBrainz and enter a user token, or connect Last.fm using your API credentials. Libre.fm and self-hosted tracker settings can be saved, but submission to those providers is not implemented yet. Settings are tied to the local account; provider secrets are encrypted at rest.

The app binds to `127.0.0.1` by default. Set `HOST` and `PORT` to change the bind address and port. Account data and the encryption key are created under `.data/`; keep this directory private and back it up to retain accounts and settings.

## Last.fm

Create a Last.fm API application to get an API key and shared secret. Save both in the Last.fm settings, click **Connect Last.fm**, approve access on Last.fm, then return and click **Finish Last.fm connection**. The session key and API secret are encrypted in the local data store. Enable Last.fm and save settings; completed tracks are then scrobbled using Last.fm's signed API.

## Docker

Requires Docker Compose v2. Start the app with:

```sh
docker compose up --build -d
```

Open <http://127.0.0.1:3000>. The Compose service binds to loopback by default and stores accounts, settings, and its encryption key in the persistent `brillouinzonex-data` volume. Use `PORT` to select a different host port. Stop the service with `docker compose down`; this preserves the volume. Streaming is limited to YouTube video URLs. Do not expose the app directly to the public internet; use a TLS-terminating reverse proxy and appropriate access controls for remote use. Set `COOKIE_SECURE=true` when TLS terminates at the proxy so session cookies are marked Secure.

## Podman

The Dockerfile uses standard OCI image features and installs `yt-dlp` in the image. It can be built and run with Podman. This rootless-friendly flow uses a named volume so app data persists when the container is stopped:

```sh
podman build -t localhost/brillouinzonex:latest .
podman volume create brillouinzonex-data
podman run -d --rm --name brillouinzonex \
  --publish 127.0.0.1:3000:3000 \
  --volume brillouinzonex-data:/app/.data \
  --read-only \
  --cap-drop=all \
  --security-opt=no-new-privileges \
  --env HOST=0.0.0.0 \
  --env PORT=3000 \
  --env COOKIE_SECURE=false \
  localhost/brillouinzonex:latest
```

Open <http://127.0.0.1:3000> and stop the container with `podman stop brillouinzonex`; the named volume remains. For Compose, `podman compose up --build -d` requires an installed external Compose provider, and support for Compose options can vary by provider. Podman is not installed in the development environment, so these Podman commands have not been directly tested here.

### podman-compose

For the `podman-compose` executable, use the dedicated `podman-compose.yml` file:

```sh
podman-compose -f podman-compose.yml up --build -d
```

It uses a small set of common Compose service and named-volume options, with the app published on loopback. View logs with `podman-compose -f podman-compose.yml logs -f` and stop with `podman-compose -f podman-compose.yml down`; the data volume is preserved. Set `COOKIE_SECURE` to `"true"` in the file when using a TLS-terminating reverse proxy.

## Tests

```sh
npm test
```
