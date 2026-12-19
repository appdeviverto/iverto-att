// End-to-end: kiosk attendance (src/kiosk). Module toggle, admin-only management, pairing,
// signed requests (tamper, replay, clock skew), offline bulk sync with idempotent retries and
// per-event rejections, admin-gated face enrolment, offline unlock code, revoke, and the M50
// paths staying blind to kiosks.
// LOCAL ONLY: run after `node test/restart-stack.mjs && node test/seed-demo.mjs`.
import { execSync } from 'node:child_process';
import { createHash, createHmac, generateKeyPairSync, randomUUID, sign } from 'node:crypto';

const API = 'http://127.0.0.1:8040/v1';
const MOCK = 'http://127.0.0.1:54321';
const PASSWORD = 'Acme-Demo-2026!'; // seed-demo.mjs DEMO_PASSWORD
let failures = 0;
const ok = (cond, msg, extra) => {
  if (cond) console.log(`  ✓ ${msg}`);
  else {
    failures++;
    console.log(`  ✗ ${msg}`, extra !== undefined ? JSON.stringify(extra).slice(0, 800) : '');
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const parse = async (res) => {
  const text = await res.text();
  try { return { status: res.status, body: JSON.parse(text) }; } catch { return { status: res.status, body: text }; }
};
const call = async (token, method, path, body) =>
  parse(await fetch(API + path, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
async function login(email) {
  const r = await fetch(`${MOCK}/auth/v1/token?grant_type=password`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: PASSWORD }) });
  const j = await r.json();
  if (!j.access_token) throw new Error(`login failed for ${email}`);
  return j.access_token;
}
const sql = (q) => execSync('docker exec -i att-pg psql -U postgres -tA -F"|"', { input: q }).toString().trim();

// What the Android app does (doc: Authentication).
const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const spki = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
let deviceId = '';
async function kiosk(method, path, body, { tsOffset = 0, nonce = randomUUID(), tamper = false, headers = {} } = {}) {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const ts = String(Math.floor(Date.now() / 1000) + tsOffset);
  const toSign = `${method}\n/v1${path}\n${ts}\n${nonce}\n${createHash('sha256').update(raw).digest('hex')}`;
  const signature = sign('sha256', Buffer.from(toSign), privateKey).toString('base64');
  const res = await fetch(API + path, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      authorization: `Kiosk ${deviceId}`, 'kiosk-timestamp': ts, 'kiosk-nonce': nonce, 'kiosk-signature': signature, ...headers,
    },
    body: body === undefined ? undefined : tamper ? raw.replace('}', ',"x":1}') : raw,
  });
  return parse(res);
}
const totp = (secret, at = Date.now()) => {
  const c = Buffer.alloc(8);
  c.writeBigUInt64BE(BigInt(Math.floor(at / 60_000)));
  const h = createHmac('sha256', secret).update(c).digest();
  return String((h.readUInt32BE(h[h.length - 1] & 0x0f) & 0x7fffffff) % 1e8).padStart(8, '0');
};

