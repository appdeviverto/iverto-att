import { generateKeyPairSync, sign } from 'crypto';
import { checkEvent, checkKioskSignature, kioskSigningPayload, MAX_OFFLINE_DAYS, newPairingCode, normalizePairingCode, parseKioskKey, unlockCode } from './kiosk';

describe('kiosk request signatures', () => {
  // What the Android app does: a P-256 Keystore key, SHA256withECDSA, DER signature, SPKI public key.
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const now = 1_766_000_000_000;
  const ts = String(now / 1000);
  const nonce = 'n0nce-0123456789abcdef';
  const body = '{"events":[]}';
  const signed = (method = 'POST', path = '/v1/kiosk/punches', b = body, t = ts) =>
    sign('sha256', Buffer.from(kioskSigningPayload(method, path, t, nonce, b)), privateKey).toString('base64');
  const check = (over: Partial<Parameters<typeof checkKioskSignature>[1]> = {}) =>
    checkKioskSignature(spki, { method: 'POST', path: '/v1/kiosk/punches', timestamp: ts, nonce, signature: signed(), body: Buffer.from(body), ...over }, now);

  it('accepts a correct signature', () => expect(check()).toBeNull());
  it('accepts a GET with no body', () =>
    expect(checkKioskSignature(spki, { method: 'GET', path: '/v1/kiosk/config', timestamp: ts, nonce, signature: signed('GET', '/v1/kiosk/config', '') }, now)).toBeNull());
  it('refuses a changed body, path or method', () => {
    expect(check({ body: Buffer.from('{"events":[{}]}') })).toBe('INVALID');
    expect(check({ path: '/v1/kiosk/faces/x' })).toBe('INVALID');
    expect(check({ method: 'PUT' })).toBe('INVALID');
  });
  it('refuses a swapped nonce (it is inside the signature, so replay protection cannot be dodged)', () =>
    expect(check({ nonce: 'another-nonce-0123456' })).toBe('INVALID'));
  it('reports clock skew separately so the app can correct its offset', () => {
    const late = String(now / 1000 - 301);
    expect(check({ timestamp: late, signature: signed('POST', '/v1/kiosk/punches', body, late) })).toBe('CLOCK_SKEW');
  });
  it('refuses missing headers, junk and other key types', () => {
    expect(check({ signature: undefined })).toBe('MISSING');
    expect(check({ nonce: 'short' })).toBe('INVALID');
    expect(check({ signature: 'bm90IGEgc2lnbmF0dXJl' })).toBe('INVALID');
    const ed = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    expect(parseKioskKey(ed)).toBeNull();
    expect(parseKioskKey('garbage')).toBeNull();
    expect(parseKioskKey(spki)).not.toBeNull();
  });
});

describe('kiosk unlock code', () => {
  // RFC 6238 appendix B, SHA-256 key, 30-second step, 8 digits.
  const rfcKey = Buffer.from('12345678901234567890123456789012');
  it('matches the RFC 6238 SHA-256 test vectors', () => {
    expect(unlockCode(rfcKey, 59_000, 30)).toBe('46119246');
    expect(unlockCode(rfcKey, 1_111_111_109_000, 30)).toBe('68084774');
    expect(unlockCode(rfcKey, 20_000_000_000_000, 30)).toBe('77737706');
  });
  it('changes every 60 s by default', () => expect(unlockCode(rfcKey, 0)).not.toBe(unlockCode(rfcKey, 60_000)));
});

describe('kiosk pairing codes', () => {
  it('are 8 unambiguous characters and survive the dash and lower case', () => {
    const code = newPairingCode();
    expect(code).toMatch(/^[A-HJKMNP-Z2-9]{8}$/);
    expect(normalizePairingCode(` ${code.slice(0, 4).toLowerCase()}-${code.slice(4)} `)).toBe(code);
  });
});

describe('kiosk event checks', () => {
  const now = Date.parse('2026-12-18T06:00:00Z');
  const pairedAt = new Date('2026-12-01T00:00:00Z');
  const employee = { joinedOn: new Date('2026-01-01'), exitOn: null };
  const at = (iso: string, over = {}) => checkEvent(new Date(iso), { now, pairedAt, localDate: iso.slice(0, 10), employee, ...over });

  it('accepts a punch from earlier today and from days ago (offline sync)', () => {
    expect(at('2026-12-18T03:30:00Z')).toBeNull();
    expect(at('2026-12-12T03:30:00Z')).toBeNull();
  });
  it('refuses someone not on this kiosk’s roster', () => expect(at('2026-12-18T03:30:00Z', { employee: undefined })).toBe('UNKNOWN_EMPLOYEE'));
  it('refuses the future beyond 5 minutes of clock slack', () => {
    expect(at('2026-12-18T06:04:00Z')).toBeNull();
    expect(at('2026-12-18T06:06:00Z')).toBe('FUTURE_TIME');
  });
  it(`refuses anything older than ${MAX_OFFLINE_DAYS} days`, () => expect(at('2026-12-10T05:59:00Z')).toBe('TOO_OLD'));
  it('refuses punches from before the device was paired', () =>
    expect(at('2026-12-15T03:00:00Z', { pairedAt: new Date('2026-12-16T00:00:00Z') })).toBe('BEFORE_PAIRING'));
  it('refuses days outside employment', () => {
    expect(at('2026-12-18T03:30:00Z', { employee: { joinedOn: new Date('2026-12-19'), exitOn: null } })).toBe('OUTSIDE_EMPLOYMENT');
    expect(at('2026-12-18T03:30:00Z', { employee: { joinedOn: new Date('2026-01-01'), exitOn: new Date('2026-12-17') } })).toBe('OUTSIDE_EMPLOYMENT');
    expect(at('2026-12-17T03:30:00Z', { employee: { joinedOn: new Date('2026-01-01'), exitOn: new Date('2026-12-17') } })).toBeNull();
  });
});
