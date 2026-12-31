import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import type { ClientMe, ClientSession } from '@club/contracts';
import type { Logger } from 'pino';
import type { DeviceCaller } from '../../auth/permissions/index.js';
import { ProblemCodes, ProblemException } from '../../common/errors/problem.js';
import { LOGGER } from '../../common/tokens.js';
import { uuidv7 } from '../../common/uuid7.js';
import { authRepository } from '../../db/auth-repository.js';
import { deviceRepository } from '../../db/device-repository.js';
import { hostRepository } from '../../db/host-repository.js';
import { Database, DatabaseQueryError, type Transaction } from '../../db/index.js';
import { lostSessionRepository as lostSessions } from '../../db/lost-session-repository.js';
import { memberLoginRepository as attempts } from '../../db/member-login-repository.js';
import { pcSettingsRepository } from '../../db/pc-settings-repository.js';
import { sessionStartRepository as repo, type OpenSession } from '../../db/play-session-start.js';
import { AuditService } from '../audit/index.js';
import { BranchUsageRegistry } from '../organization/index.js';
import {
  AUTH_SLEEP,
  MIN_MEMBER_PASSWORD_LENGTH,
  PasswordHasher,
  QueueFullError,
  RateLimitedError,
  ThrottleIdentifiers,
  auditContextForDevice,
  checkNewPassword,
  decideMemberThrottle,
  invalidCredentials,
  normalizeIp,
  normalizeUsername,
  type AuthSleep,
} from '../auth/index.js';
import type { DevicesConfig } from './devices.config.js';
import { DEVICES_CONFIG } from './devices.tokens.js';
import { LiveHosts } from './live-hosts.js';
import { PcShare } from './pc-share.js';

const conflict = (code: string, detail: string): ProblemException =>
  new ProblemException(409, code, detail);
const duplicate = () => conflict('duplicate_device', 'This PC is connected from another start.');
const offline = () => conflict('station_offline', 'The PC is not connected.');
const inUse = () => conflict('station_in_use', 'Somebody is signed in at this seat.');
const unavailable = () => conflict('station_unavailable', 'This seat cannot be used now.');
const memberInUse = () => conflict('member_in_use', 'The member is signed in elsewhere.');
const changeRequired = () =>
  new ProblemException(
    403,
    ProblemCodes.passwordChangeRequired,
    'Choose a new password before signing in.',
  );

/** What a password attempt was checked against, before any lock. */
interface Verified {
  readonly customerId: string;
  /** The stored hash the password matched. */
  readonly passwordHash: string;
  /** Change-password only. */
  readonly change?: PasswordChange;
}

/** The hash that replaces the old one, or why the new password is refused. */
type PasswordChange = { readonly newHash: string } | { readonly refused: ProblemException };

interface Attempt {
  readonly identifierHash: string;
  readonly deviceId: string;
  readonly ip: string;
}

/** `refused` is thrown after the commit, for a refusal whose writes have to stay. */
type Outcome = { kind: 'ok'; session: ClientSession } | { kind: 'refused'; error: Error };

/**
 * Sign-in and sign-out at a PC (P2-11, ADR 0024, 0027). Every session start runs in one READ
 * COMMITTED transaction that locks the PC's row, the station FOR SHARE, the customer and then the
 * sessions, and checks everything again under those locks: the live socket and its boot id, the PC,
 * the seat, the member's status and the password hash that was verified before. Passwords are never
 * logged or stored; failed ones are counted per (name, PC), per name and per address.
 */
