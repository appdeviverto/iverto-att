import { Body, CanActivate, Controller, createParamDecorator, Delete, ExecutionContext, Get, Injectable, Module, Param, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Device, Employee, Prisma, Site } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsBase64,
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { createHash, createHmac, createPublicKey, KeyObject, randomInt, randomUUID, verify } from 'crypto';
import { AuditableActionService } from '../audit/audit.service';
import { actorOf, AuditActor, AuthUser, CurrentUser, Public, Roles } from '../auth/auth.types';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AppError } from '../common/errors';
import { RequireFeature, tenantState } from '../common/features';
import { PrismaService } from '../common/prisma.service';
import { RedisService } from '../common/redis.service';
import { runAsSystem } from '../common/rls';
import { addDays, localYmd, Ymd, ymdOf } from '../common/time';
import { assertPayrollOpen } from '../payroll/lock';
import { assertPepperConfigured, derivedKey } from '../public-api/keys';
import { PunchesModule, PunchesService } from '../punches/punches';
import { DIRECTIONS, KIOSK_TYPE } from '../terminals/dto/terminal.dto';

/**
 * Kiosk attendance: a shared office phone/tablet matches faces on-device and sends only
 * (employee, time, method). Docs: "Iverto Attend: Kiosk face attendance, Android integration spec".
 *
 * The device is the least-trusted writer of attendance there is (a phone on a desk), so:
 *  - it authenticates by signing every request with a non-exportable Android Keystore key;
 *    a copied database or token is useless without the phone;
 *  - it can only add punches (never edit or delete), only for employees of its own site,
 *    only within MAX_OFFLINE_DAYS, never in the future, never before it was paired, never
 *    into a locked pay period;
 *  - it cannot change employees or settings at all, and changes faces only while an org admin
 *    is signed in on it (2FA session) or inside an enrolment window an admin opened on the web.
 */

export const MAX_OFFLINE_DAYS = 7;
export const MAX_EVENTS = 500;
const PAIRING_TTL_MS = 15 * 60_000;
const SIGNATURE_SKEW_S = 300;
const FUTURE_SKEW_MS = 5 * 60_000;
const MAX_ENROLL_MINUTES = 240;
const VERIFY_METHODS = ['FACE', 'FACE_LIVENESS'] as const;
/** terminal_face_templates.vendor for a kiosk model: one template per employee per recognition model. */
const vendorOf = (model: string) => `kiosk:${model}`;

// ── Pure helpers (kiosk.spec.ts) ─────────────────────────────────────────────

const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');

/** What the device signs: method, path from /v1 with its query string, timestamp, nonce, body hash. */
export const kioskSigningPayload = (method: string, path: string, timestamp: string, nonce: string, body: Buffer | string | undefined) =>
  `${method.toUpperCase()}\n${path}\n${timestamp}\n${nonce}\n${sha256(body ?? '')}`;

/** A P-256 public key as base64 X.509 SubjectPublicKeyInfo (Android `PublicKey.getEncoded()`); null otherwise. */
export function parseKioskKey(b64: string): KeyObject | null {
  try {
    const key = createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' });
    return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1' ? key : null;
  } catch {
    return null;
  }
}

export type SignatureProblem = 'MISSING' | 'CLOCK_SKEW' | 'INVALID';

/** SHA256withECDSA (DER) over kioskSigningPayload. null when valid. */
export function checkKioskSignature(
  publicKey: string,
  req: { method: string; path: string; timestamp?: string; nonce?: string; signature?: string; body?: Buffer | string },
  now = Date.now(),
): SignatureProblem | null {
  if (!req.timestamp || !req.nonce || !req.signature) return 'MISSING';
  if (!/^\d{1,12}$/.test(req.timestamp) || !/^[A-Za-z0-9_-]{16,64}$/.test(req.nonce)) return 'INVALID';
  if (Math.abs(now / 1000 - Number(req.timestamp)) > SIGNATURE_SKEW_S) return 'CLOCK_SKEW';
  const key = parseKioskKey(publicKey);
  if (!key) return 'INVALID';
  try {
    const payload = Buffer.from(kioskSigningPayload(req.method, req.path, req.timestamp, req.nonce, req.body));
    return verify('sha256', payload, key, Buffer.from(req.signature, 'base64')) ? null : 'INVALID';
  } catch {
    return 'INVALID';
  }
}

/** RFC 6238 TOTP with HMAC-SHA256, 8 digits. The device checks it offline to open its local admin menu. */
export function unlockCode(secret: Buffer, at = Date.now(), stepSeconds = 60): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / stepSeconds)));
  const h = createHmac('sha256', secret).update(counter).digest();
  const o = h[h.length - 1] & 0x0f;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 100_000_000).padStart(8, '0');
}

