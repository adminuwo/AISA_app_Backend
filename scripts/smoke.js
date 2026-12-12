import assert from 'assert';

const BASE = process.env.SMOKE_URL || 'http://127.0.0.1:8080';

async function req(path, opts = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

async function main() {
  const health = await req('/api/health');
  assert.strictEqual(health.status, 200, `Expected 200 on /api/health, got ${health.status}`);
  assert.strictEqual(health.json?.status, 'ok');
  console.log('✅ GET /api/health -> 200 ok');

  const unauth = await req('/api/auth/me');
  assert.strictEqual(unauth.status, 401, `Expected 401 on /api/auth/me without token, got ${unauth.status}`);
  console.log('✅ GET /api/auth/me (no token) -> 401');

  const tts = await req('/api/voice/synthesize', {
    method: 'POST',
    body: JSON.stringify({ text: 'hello' }),
  });
  // Without token it returns 401; with token it returns 501
  assert.ok([401, 501].includes(tts.status));
  console.log(`✅ POST /api/voice/synthesize -> ${tts.status}`);
}

main().catch((err) => {
  console.error('❌ Smoke test failed:', err);
  process.exit(1);
});