try {
  const platform = await login('ops@iverto.test');
  const admin = await login('asha@acme.test');
  const hr = await login('hema@acme.test');
  const tenantId = sql("SELECT id FROM tenants WHERE slug = 'acme'");
  ok(!!tenantId, 'demo tenant found');
  const punchesBefore = sql("SELECT count(*) FROM punches WHERE source <> 'KIOSK'");

  console.log('1. Module off: kiosk management refused');
  // Re-runnable: start from the module off, as a tenant that never had it.
  let r = await call(platform, 'PATCH', `/platform/tenants/${tenantId}/features`, { kiosk: false });
  r = await call(admin, 'GET', '/kiosk-devices');
  ok(r.status === 403 && r.body.code === 'FEATURE_DISABLED', 'admin gets FEATURE_DISABLED before the superadmin switches it on', r);
  r = await call(platform, 'PATCH', `/platform/tenants/${tenantId}/features`, { kiosk: true });
  ok(r.status === 200, 'superadmin switches Kiosk attendance on', r);
  const features = JSON.parse(sql(`SELECT settings->'features' FROM tenants WHERE id = '${tenantId}'`));
  ok(features.hr === true && features.payroll === true && features.kiosk === true, 'HR and payroll untouched by the kiosk switch', features);

  console.log('2. Only org admins manage kiosks');
  r = await call(hr, 'GET', '/kiosk-devices');
  ok(r.status === 403 && r.body.code === 'FORBIDDEN', 'HR is refused', r);
  const sites = (await call(admin, 'GET', '/sites')).body;
  const hq = sites.find((s) => s.name.includes('Head')) ?? sites[0];
  r = await call(admin, 'POST', '/kiosk-devices', { siteId: hq.id, name: 'Reception tablet', gateName: 'Main door', direction: 'BOTH' });
  ok(r.status === 201 && r.body.id, 'admin creates a kiosk', r);
  const kioskId = r.body.id;
  r = await call(admin, 'GET', '/terminals');
  ok(r.status === 200 && !r.body.some((t) => t.id === kioskId), 'the M50 terminals list does not show the kiosk');
  r = await call(admin, 'GET', `/terminals/${kioskId}/users`);
  ok(r.status === 404, 'M50 terminal routes treat the kiosk as not found', r);

  console.log('3. Pairing');
  r = await call(admin, 'POST', `/kiosk-devices/${kioskId}/pairing-code`);
  ok(r.status === 201 && /^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(r.body.code), 'admin gets a one-time code', r);
  const code = r.body.code;
  const pair = (body) => fetch(`${API}/kiosk/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(parse);
  r = await pair({ code: 'AAAA-BBBB', publicKey: spki });
  ok(r.status === 400 && r.body.code === 'PAIRING_CODE_INVALID', 'a wrong code is refused', r);
  r = await pair({ code: code.toLowerCase().replace('-', ''), publicKey: 'bm90IGEga2V5' });
  ok(r.status === 400 && r.body.code === 'BAD_PUBLIC_KEY', 'a non-P-256 key is refused (and does not burn the code)', r);
  r = await pair({ code: code.toLowerCase().replace('-', ''), publicKey: spki, info: { model: 'Test Tab', osVersion: '14', appVersion: '1.0.0' } });
  ok(r.status === 201 && r.body.deviceId === kioskId && r.body.unlockSecret && r.body.nextSeq === 1, 'pairing succeeds (case and dash ignored)', r);
  deviceId = r.body.deviceId;
  const unlockSecret = Buffer.from(r.body.unlockSecret, 'base64');
  r = await pair({ code, publicKey: spki });
  ok(r.status === 400 && r.body.code === 'PAIRING_CODE_INVALID', 'the code works only once', r);
  r = await call(admin, 'POST', `/kiosk-devices/${kioskId}/pairing-code`, {});
  ok(r.status === 409 && r.body.code === 'KIOSK_PAIRED', 'a new code for a paired kiosk needs replace: true (a stale screen cannot unpair it)', r);
  r = await call(admin, 'GET', '/kiosk-devices');
  ok(r.body.find((k) => k.id === kioskId)?.paired === true, 'the list shows it paired, and still paired after the refused request');

  console.log('4. Signed requests');
  r = await kiosk('GET', '/kiosk/config');
  ok(r.status === 200 && r.body.site.id === hq.id && r.body.serverTime && r.body.unlockSecret === undefined, 'signed config works and never repeats the unlock secret', r);
  r = await fetch(`${API}/kiosk/config`, { headers: { authorization: `Kiosk ${deviceId}` } }).then(parse);
  ok(r.status === 401, 'unsigned request refused', r);
  r = await kiosk('POST', '/kiosk/punches', { events: [] }, { tamper: true });
  ok(r.status === 401 && r.body.code === 'KIOSK_UNAUTHORIZED', 'a changed body breaks the signature', r);
  const nonce = randomUUID();
  await kiosk('GET', '/kiosk/config', undefined, { nonce });
  r = await kiosk('GET', '/kiosk/config', undefined, { nonce });
  ok(r.status === 401 && r.body.code === 'SIGNATURE_REPLAYED', 'a reused nonce is refused', r);
  r = await kiosk('GET', '/kiosk/config', undefined, { tsOffset: -900 });
  ok(r.status === 401 && r.body.code === 'CLOCK_SKEW' && r.body.details?.serverTime, 'a 15-minute-slow clock gets CLOCK_SKEW with the server time', r);
  r = await call(admin, 'GET', '/kiosk/config');
  ok(r.status === 401, 'a user session cannot call kiosk routes', r);

  console.log('5. Roster is the kiosk site only');
  r = await kiosk('GET', '/kiosk/employees');
  const roster = r.body.data ?? [];
  const otherSite = sql(`SELECT id FROM employees WHERE tenant_id = '${tenantId}' AND site_id <> '${hq.id}' LIMIT 1`);
  ok(r.status === 200 && roster.length > 0 && !roster.some((e) => e.id === otherSite), `roster has ${roster.length} HQ employees and nobody from other sites`, r.body);
  ok(roster.every((e) => Object.keys(e).sort().join() === 'biometricConsent,employeeCode,fullName,id'), 'roster exposes names and codes only');

  console.log('6. Offline bulk sync');
  // As if the tablet was paired two days ago and has been offline since.
  const pairedAt = sql(`SELECT kiosk_paired_at FROM devices WHERE id = '${deviceId}'`);
  sql(`UPDATE devices SET kiosk_paired_at = now() - interval '2 days' WHERE id = '${deviceId}'`);
  const emp = roster[0].id;
  const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
  const batch = { events: [
    { seq: 1, employeeId: emp, at: iso(30 * 3600_000), method: 'FACE_LIVENESS' },
    { seq: 2, employeeId: emp, at: iso(22 * 3600_000), method: 'FACE' },
    { seq: 3, employeeId: otherSite, at: iso(3600_000), method: 'FACE' },
    { seq: 4, employeeId: emp, at: iso(-3600_000), method: 'FACE' },
    { seq: 5, employeeId: emp, at: iso(9 * 86400_000), method: 'FACE' },
    { seq: 6, employeeId: emp, at: iso(3 * 86400_000), method: 'FACE' },
  ] };
  r = await kiosk('POST', '/kiosk/punches', batch);
  const verdict = (s) => r.body.results?.find((x) => x.seq === s);
  ok(r.status === 201 && verdict(1)?.status === 'ACCEPTED' && verdict(2)?.status === 'ACCEPTED', 'yesterday’s offline punches accepted', r.body);
  ok(verdict(3)?.code === 'UNKNOWN_EMPLOYEE', 'another site’s employee rejected', verdict(3));
  ok(verdict(4)?.code === 'FUTURE_TIME', 'a future punch rejected', verdict(4));
  ok(verdict(5)?.code === 'TOO_OLD', 'a 9-day-old punch rejected', verdict(5));
  ok(verdict(6)?.code === 'BEFORE_PAIRING', 'a punch from before pairing rejected', verdict(6));
  r = await kiosk('POST', '/kiosk/punches', batch);
  ok(verdict(1)?.status === 'DUPLICATE' && verdict(2)?.status === 'DUPLICATE', 'the retried batch is idempotent', r.body);
  const stored = sql(`SELECT count(*), string_agg(DISTINCT verify_method, ',' ORDER BY verify_method), string_agg(DISTINCT direction, ',') FROM punches WHERE device_id = '${deviceId}'`).split('|');
  ok(stored[0] === '2' && stored[1] === 'FACE,FACE_LIVENESS' && stored[2] === 'unknown', 'exactly 2 KIOSK punches stored with their methods, direction from the gate', stored);
  ok(sql(`SELECT count(*) FROM audit_logs WHERE action = 'KIOSK_EVENTS_REJECTED' AND target_id = '${deviceId}'`) === '2', 'each batch with rejections is audited');
  await sleep(6000);
  // Every day holding a kiosk punch was recomputed after the upload and has a first in at or before it
  // (another source may have punched earlier that day).
  const stale = sql(`SELECT count(*) FROM punches p LEFT JOIN attendance_days a ON a.employee_id = p.employee_id AND a.work_date = p.work_date
    WHERE p.device_id = '${deviceId}' AND (a.id IS NULL OR a.updated_at < p.received_at OR a.first_in IS NULL OR a.first_in > p.punched_at)`);
  ok(stale === '0', 'the attendance engine recomputed the day from the offline punches', stale);
  r = await kiosk('GET', '/kiosk/config');
  ok(r.body.nextSeq === 3, 'nextSeq continues after the highest stored seq', r.body.nextSeq);
  r = await call(admin, 'GET', `/punches?deviceId=${deviceId}&source=KIOSK`);
  ok(r.status === 200 && r.body.data.length === 2, 'daily logs filter by the KIOSK source', r.body);

  console.log('7. Face enrolment needs an org admin');
  const consented = roster.find((e) => e.biometricConsent) ?? null;
  const target = consented?.id ?? emp;
  if (!consented) sql(`UPDATE employees SET biometric_consent_at = now() WHERE id = '${target}'`);
  const noConsent = roster.find((e) => !e.biometricConsent && e.id !== target);
  const faceAudits = () => Number(sql(`SELECT count(*) FROM audit_logs WHERE action IN ('KIOSK_FACE_ENROLLED','KIOSK_FACE_DELETED') AND target_id = '${target}'`));
  const auditsBefore = faceAudits();
  const face = { model: 'mfn-v2', template: Buffer.from('embedding-bytes').toString('base64') };
  r = await kiosk('PUT', `/kiosk/faces/${target}`, face);
  ok(r.status === 403 && r.body.code === 'ENROLLMENT_LOCKED', 'no admin, no window: refused', r);
  r = await kiosk('PUT', `/kiosk/faces/${target}`, face, { headers: { 'kiosk-admin-token': hr } });
  ok(r.status === 403 && r.body.code === 'ADMIN_REQUIRED', 'an HR session is not enough', r);
  r = await kiosk('PUT', `/kiosk/faces/${target}`, face, { headers: { 'kiosk-admin-token': 'junk' } });
  ok(r.status === 401 && r.body.code === 'ADMIN_TOKEN_INVALID', 'a junk admin token is refused', r);
  r = await kiosk('PUT', `/kiosk/faces/${target}`, face, { headers: { 'kiosk-admin-token': admin } });
  ok(r.status === 200 && r.body.sha256, 'an org admin signed in on the kiosk enrols the face', r);
  if (noConsent) {
    r = await kiosk('PUT', `/kiosk/faces/${noConsent.id}`, face, { headers: { 'kiosk-admin-token': admin } });
    ok(r.status === 409 && r.body.code === 'NO_BIOMETRIC_CONSENT', 'no biometric consent, no face', r);
  }
  r = await kiosk('GET', '/kiosk/faces?model=mfn-v2');
  ok(r.status === 200 && r.body.manifest.some((m) => m.employeeId === target) && r.body.templates[0]?.template === face.template, 'other kiosks get it from /faces', r.body);
  r = await kiosk('GET', `/kiosk/faces?model=mfn-v2&updatedSince=${encodeURIComponent(r.body.serverTime)}`);
  ok(r.body.manifest.length === 1 && r.body.templates.length === 0, 'updatedSince sends the manifest but no unchanged templates', r.body);
  r = await call(admin, 'POST', `/kiosk-devices/${kioskId}/enrollment-window`, { minutes: 15 });
  ok(r.status === 201 && r.body.enrollUntil, 'admin opens a 15-minute enrolment window on the web', r);
  r = await kiosk('DELETE', `/kiosk/faces/${target}?model=mfn-v2`);
  ok(r.status === 200, 'inside the window the kiosk changes faces without an admin present', r);
  await call(admin, 'POST', `/kiosk-devices/${kioskId}/enrollment-window`, { minutes: 0 });
  r = await kiosk('PUT', `/kiosk/faces/${target}`, face);
  ok(r.status === 403 && r.body.code === 'ENROLLMENT_LOCKED', 'closing the window locks it again', r);
  ok(faceAudits() - auditsBefore === 2, 'face changes are audited');

  console.log('8. Offline unlock code');
  // The unlock secret is derived from the pairing time; put back the real one step 6 moved.
  sql(`UPDATE devices SET kiosk_paired_at = '${pairedAt}' WHERE id = '${deviceId}'`);
  r = await call(admin, 'POST', `/kiosk-devices/${kioskId}/unlock-code`);
  ok(r.status === 201 && [totp(unlockSecret), totp(unlockSecret, Date.now() - 60_000)].includes(r.body.code), 'the web code matches what the device computes offline from unlockSecret', r.body);

  console.log('9. Module off, then revoke');
  await call(platform, 'PATCH', `/platform/tenants/${tenantId}/features`, { kiosk: false });
  r = await kiosk('GET', '/kiosk/config');
  ok(r.status === 403 && r.body.code === 'FEATURE_DISABLED', 'module off: the kiosk is refused', r);
  ok(sql(`SELECT count(*) FROM punches WHERE device_id = '${deviceId}'`) === '2', 'module off deleted nothing');
  await call(platform, 'PATCH', `/platform/tenants/${tenantId}/features`, { kiosk: true });
  r = await kiosk('GET', '/kiosk/config');
  ok(r.status === 200, 'module back on: the kiosk works again', r);
  r = await call(admin, 'DELETE', `/kiosk-devices/${kioskId}`);
  ok(r.status === 409 && r.body.code === 'DEVICE_HAS_HISTORY', 'a kiosk with punches cannot be deleted', r);
  r = await call(admin, 'POST', `/kiosk-devices/${kioskId}/revoke`);
  ok(r.status === 201, 'admin unpairs the kiosk', r);
  r = await kiosk('POST', '/kiosk/punches', { events: [{ seq: 9, employeeId: emp, at: iso(60_000), method: 'FACE' }] });
  ok(r.status === 401 && r.body.code === 'KIOSK_REVOKED', 'the unpaired kiosk can no longer push punches', r);

  ok(sql("SELECT count(*) FROM punches WHERE source <> 'KIOSK'") === punchesBefore, 'no existing punch was touched');
} catch (err) {
  failures++;
  console.error(err);
}
console.log(failures ? `\n${failures} check(s) failed` : '\nAll kiosk checks passed');
process.exit(failures ? 1 : 0);