/**
 * Per pairing, derived rather than stored: re-pairing changes kioskPairedAt and so the secret.
 * ponytail: tied to the current API_KEY_PEPPER version; rotating the pepper means re-pairing kiosks.
 */
const unlockSecret = (d: Pick<Device, 'id' | 'kioskPairedAt'>) =>
  createHmac('sha256', derivedKey('kiosk-unlock')).update(`${d.id}.${d.kioskPairedAt!.getTime()}`).digest();

const PAIRING_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
export const newPairingCode = () => Array.from({ length: 8 }, () => PAIRING_ALPHABET[randomInt(PAIRING_ALPHABET.length)]).join('');
export const normalizePairingCode = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');

export type EventProblem = 'UNKNOWN_EMPLOYEE' | 'FUTURE_TIME' | 'TOO_OLD' | 'BEFORE_PAIRING' | 'OUTSIDE_EMPLOYMENT';

/** The checks that need no database. `employee` = the employee if they belong to the kiosk's site. */
export function checkEvent(
  at: Date,
  ctx: { now: number; pairedAt: Date; localDate: Ymd; employee?: Pick<Employee, 'joinedOn' | 'exitOn'> },
): EventProblem | null {
  if (!ctx.employee) return 'UNKNOWN_EMPLOYEE';
  const t = at.getTime();
  if (t > ctx.now + FUTURE_SKEW_MS) return 'FUTURE_TIME';
  if (t < ctx.now - MAX_OFFLINE_DAYS * 86_400_000) return 'TOO_OLD';
  if (t < ctx.pairedAt.getTime() - FUTURE_SKEW_MS) return 'BEFORE_PAIRING';
  if (ctx.localDate < ymdOf(ctx.employee.joinedOn) || (ctx.employee.exitOn && ctx.localDate > ymdOf(ctx.employee.exitOn))) return 'OUTSIDE_EMPLOYMENT';
  return null;
}

// ── DTOs ─────────────────────────────────────────────────────────────────────

class KioskInfoDto {
  @IsOptional() @IsString() @MaxLength(80) model?: string;
  @IsOptional() @IsString() @MaxLength(40) osVersion?: string;
  @IsOptional() @IsString() @MaxLength(40) appVersion?: string;
}

export class PairDto {
  @IsString() @MinLength(8) @MaxLength(16) code: string;
  @IsString() @MaxLength(400) publicKey: string;
  @IsOptional() @ValidateNested() @Type(() => KioskInfoDto) info?: KioskInfoDto;
}

class KioskEventDto {
  /** Per-device sequence number, strictly increasing, never reused: the idempotency key. */
  @IsInt() @Min(1) @Max(2_147_483_647) seq: number;
  @IsString() @MaxLength(64) employeeId: string;
  @IsISO8601({ strict: true }) at: string;
  @IsIn(VERIFY_METHODS) method: (typeof VERIFY_METHODS)[number];
}

export class KioskPunchesDto {
  @IsArray() @ArrayNotEmpty() @ArrayMaxSize(MAX_EVENTS) @ValidateNested({ each: true }) @Type(() => KioskEventDto) events: KioskEventDto[];
}

const MODEL_RE = /^[A-Za-z0-9._-]{1,40}$/;

class FacesQuery {
  @Matches(MODEL_RE) model: string;
  /** Only send templates changed after this; the manifest is always complete. */
  @IsOptional() @IsISO8601() updatedSince?: string;
}

class FaceDto {
  @Matches(MODEL_RE) model: string;
  /** The model's face embedding, base64. Never a photo. */
  @IsBase64() @MaxLength(65_536) template: string;
}

class ModelQuery {
  @Matches(MODEL_RE) model: string;
}

export class CreateKioskDto {
  @IsString() siteId: string;
  @IsOptional() @IsString() @MaxLength(120) name?: string;
  @IsString() @MinLength(1) @MaxLength(80) gateName: string;
  @IsIn(DIRECTIONS) direction: (typeof DIRECTIONS)[number];
}

export class UpdateKioskDto {
  @IsOptional() @IsString() siteId?: string;
  @IsOptional() @IsString() @MaxLength(120) name?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(80) gateName?: string;
  @IsOptional() @IsIn(DIRECTIONS) direction?: (typeof DIRECTIONS)[number];
}

export class PairingCodeDto {
  /** Required to issue a code for a kiosk that is paired: it unpairs that phone. */
  @IsOptional() @IsBoolean() replace?: boolean;
}

