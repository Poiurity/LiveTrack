# LiveTrack Expo client

A deliberately thin Expo (React Native) client for LiveTrack. It logs in with a
display name (gets a JWT), connects to the hand-written WebSocket server, joins a
group, streams foreground GPS, and shows everyone moving on a map with a small
analytics panel. Its only job is to prove the backend works on a real phone.

## Setup

1. Start the backend (from the repo root):

   ```
   docker compose -f infra/docker-compose.yml up --build
   ```

2. Set your dev machine's LAN IP in `src/config.ts`. On a real phone "localhost"
   points at the phone, not your computer, so change `HOST`:

   ```
   macOS:  ipconfig getifaddr en0
   Linux:  hostname -I
   ```

   Then set `const HOST = '192.168.x.x';` (your machine's IP). The server listens
   on port 8080 by default. A simulator on the same machine can keep `localhost`.

3. Install and run:

   ```
   npm install
   npx expo start
   ```

4. Open Expo Go on your phone and scan the QR code. Enter a display name; the
   group id defaults to the seeded demo group (join code `DEMO42`). Tap Connect,
   grant the location permission, and you should see your marker on the map.

## What to look for in the demo

- The connection-state badge (top-left): `Connecting -> Connected`, and
  `Stale` / `Offline (N buffered)` if you toggle airplane mode. Buffered
  locations flush in order on reconnect.
- Your own trail polyline as you move, a marker per member, and the analytics
  panel (your distance, avg/max speed, nearest other member) refreshing every
  few seconds.

## Tests and typecheck

The pure, React-Native-free logic lives in `src/lib/` (backoff, offline buffer,
protocol parser, the reconnecting WebSocket client). It is unit-tested with
vitest and typechecks without the native deps installed:

```
npm test               # vitest: backoff, offlineBuffer, connection
npm run typecheck:lib  # strict typecheck of src/lib only
npm run typecheck      # full app typecheck (needs deps installed)
```

## Caveats

- react-native-maps uses Apple Maps on iOS with no key, which is fine for an
  Expo Go demo. A standalone Android build needs a Google Maps API key (see the
  TODO in `app.json` under `android.config.googleMaps.apiKey`).
- Background location while the app is killed is out of scope; the client keeps
  streaming while foregrounded and buffers while backgrounded/offline.
- The 20-40s demo recording must be captured on a real device by the project
  owner. Location streaming and maps do not work meaningfully in a recording
  taken from a plain simulator without a simulated location route.
