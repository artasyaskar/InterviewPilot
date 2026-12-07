import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import WebSocket from 'ws';

const require = createRequire(import.meta.url);
const { MobileServer } = require('../dist-electron/main/services/mobileServer.js');
const { sanitizeSecrets, maskSettings } = require('../dist-electron/main/services/securityUtils.js');

test('Security Suite: CORS Origin block, 401 auth, 429 PIN brute-force, TTL, Revocation & Secret Hygiene', async (t) => {
  const srv = new MobileServer({ tokenTtlMs: 3000 });
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  srv.getSettingsHandler = async () => ({
    aiProvider: 'groq',
    groqApiKey: 'gsk_supersecretkeyvalue1234567890abcdef',
    geminiApiKey: 'AIzaSyFakeSecretGeminiKeyValue12345678',
  });
  srv.getScreenContextHandler = () => ({ schema_version: '1.0', sequence_id: 7 });
  srv.getScreenFrameHandler = (id) => (id === 'scr_valid' ? fakeJpeg : null);

  const status = await srv.start(0, true); // ephemeral port, strict lan_pin mode
  const baseUrl = `http://127.0.0.1:${status.port}`;
  const pin = srv.getPairingPin();

  t.after(async () => {
    await srv.stop();
  });

  // 1. Untrusted Origin -> 403 & zero wildcard ACAO header
  const corsRes = await fetch(`${baseUrl}/api/health`, {
    headers: { Origin: 'https://evil-attacker.example' },
  });
  assert.equal(corsRes.status, 403);
  assert.equal(corsRes.headers.get('access-control-allow-origin'), null);

  // Untrusted Origin WebSocket -> rejected (1008)
  const badOriginWsClosed = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${status.port}/ws/session`, {
      headers: { Origin: 'https://evil-attacker.example' },
    });
    ws.on('close', (code) => resolve(code));
    ws.on('error', () => resolve(1008));
  });
  assert.ok(badOriginWsClosed === 1008 || badOriginWsClosed === 1006);

  // 2. Unauthenticated requests -> 401
  for (const ep of ['/api/screen-context', '/api/screen-frame/scr_valid', '/api/settings', '/api/session']) {
    const r = await fetch(`${baseUrl}${ep}`);
    assert.equal(r.status, 401, `Expected 401 on unauthenticated ${ep}`);
  }

  // 3. Brute-force PIN lockout (5 fails -> 429 on 5th/6th with Retry-After)
  let lockedStatus = 0;
  let retryAfter = '';
  for (let i = 0; i < 6; i++) {
    const failRes = await fetch(`${baseUrl}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '000000' }),
    });
    if (failRes.status === 429) {
      lockedStatus = failRes.status;
      retryAfter = failRes.headers.get('retry-after') || '';
      break;
    }
    assert.equal(failRes.status, 401);
  }
  assert.equal(lockedStatus, 429, 'Brute-force PIN should lock with HTTP 429');
  assert.ok(Number(retryAfter) > 0, '429 response must include Retry-After');

  // Rotate PIN to clear lockout & issue valid token
  const rotatedPin = srv.rotatePairingPin(true);
  assert.notEqual(rotatedPin, pin);

  const pairRes = await fetch(`${baseUrl}/api/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: rotatedPin }),
  });
  assert.equal(pairRes.status, 200);
  const { token } = await pairRes.json();
  assert.ok(token && token.length >= 48);

  // 4. Valid Bearer token reads protected endpoints & masks settings
  const frameRes = await fetch(`${baseUrl}/api/screen-frame/scr_valid`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(frameRes.status, 200);
  assert.equal(frameRes.headers.get('cache-control'), 'no-store');
  const bytes = Buffer.from(await frameRes.arrayBuffer());
  assert.deepEqual(bytes, fakeJpeg);

  const settingsRes = await fetch(`${baseUrl}/api/settings`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(settingsRes.status, 200);
  const maskedSettingsBody = await settingsRes.text();
  assert.equal(maskedSettingsBody.includes('supersecretkeyvalue'), false);
  assert.equal(maskedSettingsBody.includes('FakeSecretGeminiKeyValue'), false);
  assert.match(maskedSettingsBody, /gsk_••••cdef/);

  // 5. Active WebSocket closes when session token is revoked
  const ws = new WebSocket(`ws://127.0.0.1:${status.port}/ws/session?token=${encodeURIComponent(token)}`);
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });

  const wsClosePromise = new Promise((resolve) => {
    ws.once('close', (code) => resolve(code));
  });

  const revokeRes = await fetch(`${baseUrl}/api/session/revoke`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ all: false }),
  });
  assert.equal(revokeRes.status, 200);
  const revData = await revokeRes.json();
  assert.equal(revData.revoked, 1);

  const closedCode = await wsClosePromise;
  assert.equal(closedCode, 4001);

  // Revoked token immediately gets 401
  const postRevoke = await fetch(`${baseUrl}/api/screen-context`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(postRevoke.status, 401);

  // 6. Short-TTL token expiration check (with 400ms TTL instance)
  const shortSrv = new MobileServer({ tokenTtlMs: 250 });
  const shortStatus = await shortSrv.start(0, false);
  t.after(async () => {
    await shortSrv.stop();
  });
  const bootRes = await fetch(`http://127.0.0.1:${shortStatus.port}/api/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'usb_bootstrap' }),
  });
  const bootData = await bootRes.json();
  assert.equal(bootData.success, true);
  await new Promise((r) => setTimeout(r, 320));
  const expiredRes = await fetch(`http://127.0.0.1:${shortStatus.port}/api/session`, {
    headers: { Authorization: `Bearer ${bootData.token}` },
  });
  assert.equal(expiredRes.status, 401);

  // 7. Sanitizer scrubs leaked secrets
  const scrubbed = sanitizeSecrets('Error Bearer gsk_abcdef1234567890xyz and AIzaSyAbcDefGhiJklMnoPqr12345');
  assert.equal(scrubbed.includes('abcdef1234567890xyz'), false);
  assert.equal(scrubbed.includes('AbcDefGhiJklMnoPqr12345'), false);
  const m = maskSettings({ groqApiKey: 'gsk_1234567890abcd' });
  assert.equal(m.groqApiKey, 'gsk_••••abcd');

  console.log('[SecurityTest] All 7 penetration & hygiene assertions passed cleanly.');
});