export class EnrollmentWindowDto {
  /** 0 closes the window. */
  @IsInt() @Min(0) @Max(MAX_ENROLL_MINUTES) minutes: number;
}

// ── Device authentication ────────────────────────────────────────────────────

type KioskDevice = Device & { site: Site };
interface KioskRequest {
  kiosk: KioskDevice;
  headers: Record<string, string | undefined>;
}

/** The caller a kiosk acts as: its tenant, its site only, no role anywhere else (auth.types.ts). */
const kioskPrincipal = (d: Device): AuthUser => ({
  sub: `kiosk:${d.id}`,
  email: '',
  tenantId: d.tenantId,
  role: 'KIOSK',
  employeeId: null,
  siteIds: [d.siteId],
  isSuperAdmin: false,
  mustChangePassword: false,
});

const CurrentKiosk = createParamDecorator((_: unknown, ctx: ExecutionContext): KioskDevice => ctx.switchToHttp().getRequest().kiosk);

const deviceActor = (d: Device): AuditActor => ({ type: 'device', deviceId: d.id });

/**
 * `Authorization: Kiosk <deviceId>` + Kiosk-Timestamp, Kiosk-Nonce, Kiosk-Signature.
 * Fails closed: unknown device, unpaired/revoked, bad or replayed signature, suspended
 * tenant or kiosk module off all refuse before any handler runs.
 */
@Injectable()
export class KioskGuard implements CanActivate {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const h = req.headers as Record<string, string | undefined>;
    const auth = h.authorization ?? '';
    const deviceId = auth.startsWith('Kiosk ') ? auth.slice(6).trim() : '';
    if (!deviceId || deviceId.length > 64) throw new AppError(401, 'KIOSK_UNAUTHORIZED', 'Send Authorization: Kiosk <deviceId> with a signature');

    const device = await runAsSystem(() => this.prisma.device.findUnique({ where: { id: deviceId }, include: { site: true } }));
    if (!device || device.terminalType !== KIOSK_TYPE) throw new AppError(401, 'KIOSK_UNAUTHORIZED', 'This device is not a registered kiosk');
    if (!device.kioskPublicKey) throw new AppError(401, 'KIOSK_REVOKED', 'This kiosk is not paired; ask an org admin for a new pairing code');

    const problem = checkKioskSignature(device.kioskPublicKey, {
      method: req.method,
      path: req.url,
      timestamp: h['kiosk-timestamp'],
      nonce: h['kiosk-nonce'],
      signature: h['kiosk-signature'],
      body: req.rawBody,
    });
    if (problem === 'CLOCK_SKEW') {
      throw new AppError(401, 'CLOCK_SKEW', `Kiosk-Timestamp must be within ${SIGNATURE_SKEW_S} seconds of server time`, { serverTime: new Date().toISOString() });
    }
    if (problem) throw new AppError(401, 'KIOSK_UNAUTHORIZED', 'The request signature does not verify');
    // A nonce is good once (it is inside the signature, so it cannot be swapped on a captured request).
    const fresh = await this.redis.client.set(`kiosk:nonce:${device.id}:${h['kiosk-nonce']}`, '1', 'EX', SIGNATURE_SKEW_S * 2, 'NX');
    if (!fresh) throw new AppError(401, 'SIGNATURE_REPLAYED', 'This request was already received');

    const tenant = await tenantState(this.prisma, device.tenantId);
    if (tenant.status !== 'ACTIVE') throw new AppError(403, 'TENANT_SUSPENDED', 'This organisation is not active');
    if (!tenant.features.kiosk) throw new AppError(403, 'FEATURE_DISABLED', "Kiosk attendance isn't enabled for this organisation", { feature: 'kiosk' });

    req.kiosk = device;
    req.user = kioskPrincipal(device);
    void this.redis.client
      .set(`kiosk:seen:${device.id}`, '1', 'EX', 60, 'NX')
      .then((first) => (first ? runAsSystem(() => this.prisma.device.update({ where: { id: device.id }, data: { lastSeenAt: new Date() } })) : null))
      .catch(() => undefined);
    return true;
  }
}

// ── Service ──────────────────────────────────────────────────────────────────

