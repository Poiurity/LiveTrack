// End-to-end smoke: POST /sessions for a token, open an authenticated WS, expect
// a `welcome` whose userId matches the token. Run after `docker compose up`.
import { WebSocket } from 'ws';

const base = process.argv[2] ?? 'http://localhost:8080';
const wsBase = base.replace(/^http/, 'ws');

async function main(): Promise<void> {
  const res = await fetch(`${base}/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ displayName: 'smoke' }),
  });
  if (!res.ok) {
    console.error('SMOKE FAIL: POST /sessions returned', res.status);
    process.exit(1);
  }
  const { token, userId } = (await res.json()) as { token: string; userId: string };
  console.log('SMOKE got token for user', userId);

  const ws = new WebSocket(`${wsBase}/?token=${encodeURIComponent(token)}`);
  const timer = setTimeout(() => {
    console.error('SMOKE FAIL: no welcome within 5s');
    process.exit(1);
  }, 5000);

  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString()) as Record<string, unknown>;
    console.log('SMOKE RECEIVED:', JSON.stringify(msg));
    clearTimeout(timer);
    if (msg['type'] === 'welcome' && msg['userId'] === userId) {
      console.log('SMOKE OK');
      ws.close();
      process.exit(0);
    }
    console.error('SMOKE FAIL: unexpected welcome');
    process.exit(1);
  });
  ws.on('error', (err) => {
    console.error('SMOKE FAIL:', err.message);
    process.exit(1);
  });
}

main().catch((err) => {
  console.error('SMOKE FAIL:', err);
  process.exit(1);
});