@Injectable()
export class ClientSessionService implements OnModuleInit {
  /** Limit warnings already written: no further one for the same key before this time. */
  readonly #warnedUntil = new Map<string, number>();
  /** PCs with a password attempt in progress: one at a time, so one PC cannot fill the queue. */
  readonly #busy = new Set<string>();

  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(PcShare) private readonly share: PcShare,
    @Inject(LiveHosts) private readonly live: LiveHosts,
    @Inject(PasswordHasher) private readonly hasher: PasswordHasher,
    @Inject(ThrottleIdentifiers) private readonly identifiers: ThrottleIdentifiers,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(DEVICES_CONFIG) private readonly config: DevicesConfig,
    @Inject(AUTH_SLEEP) private readonly sleep: AuthSleep,
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(BranchUsageRegistry) private readonly branchUsage: BranchUsageRegistry,
  ) {}

  /** A branch with a session that has not ended cannot be archived. */
  onModuleInit(): void {
    this.branchUsage.register((tx, branchId) => repo.branchHasOpenSession(tx, branchId));
  }

  async login(
    device: DeviceCaller,
    input: { username: string; password: string },
    ip: string | undefined,
  ): Promise<ClientSession> {
    return this.withPassword(device, input.username, ip, async (attempt, username) => {
      const member = await this.verify(username, input.password);
      return this.signIn(
        device,
        attempt,
        member && { customerId: member.id, passwordHash: member.passwordHash },
      );
    });
  }

  async changePassword(
    device: DeviceCaller,
    input: { username: string; currentPassword: string; newPassword: string },
    ip: string | undefined,
  ): Promise<ClientSession> {
    return this.withPassword(device, input.username, ip, async (attempt, username) => {
      const member = await this.verify(username, input.currentPassword);
      // Hashed once whatever the verdict, so that neither the time nor a full queue tells a right
      // current password from a wrong one.
      const newHash = await this.hashing(() => this.hasher.hashMember(input.newPassword));
      if (member === undefined) return this.signIn(device, attempt, undefined);
      // Judged only after the password matched: it depends on the member's names. A refusal is
      // answered inside `signIn`, after the limits are counted again, like any other verdict.
      const issue = checkNewPassword(
        input.newPassword,
        {
          username: member.username,
          displayName: member.displayName,
          currentPassword: input.currentPassword,
        },
        MIN_MEMBER_PASSWORD_LENGTH,
      );
      const change: PasswordChange =
        issue === undefined
          ? { newHash }
          : {
              refused: new ProblemException(
                400,
                ProblemCodes.validationFailed,
                'One or more fields are not valid.',
                [{ pointer: '/newPassword', code: issue }],
              ),
            };
      return this.signIn(device, attempt, {
        customerId: member.id,
        passwordHash: member.passwordHash,
        change,
      });
    });
  }

  /** A new guest, signed in, unless the branch turned guests off. */
  async guest(device: DeviceCaller): Promise<ClientSession> {
    this.assertLive(device);
    return this.finish(
      await this.start(async (tx): Promise<Outcome> => {
        const seat = await this.lockSeat(tx, device);
        if (seat.kind === 'refused') return seat;
        const settings = await pcSettingsRepository.find(tx, device.branchId);
        if (!settings.guestSignInEnabled) {
          throw conflict('guest_sign_in_off', 'Guests cannot sign in here.');
        }
        if (!seat.usable) throw unavailable();
        const sessions = await repo.lockOpenSessions(tx, seat.stationId, null);
        if (sessions.length > 0) throw inUse();
        const id = uuidv7(Date.now());
        // Staff and PCs see the kind beside the name and translate from that.
        const displayName = `Guest ${seat.stationNumber}`;
        await repo.insertGuest(tx, { id, homeBranchId: device.branchId, displayName });
        const session = await this.insert(tx, device, seat.stationId, {
          id,
          kind: 'guest',
          displayName,
        });
        return { kind: 'ok', session };
      }),
    );
  }

  /** The session of this PC, only if this run of its client service started it. */
  async me(device: DeviceCaller): Promise<ClientMe> {
    this.assertLive(device);
    const row = await this.share.run(() =>
      this.database.withTransaction({ isolation: 'read committed', readOnly: true }, (tx) =>
        repo.clientSession(tx, device.deviceId, device.bootId),
      ),
    );
    const { serverTime, sessionId, customerKind, displayName, startedAt } = row;
    if (sessionId === null) return { serverTime };
    return {
      serverTime,
      session: {
        sessionId,
        customerKind: customerKind as 'member' | 'guest',
        displayName: displayName as string,
        startedAt: startedAt as string,
        serverTime,
      },
    };
  }

  /**
   * Ends the named session if it is the open one of this PC's seat; anything else changes nothing.
   * An offline sign-out of a session of this seat that the server had ended meanwhile is audited,
   * once per session.
   */
  async logout(
    device: DeviceCaller,
    input: { sessionId: string; signedOutOffline?: boolean | undefined },
  ): Promise<void> {
    this.assertLive(device);
    await this.start(async (tx) => {
      await hostRepository.lockDevice(tx, device.deviceId);
      const seat = await deviceRepository.findSeat(tx, device.deviceId);
      if (seat === undefined) return;
      const ended = await repo.signOut(tx, input.sessionId, seat.stationId, () =>
        uuidv7(Date.now()),
      );
      if (ended.length === 0 && input.signedOutOffline === true) {
        await this.lateSignOut(tx, device, input.sessionId, seat.stationId);
      }
      for (const id of ended) {
        await this.audit.record(tx, auditContextForDevice(device.deviceId), {
          action: 'session.ended',
          entity: { type: 'session', id },
          branchId: device.branchId,
          changes: {
            endReason: { new: 'signed_out' },
            stationId: { new: seat.stationId },
            ...(input.signedOutOffline === true ? { signedOutOffline: { new: true } } : {}),
          },
        });
      }
    });
  }

  /** Under the lock of the PC's row, so that two reports at once make one entry. */
  private async lateSignOut(
    tx: Transaction,
    device: DeviceCaller,
    sessionId: string,
    stationId: string,
  ): Promise<void> {
    if (!(await lostSessions.endedOnSeat(tx, sessionId, stationId, device.bootId))) return;
    const action = 'session.offline_sign_out_reported';
    if (await this.audit.hasEntry(tx, action, sessionId)) return;
    await this.audit.record(tx, auditContextForDevice(device.deviceId), {
      action,
      entity: { type: 'session', id: sessionId },
      branchId: device.branchId,
      changes: { stationId: { new: stationId } },
    });
  }

  // ------------------------------------------------------------------ passwords

  /** The limits, read before any hashing; the address delay; one attempt per PC at a time. */
  private async withPassword(
    device: DeviceCaller,
    typedName: string,
    rawIp: string | undefined,
    work: (attempt: Attempt, username: string) => Promise<ClientSession>,
  ): Promise<ClientSession> {
    this.assertLive(device);
    if (this.#busy.has(device.deviceId)) throw new RateLimitedError(1);
    this.#busy.add(device.deviceId);
    try {
      const username = normalizeUsername(typedName);
      const attempt: Attempt = {
        identifierHash: this.identifiers.hash('customer_login', username),
        deviceId: device.deviceId,
        // `req.ip`, which follows TRUST_PROXY: the PC's own address, not the proxy's.
        ip: normalizeIp(rawIp),
      };
      const decision = await this.share.run(() =>
        this.database.withTransaction({ isolation: 'read committed', readOnly: true }, (tx) =>
          this.throttle(tx, attempt),
        ),
      );
      if (decision.kind === 'refuse') throw this.limited(device, attempt, decision);
      // No database connection is held while this waits.
      if (decision.delayMs > 0) {
        this.warnLimit(device, 'address', attempt.ip);
        await this.sleep(decision.delayMs);
      }
      return await work(attempt, username);
    } finally {
      this.#busy.delete(device.deviceId);
    }
  }

  private limited(
    device: DeviceCaller,
    attempt: Attempt,
    { scope, retryAfterSeconds }: { scope: 'pc' | 'name'; retryAfterSeconds: number },
  ): RateLimitedError {
    const name = attempt.identifierHash;
    this.warnLimit(device, scope, scope === 'pc' ? `${device.deviceId}:${name}` : name);
    return new RateLimitedError(retryAfterSeconds);
  }

  /** One warning per window for what tripped, not one per refused try. No name or password. */
  private warnLimit(device: DeviceCaller, scope: 'pc' | 'name' | 'address', key: string): void {
    const now = performance.now();
    const id = `${scope}:${key}`;
    if (now < (this.#warnedUntil.get(id) ?? 0)) return;
    // Names and addresses are not bounded in number: what has run out goes.
    if (this.#warnedUntil.size >= 1_000) {
      for (const [old, until] of this.#warnedUntil) {
        if (until <= now) this.#warnedUntil.delete(old);
      }
    }
    this.#warnedUntil.set(id, now + this.config.memberLogin.windowSeconds * 1000);
    this.logger.warn(
      {
        event: 'member_sign_in_limited',
        scope,
        deviceId: device.deviceId,
        branchId: device.branchId,
      },
      'member sign-in limit reached',
    );
  }

  private async throttle(tx: Transaction, attempt: Attempt) {
    const stats = await attempts.attemptStats(tx, attempt, this.config.memberLogin.windowSeconds);
    return decideMemberThrottle(stats, this.config.memberLogin, stats.now);
  }

  /**
   * The member of this name and password, or undefined. An unknown name, a disabled member and a
   * wrong password all cost one Argon2id check.
   */
  private async verify(username: string, password: string) {
    const found = await this.share.run(() =>
      this.database.withTransaction({ isolation: 'read committed', readOnly: true }, (tx) =>
        attempts.find(tx, username),
      ),
    );
    const usable = found?.status === 'active' ? found : undefined;
    const matches = await this.hashing(() =>
      this.hasher.verifyMember(usable?.passwordHash ?? this.hasher.dummyHash(), password),
    );
    return matches ? usable : undefined;
  }

  private async hashing<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      if (err instanceof QueueFullError) throw new RateLimitedError(1);
      throw err;
    }
  }

  /**
   * Records the attempt and, for a verified password, starts the session. The lock of the name is
   * held while the limits are counted again, so that parallel guesses learn nothing beyond them.
   */
  private async signIn(
    device: DeviceCaller,
    attempt: Attempt,
    verified: Verified | undefined,
  ): Promise<ClientSession> {
    const outcome = await this.start(async (tx): Promise<Outcome> => {
      await authRepository.lockKey(tx, `customer-login:${attempt.identifierHash}`);
      const decision = await this.throttle(tx, attempt);
      if (decision.kind === 'refuse') throw this.limited(device, attempt, decision);
      const failed = async (): Promise<Outcome> => {
        await attempts.recordAttempt(tx, { ...attempt, succeeded: false });
        return { kind: 'refused', error: invalidCredentials() };
      };
      if (verified === undefined) return failed();
      // The password was right: a refusal of the PC or its seat is committed with the attempt.
      // Nothing else has been written by then.
      const seat = await this.lockSeat(tx, device).catch((error: unknown) => {
        if (!(error instanceof ProblemException)) throw error;
        return { kind: 'refused' as const, error };
      });
      if (seat.kind === 'refused') {
        await attempts.recordAttempt(tx, { ...attempt, succeeded: true });
        return seat;
      }
      // FOR UPDATE for a change-password, so that a reset by staff is never overwritten.
      const { change } = verified;
      const mode = change === undefined ? 'share' : 'update';
      const member = await repo.lockCustomer(tx, verified.customerId, mode);
      if (member?.status !== 'active' || member.passwordHash !== verified.passwordHash) {
        return failed();
      }
      // From here on too every refusal is returned, not thrown, so that the attempt stays
      // recorded. Nothing else is written before the last of them.
      await attempts.recordAttempt(tx, { ...attempt, succeeded: true });
      const refused = (error: Error): Outcome => ({ kind: 'refused', error });
      if (change === undefined && member.mustChangePassword) return refused(changeRequired());
      if (change !== undefined && 'refused' in change) return refused(change.refused);
      if (!seat.usable) return refused(unavailable());
      const room = await this.findRoom(tx, seat.stationId, verified.customerId);
      if (room instanceof ProblemException) return refused(room);
      if (change !== undefined) {
        await attempts.setOwnPassword(tx, verified.customerId, change.newHash);
        await this.audit.record(tx, auditContextForDevice(device.deviceId), {
          action: 'customer.password_changed',
          entity: { type: 'customer', id: verified.customerId },
          branchId: device.branchId,
          changes: {
            credentialChanged: { new: true },
            mustChangePassword: { old: member.mustChangePassword, new: false },
          },
        });
      }
      await this.endReplaced(tx, device, room);
      const session = await this.insert(tx, device, seat.stationId, {
        id: verified.customerId,
        kind: 'member',
        displayName: member.displayName,
      });
      return { kind: 'ok', session };
    });
    return this.finish(outcome);
  }

  // ------------------------------------------------------------------ sessions

  /**
   * Why the member cannot sit here (someone else has the seat, or the member is active elsewhere),
   * or the pending sessions of the member that the new one replaces, also one at this seat. The
   * sessions are locked and nothing is written.
   */
  private async findRoom(
    tx: Transaction,
    stationId: string,
    customerId: string,
  ): Promise<ProblemException | OpenSession[]> {
    const open = await repo.lockOpenSessions(tx, stationId, customerId);
    const own = open.filter((s) => s.customerId === customerId);
    if (open.some((s) => s.stationId === stationId && s.customerId !== customerId)) return inUse();
    const busy = own.find((s) => s.status !== 'pending');
    if (busy !== undefined) return busy.stationId === stationId ? inUse() : memberInUse();
    return own;
  }

  /** Ends (`signed_in_elsewhere`) what `findRoom` found. */
  private async endReplaced(
    tx: Transaction,
    device: DeviceCaller,
    pending: readonly OpenSession[],
  ): Promise<void> {
    for (const old of pending) {
      await repo.endReplaced(tx, old.id, () => uuidv7(Date.now()));
      await this.audit.record(tx, auditContextForDevice(device.deviceId), {
        action: 'session.ended',
        entity: { type: 'session', id: old.id },
        branchId: old.branchId,
        changes: {
          endReason: { new: 'signed_in_elsewhere' },
          stationId: { new: old.stationId },
        },
      });
    }
  }

  private async insert(
    tx: Transaction,
    device: DeviceCaller,
    stationId: string,
    customer: { id: string; kind: 'member' | 'guest'; displayName: string },
  ): Promise<ClientSession> {
    const id = uuidv7(Date.now());
    const times = await repo.insertPcSession(tx, {
      id,
      eventId: uuidv7(Date.now()),
      branchId: device.branchId,
      stationId,
      customerId: customer.id,
      bootId: device.bootId,
    });
    await this.audit.record(tx, auditContextForDevice(device.deviceId), {
      action: 'session.started',
      entity: { type: 'session', id },
      branchId: device.branchId,
      changes: {
        customerId: { new: customer.id },
        customerKind: { new: customer.kind },
        stationId: { new: stationId },
      },
    });
    return {
      sessionId: id,
      customerKind: customer.kind,
      displayName: customer.displayName,
      ...times,
    };
  }

  /**
   * The PC's row and its seat, locked, and the checks under them: the socket is live with the
   * token's boot id, the PC is active and the seat is its own. `usable` is false for a seat in
   * maintenance, out of order or retired.
   */
  private async lockSeat(tx: Transaction, device: DeviceCaller) {
    const seat = await repo.lockSeat(tx, device.branchId, device.deviceId, device.setupKeyId);
    if (seat === undefined || seat.branchId !== device.branchId) {
      throw new ProblemException(401, 'device_unknown');
    }
    if (!seat.keyLive) throw new ProblemException(401, 'setup_key_invalid');
    if (seat.deviceStatus !== 'active') {
      throw new ProblemException(403, `device_${seat.deviceStatus}`);
    }
    if (seat.stationId === null) throw new ProblemException(401, 'device_unknown');
    if (!this.live.isLive(device.deviceId, device.bootId)) {
      if (!this.live.isAnotherBoot(device.deviceId, device.bootId)) throw offline();
      // Returned, not thrown: the flag has to be committed.
      await deviceRepository.flagDuplicate(tx, device.deviceId);
      return { kind: 'refused' as const, error: duplicate() };
    }
    return {
      kind: 'ok' as const,
      stationId: seat.stationId,
      stationNumber: seat.stationNumber as number,
      usable: !seat.retired && seat.inService,
    };
  }

  /** The guard has refused another boot id on a live socket already (409 duplicate_device). */
  private assertLive(device: DeviceCaller): void {
    if (!this.live.isLive(device.deviceId, device.bootId)) throw offline();
  }

  private finish(outcome: Outcome): ClientSession {
    if (outcome.kind === 'refused') throw outcome.error;
    this.logger.info(
      { event: 'client_session_started', sessionId: outcome.session.sessionId },
      'signed in at a PC',
    );
    return outcome.session;
  }

  /** One transaction in the PCs' share. The unique indexes have the last word on who sits where. */
  private async start<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
    try {
      return await this.share.run(() =>
        this.database.withTransaction({ isolation: 'read committed' }, work),
      );
    } catch (err) {
      if (err instanceof DatabaseQueryError && err.code === '23505') {
        if (err.constraint === 'sessions_open_station_key') throw inUse();
        if (err.constraint === 'sessions_open_customer_key') throw memberInUse();
      }
      throw err;
    }
  }
}