const presentConfig = (d: KioskDevice, tenantName: string) => ({
  deviceId: d.id,
  device: { name: d.name, gateName: d.gateName, direction: d.direction },
  site: { id: d.site.id, name: d.site.name, timezone: d.site.timezone },
  organisation: tenantName,
  enrollUntil: d.kioskEnrollUntil && d.kioskEnrollUntil.getTime() > Date.now() ? d.kioskEnrollUntil : null,
  /** Continue numbering from here (after a re-pair the server remembers the highest seq it stored). */
  nextSeq: (d.lastLogId ?? 0) + 1,
  limits: { maxOfflineDays: MAX_OFFLINE_DAYS, maxEventsPerBatch: MAX_EVENTS },
  serverTime: new Date().toISOString(),
});

@Injectable()
export class KioskService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly punchStore: PunchesService,
    private readonly audit: AuditableActionService,
    private readonly jwt: JwtAuthGuard,
  ) {}

  // Device side

  /** One-time code + the device's Keystore public key → paired. Unauthenticated: the code is the credential. */
  async pair(dto: PairDto) {
    assertPepperConfigured();
    const hash = sha256(normalizePairingCode(dto.code));
    const invalid = () => new AppError(400, 'PAIRING_CODE_INVALID', 'This pairing code is wrong or has expired; ask an org admin for a new one');
    const device = await runAsSystem(() =>
      this.prisma.device.findFirst({ where: { kioskPairingHash: hash, terminalType: KIOSK_TYPE }, include: { site: true } }),
    );
    if (!device || !device.kioskPairingExpiresAt || device.kioskPairingExpiresAt.getTime() < Date.now()) throw invalid();
    if (!parseKioskKey(dto.publicKey)) throw new AppError(400, 'BAD_PUBLIC_KEY', 'publicKey must be a base64 X.509 P-256 public key');
    const tenant = await tenantState(this.prisma, device.tenantId);
    if (tenant.status !== 'ACTIVE') throw new AppError(403, 'TENANT_SUSPENDED', 'This organisation is not active');
    if (!tenant.features.kiosk) throw new AppError(403, 'FEATURE_DISABLED', "Kiosk attendance isn't enabled for this organisation", { feature: 'kiosk' });

    const pairedAt = new Date();
    const paired = await runAsSystem(() =>
      this.audit.run({
        action: 'KIOSK_PAIRED',
        targetType: 'Device',
        targetId: device.id,
        actor: deviceActor(device),
        tenantId: device.tenantId,
        siteId: device.siteId,
        payloadFrom: () => ({ info: dto.info ?? null, publicKeySha256: sha256(dto.publicKey) }),
        run: async (tx) => {
          // Conditional on the hash: two phones racing for one code, only one wins.
          const { count } = await tx.device.updateMany({
            where: { id: device.id, kioskPairingHash: hash },
            data: {
              kioskPublicKey: dto.publicKey,
              kioskPairedAt: pairedAt,
              kioskPairingHash: null,
              kioskPairingExpiresAt: null,
              kioskInfo: (dto.info ?? Prisma.JsonNull) as Prisma.InputJsonValue,
              status: 'registered',
            },
          });
          if (!count) throw invalid();
          return tx.tenant.findUniqueOrThrow({ where: { id: device.tenantId }, select: { name: true } });
        },
      }),
    );
    const fresh = { ...device, kioskPairedAt: pairedAt };
    return { ...presentConfig(fresh, paired.name), unlockSecret: unlockSecret(fresh).toString('base64') };
  }

  async config(d: KioskDevice) {
    const tenant = await this.prisma.tenant.findUniqueOrThrow({ where: { id: d.tenantId }, select: { name: true } });
    return presentConfig(d, tenant.name);
  }

  /** The kiosk's roster: active employees of its site, names and codes only. */
  async employees(d: KioskDevice) {
    const rows = await this.prisma.employee.findMany({
      where: { tenantId: d.tenantId, siteId: d.siteId, status: 'ACTIVE' },
      select: { id: true, employeeCode: true, fullName: true, biometricConsentAt: true },
      orderBy: { fullName: 'asc' },
    });
    return { data: rows.map(({ biometricConsentAt, ...e }) => ({ ...e, biometricConsent: Boolean(biometricConsentAt) })) };
  }

  /** Manifest of every stored face for the roster (so the device can drop the rest) + templates changed since. */
  async faces(d: KioskDevice, q: FacesQuery) {
    // Taken before the read: the device sends it back as updatedSince, so a write racing this read is resent, not missed.
    const serverTime = new Date().toISOString();
    const rows = await this.prisma.terminalFaceTemplate.findMany({
      where: {
        tenantId: d.tenantId,
        vendor: vendorOf(q.model),
        status: 'active',
        subjectType: 'EMPLOYEE',
        subjectId: { in: (await this.employees(d)).data.map((e) => e.id) },
      },
      select: { subjectId: true, template: true, templateSha256: true, updatedAt: true },
    });
    const since = q.updatedSince ? new Date(q.updatedSince).getTime() : -Infinity;
    return {
      manifest: rows.map((r) => ({ employeeId: r.subjectId, sha256: r.templateSha256, updatedAt: r.updatedAt })),
      templates: rows.filter((r) => r.updatedAt.getTime() > since).map((r) => ({ employeeId: r.subjectId, template: r.template, sha256: r.templateSha256 })),
      serverTime,
    };
  }

  /**
   * Face changes need an org admin: signed in on the kiosk right now (Kiosk-Admin-Token, a 2FA
   * session of an ADMIN of this tenant who may see this site), or an enrolment window they opened.
   */
  private async faceAuthority(req: KioskRequest): Promise<{ actor: AuditActor; via: 'admin' | 'window' }> {
    const d = req.kiosk;
    const token = req.headers['kiosk-admin-token'];
    if (token) {
      let admin: AuthUser;
      try {
        admin = await this.jwt.verify(token);
      } catch {
        throw new AppError(401, 'ADMIN_TOKEN_INVALID', 'The admin session has expired; sign in again on the kiosk');
      }
      if (admin.role !== 'ADMIN' || admin.tenantId !== d.tenantId || admin.aal !== 'aal2' || admin.mustChangePassword || (admin.siteIds.length && !admin.siteIds.includes(d.siteId))) {
        throw new AppError(403, 'ADMIN_REQUIRED', 'An org admin of this site, signed in with 2FA, has to approve face changes');
      }
      return { actor: { type: 'user', userId: admin.sub }, via: 'admin' };
    }
    if (d.kioskEnrollUntil && d.kioskEnrollUntil.getTime() > Date.now()) return { actor: deviceActor(d), via: 'window' };
    throw new AppError(403, 'ENROLLMENT_LOCKED', 'Face enrolment is locked; an org admin must sign in on the kiosk or open an enrolment window');
  }

  private async rosterEmployee(d: Device, employeeId: string) {
    const e = await this.prisma.employee.findFirst({ where: { id: employeeId, tenantId: d.tenantId, siteId: d.siteId, status: 'ACTIVE' } });
    if (!e) throw new AppError(404, 'EMPLOYEE_NOT_FOUND', 'No active employee with this id at this kiosk’s site');
    return e;
  }

  async putFace(req: KioskRequest, employeeId: string, dto: FaceDto) {
    const d = req.kiosk;
    const { actor, via } = await this.faceAuthority(req);
    const e = await this.rosterEmployee(d, employeeId);
    if (!e.biometricConsentAt) throw new AppError(409, 'NO_BIOMETRIC_CONSENT', 'Record biometric consent on the employee’s profile before enrolling a face');
    const templateSha256 = sha256(dto.template);
    const vendor = vendorOf(dto.model);
    await this.audit.run({
      action: 'KIOSK_FACE_ENROLLED',
      targetType: 'Employee',
      targetId: e.id,
      actor,
      tenantId: d.tenantId,
      siteId: d.siteId,
      payloadFrom: () => ({ deviceId: d.id, model: dto.model, templateSha256, via }),
      run: (tx) =>
        tx.terminalFaceTemplate.upsert({
          where: { subjectType_subjectId_vendor: { subjectType: 'EMPLOYEE', subjectId: e.id, vendor } },
          create: { tenantId: d.tenantId, subjectType: 'EMPLOYEE', subjectId: e.id, vendor, terminalType: KIOSK_TYPE, template: dto.template, templateSha256, sourceDeviceId: d.id },
          update: { template: dto.template, templateSha256, sourceDeviceId: d.id, status: 'active' },
        }),
    });
    return { employeeId: e.id, sha256: templateSha256 };
  }

  async deleteFace(req: KioskRequest, employeeId: string, model: string) {
    const d = req.kiosk;
    const { actor, via } = await this.faceAuthority(req);
    const e = await this.rosterEmployee(d, employeeId);
    await this.audit.run({
      action: 'KIOSK_FACE_DELETED',
      targetType: 'Employee',
      targetId: e.id,
      actor,
      tenantId: d.tenantId,
      siteId: d.siteId,
      payloadFrom: () => ({ deviceId: d.id, model, via }),
      run: (tx) => tx.terminalFaceTemplate.deleteMany({ where: { subjectType: 'EMPLOYEE', subjectId: e.id, vendor: vendorOf(model) } }),
    });
    return { deleted: true };
  }

  /**
   * Offline-captured punches, oldest first or in any order. Each event gets its own verdict;
   * ACCEPTED and DUPLICATE are done, REJECTED is final (the device drops it and logs it locally).
   * A whole-request error (401/403/429/5xx) means nothing was decided: retry the same batch.
   */
  async recordPunches(d: KioskDevice, dto: KioskPunchesDto) {
    const now = Date.now();
    const tz = d.site.timezone;
    const ids = [...new Set(dto.events.map((e) => e.employeeId))];
    const employees = new Map(
      (await this.prisma.employee.findMany({ where: { id: { in: ids }, tenantId: d.tenantId, siteId: d.siteId } })).map((e) => [e.id, e]),
    );
    const locked = new Map<Ymd, boolean>();
    const isLocked = async (local: Ymd) => {
      if (!locked.has(local)) {
        // A punch before the day boundary may belong to the previous day: check both (as manual punches do).
        const shut = await assertPayrollOpen(this.prisma, d.tenantId, addDays(local, -1), local).then(() => false, (err) => {
          if (err instanceof AppError && err.getStatus() === 409) return true;
          throw err;
        });
        locked.set(local, shut);
      }
      return locked.get(local)!;
    };
    const direction = d.direction === 'IN' ? 'in' : d.direction === 'OUT' ? 'out' : 'unknown';

    const results: { seq: number; status: 'ACCEPTED' | 'DUPLICATE' | 'REJECTED'; code?: string }[] = [];
    let maxSeq = d.lastLogId ?? 0;
    for (const ev of dto.events) {
      const at = new Date(ev.at);
      const employee = employees.get(ev.employeeId);
      const localDate = localYmd(at, tz);
      const problem = checkEvent(at, { now, pairedAt: d.kioskPairedAt!, localDate, employee }) ?? ((await isLocked(localDate)) ? 'PAYROLL_LOCKED' : null);
      if (problem) {
        results.push({ seq: ev.seq, status: 'REJECTED', code: problem });
        continue;
      }
      const punch = await this.punchStore.record(
        {
          tenantId: d.tenantId,
          siteId: d.siteId,
          employeeId: employee!.id,
          deviceId: d.id,
          deviceLogId: ev.seq,
          punchedAt: at,
          source: KIOSK_TYPE,
          direction,
          verifyMethod: ev.method,
          createdBy: `kiosk:${d.id}`,
        },
        employee,
      );
      results.push({ seq: ev.seq, status: punch ? 'ACCEPTED' : 'DUPLICATE' });
      maxSeq = Math.max(maxSeq, ev.seq);
    }

    if (maxSeq > (d.lastLogId ?? 0)) await this.prisma.device.update({ where: { id: d.id }, data: { lastLogId: maxSeq } });
    const rejected = results.filter((r) => r.status === 'REJECTED');
    if (rejected.length) {
      // Rejections are the signal of a misconfigured or tampered kiosk; leave a trail admins can see.
      await this.audit.log({
        tenantId: d.tenantId,
        siteId: d.siteId,
        actor: deviceActor(d),
        action: 'KIOSK_EVENTS_REJECTED',
        targetType: 'Device',
        targetId: d.id,
        payload: { count: rejected.length, of: results.length, sample: rejected.slice(0, 20) },
      });
    }
    return { results, serverTime: new Date().toISOString() };
  }

  // Admin side (web)

  private async own(user: AuthUser, id: string) {
    const d = await this.prisma.device.findFirst({
      where: { id, tenantId: user.tenantId, terminalType: KIOSK_TYPE, ...(user.siteIds.length ? { siteId: { in: user.siteIds } } : {}) },
    });
    if (!d) throw new AppError(404, 'DEVICE_NOT_FOUND', 'Kiosk not found');
    return d;
  }

  private async assertSite(user: AuthUser, siteId: string) {
    if ((user.siteIds.length && !user.siteIds.includes(siteId)) || !(await this.prisma.site.findFirst({ where: { id: siteId, tenantId: user.tenantId } }))) {
      throw new AppError(404, 'SITE_NOT_FOUND', 'Site not found');
    }
  }

  async list(user: AuthUser) {
    const rows = await this.prisma.device.findMany({
      where: { tenantId: user.tenantId, terminalType: KIOSK_TYPE, ...(user.siteIds.length ? { siteId: { in: user.siteIds } } : {}) },
      orderBy: [{ siteId: 'asc' }, { gateName: 'asc' }, { createdAt: 'asc' }],
    });
    const now = Date.now();
    return rows.map((d) => ({
      id: d.id,
      name: d.name,
      siteId: d.siteId,
      gateName: d.gateName,
      direction: d.direction,
      lastSeenAt: d.lastSeenAt,
      paired: Boolean(d.kioskPublicKey),
      pairedAt: d.kioskPublicKey ? d.kioskPairedAt : null,
      pairingExpiresAt: d.kioskPairingHash && d.kioskPairingExpiresAt && d.kioskPairingExpiresAt.getTime() > now ? d.kioskPairingExpiresAt : null,
      enrollUntil: d.kioskEnrollUntil && d.kioskEnrollUntil.getTime() > now ? d.kioskEnrollUntil : null,
      info: d.kioskInfo,
    }));
  }

  async create(user: AuthUser, dto: CreateKioskDto) {
    await this.assertSite(user, dto.siteId);
    return this.audit.run({
      action: 'KIOSK_CREATED',
      targetType: 'Device',
      actor: actorOf(user),
      tenantId: user.tenantId,
      siteId: dto.siteId,
      payloadFrom: () => ({ ...dto }),
      run: (tx) =>
        tx.device.create({
          // serial_no is unique and required; a kiosk has none, and this one can never match an M50's.
          data: { ...dto, tenantId: user.tenantId, serialNo: `KIOSK-${randomUUID()}`, terminalType: KIOSK_TYPE, status: 'provisioned' },
          select: { id: true },
        }),
    });
  }

  async update(user: AuthUser, id: string, dto: UpdateKioskDto) {
    await this.own(user, id);
    if (dto.siteId) await this.assertSite(user, dto.siteId);
    return this.audit.run({
      action: 'KIOSK_UPDATED',
      targetType: 'Device',
      targetId: id,
      actor: actorOf(user),
      tenantId: user.tenantId,
      payloadFrom: () => ({ ...dto }),
      run: (tx) => tx.device.update({ where: { id }, data: dto, select: { id: true } }),
    });
  }

  /** A kiosk that recorded punches is history; revoke it instead. */
  async remove(user: AuthUser, id: string) {
    await this.own(user, id);
    if (await this.prisma.punch.count({ where: { deviceId: id } })) {
      throw new AppError(409, 'DEVICE_HAS_HISTORY', 'This kiosk has recorded punches; unpair it instead of deleting it');
    }
    await this.audit.run({ action: 'KIOSK_DELETED', targetType: 'Device', targetId: id, actor: actorOf(user), tenantId: user.tenantId, run: (tx) => tx.device.delete({ where: { id } }) });
    return { deleted: true };
  }

  /**
   * A fresh one-time code. A paired phone stops working at once, so that takes an explicit
   * `replace`: a stale admin screen still showing "not paired" must not unpair a working kiosk.
   */
  async issuePairingCode(user: AuthUser, id: string, replace = false) {
    const d = await this.own(user, id);
    if (d.kioskPublicKey && !replace) {
      throw new AppError(409, 'KIOSK_PAIRED', 'This kiosk is paired to a phone; send replace: true to unpair it and issue a new code');
    }
    const code = newPairingCode();
    const expiresAt = new Date(Date.now() + PAIRING_TTL_MS);
    await this.audit.run({
      action: 'KIOSK_PAIRING_CODE_ISSUED',
      targetType: 'Device',
      targetId: id,
      actor: actorOf(user),
      tenantId: user.tenantId,
      payloadFrom: () => ({ expiresAt }),
      run: (tx) =>
        tx.device.update({
          where: { id },
          data: { kioskPairingHash: sha256(code), kioskPairingExpiresAt: expiresAt, kioskPublicKey: null, kioskEnrollUntil: null, status: 'provisioned' },
          select: { id: true },
        }),
    });
    return { code: `${code.slice(0, 4)}-${code.slice(4)}`, expiresAt };
  }

  /** Lost or stolen phone: it can no longer sync or sign anything. Its unsynced punches are lost with it. */
  async revoke(user: AuthUser, id: string) {
    await this.own(user, id);
    await this.audit.run({
      action: 'KIOSK_REVOKED',
      targetType: 'Device',
      targetId: id,
      actor: actorOf(user),
      tenantId: user.tenantId,
      run: (tx) =>
        tx.device.update({
          where: { id },
          data: { kioskPublicKey: null, kioskPairingHash: null, kioskPairingExpiresAt: null, kioskEnrollUntil: null, status: 'provisioned' },
          select: { id: true },
        }),
    });
    return { revoked: true };
  }

  async setEnrollmentWindow(user: AuthUser, id: string, minutes: number) {
    const d = await this.own(user, id);
    if (!d.kioskPublicKey && minutes) throw new AppError(409, 'NOT_PAIRED', 'Pair the kiosk first');
    const until = minutes ? new Date(Date.now() + minutes * 60_000) : null;
    await this.audit.run({
      action: minutes ? 'KIOSK_ENROLLMENT_OPENED' : 'KIOSK_ENROLLMENT_CLOSED',
      targetType: 'Device',
      targetId: id,
      actor: actorOf(user),
      tenantId: user.tenantId,
      payloadFrom: () => ({ until }),
      run: (tx) => tx.device.update({ where: { id }, data: { kioskEnrollUntil: until }, select: { id: true } }),
    });
    return { enrollUntil: until };
  }

  /** The code that opens the kiosk's local admin menu, offline too. Every view is audited. */
  async unlock(user: AuthUser, id: string) {
    assertPepperConfigured();
    const d = await this.own(user, id);
    if (!d.kioskPublicKey || !d.kioskPairedAt) throw new AppError(409, 'NOT_PAIRED', 'Pair the kiosk first');
    await this.audit.log({ tenantId: user.tenantId, siteId: d.siteId, actor: actorOf(user), action: 'KIOSK_UNLOCK_CODE_VIEWED', targetType: 'Device', targetId: id });
    const step = 60_000;
    return { code: unlockCode(unlockSecret(d)), validUntil: new Date((Math.floor(Date.now() / step) + 2) * step) };
  }
}

// ── Controllers ──────────────────────────────────────────────────────────────

/** What the kiosk app calls. Nothing here is reachable with a user session, and nothing else with a kiosk. */
@ApiTags('kiosk')
@Controller('kiosk')
@Public()
export class KioskController {
  constructor(private readonly kiosk: KioskService) {}

  @Post('pair')
  pair(@Body() dto: PairDto) {
    return this.kiosk.pair(dto);
  }

  @Get('config')
  @UseGuards(KioskGuard)
  config(@CurrentKiosk() d: KioskDevice) {
    return this.kiosk.config(d);
  }

  @Get('employees')
  @UseGuards(KioskGuard)
  employees(@CurrentKiosk() d: KioskDevice) {
    return this.kiosk.employees(d);
  }

  @Get('faces')
  @UseGuards(KioskGuard)
  faces(@CurrentKiosk() d: KioskDevice, @Query() q: FacesQuery) {
    return this.kiosk.faces(d, q);
  }

  @Put('faces/:employeeId')
  @UseGuards(KioskGuard)
  putFace(@Req() req: KioskRequest, @Param('employeeId') employeeId: string, @Body() dto: FaceDto) {
    return this.kiosk.putFace(req, employeeId, dto);
  }

  @Delete('faces/:employeeId')
  @UseGuards(KioskGuard)
  deleteFace(@Req() req: KioskRequest, @Param('employeeId') employeeId: string, @Query() q: ModelQuery) {
    return this.kiosk.deleteFace(req, employeeId, q.model);
  }

  @Post('punches')
  @UseGuards(KioskGuard)
  punches(@CurrentKiosk() d: KioskDevice, @Body() dto: KioskPunchesDto) {
    return this.kiosk.recordPunches(d, dto);
  }
}

/** Org admins manage kiosks on the web (Terminals → Kiosks). HR deliberately cannot. */
@ApiTags('kiosk')
@Controller('kiosk-devices')
@Roles('ADMIN')
@RequireFeature('kiosk')
export class KioskDevicesController {
  constructor(private readonly kiosk: KioskService) {}

  @Get()
  list(@CurrentUser() user: AuthUser) {
    return this.kiosk.list(user);
  }

  @Post()
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateKioskDto) {
    return this.kiosk.create(user, dto);
  }

  @Patch(':id')
  update(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: UpdateKioskDto) {
    return this.kiosk.update(user, id, dto);
  }

  @Delete(':id')
  remove(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.kiosk.remove(user, id);
  }

  @Post(':id/pairing-code')
  pairingCode(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: PairingCodeDto) {
    return this.kiosk.issuePairingCode(user, id, dto.replace);
  }

  @Post(':id/revoke')
  revoke(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.kiosk.revoke(user, id);
  }

  @Post(':id/enrollment-window')
  enrollment(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: EnrollmentWindowDto) {
    return this.kiosk.setEnrollmentWindow(user, id, dto.minutes);
  }

  @Post(':id/unlock-code')
  unlock(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.kiosk.unlock(user, id);
  }
}

@Module({
  imports: [PunchesModule],
  controllers: [KioskController, KioskDevicesController],
  providers: [KioskService, KioskGuard],
})
export class KioskModule {}
