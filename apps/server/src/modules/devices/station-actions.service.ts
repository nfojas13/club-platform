import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import type { PermissionKey, Session, StationCommandResult } from '@club/contracts';
import type { Logger } from 'pino';
import { BranchResolverRegistry, PermissionService } from '../../auth/permissions/index.js';
import { ProblemCodes, ProblemException, notFound } from '../../common/errors/problem.js';
import { LOGGER } from '../../common/tokens.js';
import { uuidv7 } from '../../common/uuid7.js';
import { deviceRepository } from '../../db/device-repository.js';
import { pcSettingsRepository } from '../../db/pc-settings-repository.js';
import { placesRepository, type StationRow } from '../../db/places-repository.js';
import { sessionStartRepository as starts } from '../../db/play-session-start.js';
import {
  stationActionsRepository as repo,
  type CommandType,
  type StaffSeat,
  type StaffSessionRow,
} from '../../db/station-actions-repository.js';
import {
  Database,
  DatabaseQueryError,
  IdempotencyHasher,
  IdempotencyService,
  idempotencyScope,
  type JsonValue,
  type Transaction,
} from '../../db/index.js';
import { AuditService, type FieldChange } from '../audit/index.js';
import { loadActor, type Actor, type CallerRef } from '../operators/index.js';
import { stationView, type StationView } from '../places/index.js';
import { HostSockets } from './host-sockets.service.js';
import { LanHelperClient, type HelperResult } from './lan-helper.client.js';
import { LiveHosts } from './live-hosts.js';
import { findRoom } from './seat-room.js';

/** How long a one-off command is worth anything (ADR 0024, `host.command`). */
export const COMMAND_LIFE_SECONDS = 30;

const BRANCH_ROUTE = '/api/v1/branches/:branchId';
const SESSIONS: PermissionKey = 'sessions.manage';
const CONTROL: PermissionKey = 'hosts.control';

const conflict = (code: string, detail: string): ProblemException =>
  new ProblemException(409, code, detail);
const offline = () => conflict('station_offline', 'The PC is not connected.');
const inUse = () => conflict('station_in_use', 'Somebody is signed in at this seat.');
const unavailable = () => conflict('station_unavailable', 'This seat cannot be used now.');
const memberInUse = () => conflict('member_in_use', 'The member is signed in elsewhere.');
const retired = () => conflict('station_retired', 'The station was removed.');
const archived = () => conflict('branch_already_archived', 'The branch is archived.');
const staleVersion = () =>
  conflict('stale_version', 'The record was changed by someone else. Reload it and try again.');

/** A command to hand to the PC once its transaction has committed. */
interface Outgoing {
  readonly deviceId: string;
  /** The socket that was live under the PC's lock; no other one gets the command. */
  readonly socketId: string;
  readonly commandId: string;
  readonly command: 'message' | 'restart' | 'shutdown';
  readonly message?: string | undefined;
  /** When the command expires, on `performance.now()`. */
  readonly deadline: number;
}

/** A wake to ask the LAN helper for once its transaction has committed. */
interface Wake {
  readonly commandId: string;
  readonly deviceId: string;
  readonly macAddress: string;
}

const sessionView = (row: StaffSessionRow): Session => ({
  id: row.id,
  branchId: row.branchId,
  stationId: row.stationId,
  customer: { id: row.customerId, kind: row.customerKind, displayName: row.displayName },
  status: row.status,
  startedAt: row.startedAt,
  startedBy: row.startedBy,
  ...(row.pendingSince === null ? {} : { pendingSince: row.pendingSince }),
  ...(row.endedAt === null ? {} : { endedAt: row.endedAt }),
  ...(row.endReason === null ? {} : { endReason: row.endReason as Session['endReason'] }),
  version: row.version,
});

/**
 * What staff do to a seat (P2-13): sign in and out, commands and maintenance. Each action is one
 * READ COMMITTED transaction, once per (caller, key), that reads the caller's permissions again,
 * takes its locks in the order of a session start (branch, PC, seat, member, sessions) and writes
 * its audit entry. What a PC learns of a change comes from the host socket's round; only a one-off
 * command is sent from here, after the commit and only the first time. A wake (P2-15) takes no
 * row lock and changes nothing on the seat; the LAN helper is never called inside a transaction
 * that records it.
 */
@Injectable()
export class StationActionsService implements OnModuleInit {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(PermissionService) private readonly permissions: PermissionService,
    @Inject(BranchResolverRegistry) private readonly resolvers: BranchResolverRegistry,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(IdempotencyService) private readonly idempotency: IdempotencyService,
    @Inject(IdempotencyHasher) private readonly requestHasher: IdempotencyHasher,
    @Inject(LiveHosts) private readonly live: LiveHosts,
    @Inject(HostSockets) private readonly sockets: HostSockets,
    @Inject(LanHelperClient) private readonly lanHelper: LanHelperClient,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  onModuleInit(): void {
    this.resolvers.register('play_session', {
      branchOf: (id) => this.read((tx) => repo.branchOfSession(tx, id)),
    });
  }

  /** A replay answers with the session as it is now, so it never hands out a stale `version`. */
  async start(
    caller: CallerRef,
    key: string,
    branchId: string,
    stationId: string,
    body: { kind: 'member' | 'guest'; customerId?: string | undefined },
  ): Promise<Session> {
    const route = `${BRANCH_ROUTE}/stations/:stationId/sessions`;
    const {
      body: { id },
    } = await this.once<{ id: string }>(
      { caller, key, route, params: { branchId, stationId }, body, status: 201 },
      async (tx) => {
        const actor = await this.begin(tx, caller, SESSIONS, branchId);
        const seat = await this.lockSeat(tx, branchId, stationId);
        const guest = body.kind === 'guest';
        if (guest && !(await pcSettingsRepository.find(tx, branchId)).guestSignInEnabled) {
          throw conflict('guest_sign_in_off', 'Guests cannot sign in here.');
        }
        if (seat.retired || !seat.inService || !seat.branchActive) throw unavailable();
        if (seat.deviceId === null) throw offline();
        if (!seat.samePc || seat.deviceStatus !== 'active') throw unavailable();
        const socket = this.live.current(seat.deviceId);
        if (socket === undefined) throw offline();
        if (!(await this.keyLive(tx, seat.deviceId, socket.setupKeyId))) throw unavailable();

        let customerId: string | null = null;
        if (!guest) {
          customerId = body.customerId as string;
          const member = await starts.lockCustomer(tx, customerId, 'share');
          if (member?.kind !== 'member') throw notFound();
          if (member.status !== 'active') {
            throw conflict('member_disabled', 'The member is disabled.');
          }
        }
        const room = await findRoom(tx, stationId, customerId);
        if (typeof room === 'string') throw room === 'station_in_use' ? inUse() : memberInUse();
        for (const old of room) {
          await starts.endReplaced(tx, old.id, () => uuidv7(Date.now()));
          const oldPc = await repo.deviceOfStation(tx, old.stationId);
          await this.record(tx, actor, 'session.ended', 'session', old.id, old.branchId, {
            endReason: { new: 'signed_in_elsewhere' },
            stationId: { new: old.stationId },
            ...(oldPc === null ? {} : { deviceId: { new: oldPc } }),
          });
        }
        if (customerId === null) {
          customerId = uuidv7(Date.now());
          await starts.insertGuest(tx, {
            id: customerId,
            homeBranchId: branchId,
            // Staff and PCs see the kind beside the name and translate from that.
            displayName: `Guest ${seat.stationNumber}`,
          });
        }
        const sessionId = uuidv7(Date.now());
        await starts.insertSession(tx, {
          id: sessionId,
          eventId: uuidv7(Date.now()),
          branchId,
          stationId,
          customerId,
          bootId: socket.bootId,
          operatorId: caller.operatorId,
        });
        await this.record(tx, actor, 'session.started', 'session', sessionId, branchId, {
          customerId: { new: customerId },
          customerKind: { new: body.kind },
          stationId: { new: stationId },
          deviceId: { new: seat.deviceId },
        });
        return { id: sessionId };
      },
    );
    return this.session(branchId, id);
  }

  /** A session that has ended is returned unchanged, whatever the version. */
  async end(
    caller: CallerRef,
    key: string,
    branchId: string,
    sessionId: string,
    body: { version: number },
  ): Promise<Session> {
    const route = `${BRANCH_ROUTE}/sessions/:playSessionId/end`;
    const params = { branchId, playSessionId: sessionId };
    await this.once({ caller, key, route, params, body, status: 200 }, async (tx) => {
      const actor = await this.begin(tx, caller, SESSIONS, branchId);
      const found = await repo.findSession(tx, branchId, sessionId);
      if (found === undefined) throw notFound();
      const done = { id: found.id };
      if (found.status === 'ended') return done;
      const seat = await this.lockSeat(tx, branchId, found.stationId);
      // Under the PC's lock a resume, a sign-out or the lost-connection job has committed or waits.
      const session = (await repo.findSession(tx, branchId, sessionId, true)) as StaffSessionRow;
      if (session.status === 'ended') return done;
      if (session.version !== body.version) throw staleVersion();
      await repo.endOnSeat(
        tx,
        session.stationId,
        'ended_by_operator',
        () => uuidv7(Date.now()),
        session.id,
      );
      await this.record(tx, actor, 'session.ended', 'session', session.id, branchId, {
        endReason: { new: 'ended_by_operator' },
        stationId: { new: session.stationId },
        ...(seat.deviceId === null ? {} : { deviceId: { new: seat.deviceId } }),
      });
      return done;
    });
    return this.session(branchId, sessionId);
  }

  async command(
    caller: CallerRef,
    key: string,
    branchId: string,
    stationId: string,
    body: { type: CommandType; message?: string | undefined },
  ): Promise<StationCommandResult> {
    const route = `${BRANCH_ROUTE}/stations/:stationId/commands`;
    let outgoing: Outgoing | undefined;
    let wake: Wake | undefined;
    // Asked before the transaction, which may run again and holds a connection.
    const helper: HelperResult | undefined =
      body.type === 'wake' ? await this.lanHelper.check() : undefined;
    const { body: result, replayed } = await this.once<StationCommandResult & JsonValue>(
      { caller, key, route, params: { branchId, stationId }, body, status: 200 },
      async (tx) => {
        outgoing = undefined;
        wake = undefined;
        const actor = await this.begin(tx, caller, CONTROL, branchId);
        const { type } = body;
        const commandId = uuidv7(Date.now());
        const command = { id: commandId, branchId, stationId, requestedBy: caller.operatorId };
        const changes: Record<string, FieldChange> = {
          commandId: { new: commandId },
          command: { new: type },
        };
        let deviceId: string | null;
        let expiresAt: string | null = null;
        if (type === 'wake') {
          const seat = await repo.findWakeSeat(tx, branchId, stationId);
          if (seat === undefined) throw notFound();
          if (seat.retired) throw retired();
          if (!seat.branchActive) throw archived();
          if (seat.deviceId === null || seat.macAddress === null) {
            throw conflict('station_has_no_pc', 'The seat has no PC.');
          }
          if (helper?.ok !== true) {
            this.logger.warn(
              { event: 'wake_unavailable', reason: helper?.reason, code: helper?.code },
              'the LAN helper cannot wake PCs',
            );
            throw conflict('wake_unavailable', 'This server cannot wake PCs now.');
          }
          deviceId = seat.deviceId;
          // No expiry: the packet goes out right after the commit or not at all.
          await repo.insertCommand(tx, {
            ...command,
            type,
            message: null,
            status: 'sent',
            lifeSeconds: null,
          });
          wake = { commandId, deviceId, macAddress: seat.macAddress };
        } else if (type === 'lock' || type === 'unlock') {
          await this.lockStation(tx, branchId, stationId);
          deviceId = await repo.deviceOfStation(tx, stationId);
          await repo.setStaffLocked(tx, stationId, type === 'lock');
          await repo.insertCommand(tx, {
            ...command,
            type,
            message: null,
            status: 'applied',
            lifeSeconds: null,
          });
        } else {
          const seat = await this.lockSeat(tx, branchId, stationId);
          if (seat.retired) throw retired();
          if (!seat.branchActive) throw archived();
          if (!seat.samePc || seat.deviceStatus !== 'active') throw offline();
          const pc = seat.deviceId as string;
          deviceId = pc;
          const socket = this.live.current(pc);
          if (socket === undefined) throw offline();
          if (!(await this.keyLive(tx, pc, socket.setupKeyId))) throw offline();
          if (type !== 'message') {
            const reason = type === 'restart' ? 'operator_restart' : 'operator_shutdown';
            const ended = await repo.endOnSeat(tx, stationId, reason, () => uuidv7(Date.now()));
            for (const id of ended) {
              changes.endedSessionId = { new: id };
              await this.record(tx, actor, 'session.ended', 'session', id, branchId, {
                endReason: { new: reason },
                stationId: { new: stationId },
                deviceId: { new: deviceId },
              });
            }
          }
          const recorded = await repo.insertCommand(tx, {
            ...command,
            type,
            message: body.message ?? null,
            status: 'sent',
            lifeSeconds: COMMAND_LIFE_SECONDS,
          });
          expiresAt = recorded.expiresAt;
          outgoing = {
            deviceId: pc,
            socketId: socket.socketId,
            commandId,
            command: type,
            message: body.message,
            deadline: performance.now() + (recorded.remainingMs as number),
          };
        }
        if (deviceId !== null) changes.deviceId = { new: deviceId };
        await this.record(
          tx,
          actor,
          'station.command_sent',
          'station',
          stationId,
          branchId,
          changes,
        );
        return {
          commandId,
          type,
          status: type === 'lock' || type === 'unlock' ? 'applied' : 'sent',
          ...(expiresAt === null ? {} : { expiresAt }),
        };
      },
    );
    const answer: StationCommandResult = result;
    // Never sent on a replay, whatever an attempt that was rolled back had prepared. The stored
    // answer was written before the sending, so a replay asks the record whether it expired.
    if (replayed) {
      return (await this.expiredSince(answer)) ? { ...answer, status: 'expired' } : answer;
    }
    if (outgoing !== undefined && !(await this.deliver(outgoing))) {
      return { ...answer, status: 'expired' };
    }
    if (wake !== undefined) await this.sendWake(wake);
    return answer;
  }

  async setServiceState(
    caller: CallerRef,
    key: string,
    branchId: string,
    stationId: string,
    body: { version: number; serviceState: 'in_service' | 'maintenance' },
  ): Promise<StationView> {
    const route = `${BRANCH_ROUTE}/stations/:stationId/service-state`;
    const params = { branchId, stationId };
    await this.once({ caller, key, route, params, body, status: 200 }, async (tx) => {
      const actor = await this.begin(tx, caller, CONTROL, branchId);
      // A sign-in holds the seat FOR SHARE, so it has committed or will read this change.
      await this.lockStation(tx, branchId, stationId);
      const station = (await placesRepository.findStation(tx, branchId, stationId)) as StationRow;
      if (station.version !== body.version) throw staleVersion();
      const done = { id: stationId };
      if (station.serviceState === body.serviceState) return done;
      // A new statement: it sees the session of a sign-in that was waited for.
      if (
        body.serviceState === 'maintenance' &&
        (await deviceRepository.hasOpenSession(tx, [stationId]))
      ) {
        throw inUse();
      }
      await repo.setServiceState(tx, stationId, body.serviceState);
      await this.record(
        tx,
        actor,
        'station.service_state_changed',
        'station',
        stationId,
        branchId,
        {
          serviceState: { old: station.serviceState, new: body.serviceState },
          ...(station.deviceId === null ? {} : { deviceId: { new: station.deviceId } }),
        },
      );
      return done;
    });
    const row = await this.read((tx) => placesRepository.findStation(tx, branchId, stationId));
    return stationView(row as StationRow);
  }

  // ------------------------------------------------------------------ plumbing

  /**
   * Sends a committed command, once. One that cannot be handed to that socket now is never sent:
   * it is recorded `expired` and false is returned, so that the caller is answered `expired`.
   * True says only that it was handed over, never that the PC did it.
   */
  private async deliver(out: Outgoing): Promise<boolean> {
    const left = (out.deadline - performance.now()) / 1000;
    const sent =
      left > 0 &&
      this.sockets.sendCommand(out.deviceId, out.socketId, {
        commandId: out.commandId,
        command: out.command,
        ...(out.message === undefined ? {} : { message: out.message }),
        expiresInSeconds: Math.ceil(left),
      });
    if (sent) return true;
    this.logger.warn(
      { event: 'host_command_not_sent', commandId: out.commandId, deviceId: out.deviceId },
      'a command could not be handed to the PC',
    );
    await this.storeResult(out.commandId, 'expired');
    return false;
  }

  /**
   * Whether a command that was answered `sent` has expired since, by the server's finding or the
   * PC's report. A wake never does.
   */
  private async expiredSince({ commandId, type, status }: StationCommandResult): Promise<boolean> {
    if (status !== 'sent' || (type !== 'message' && type !== 'restart' && type !== 'shutdown')) {
      return false;
    }
    return (await this.read((tx) => repo.commandStatus(tx, commandId))) === 'expired';
  }

  /**
   * Asks the LAN helper for a committed wake, once. One it does not send is recorded `failed`;
   * the caller is still answered `sent`: a wake never answers `expired` (ADR 0025).
   */
  private async sendWake({ commandId, deviceId, macAddress }: Wake): Promise<void> {
    const sent = await this.lanHelper.wake(macAddress);
    if (sent.ok) return;
    this.logger.warn(
      { event: 'host_wake_not_sent', commandId, deviceId, reason: sent.reason, code: sent.code },
      'the LAN helper did not send the wake',
    );
    await this.storeResult(commandId, 'failed');
  }

  /** The command and what it changed are committed: a failure here must not fail the request. */
  private async storeResult(commandId: string, outcome: 'expired' | 'failed'): Promise<void> {
    await this.database
      .withTransaction({ isolation: 'read committed' }, (tx) =>
        repo.recordResult(tx, commandId, outcome),
      )
      .catch((err: unknown) => this.logger.warn({ err }, 'command result was not stored'));
  }

  private async begin(
    tx: Transaction,
    caller: CallerRef,
    required: PermissionKey,
    branchId: string,
  ): Promise<Actor> {
    const actor = await loadActor(tx, this.permissions, caller);
    if (!actor.snapshot.has(required, branchId)) {
      throw new ProblemException(
        403,
        ProblemCodes.forbidden,
        'You do not have permission for this.',
      );
    }
    return actor;
  }

  /** As the PC's own routes ask it: the key of its socket is not revoked, its branch is active. */
  private async keyLive(tx: Transaction, deviceId: string, setupKeyId: string): Promise<boolean> {
    return (await deviceRepository.findTokenDevice(tx, deviceId, setupKeyId))?.keyLive === true;
  }

  private async lockSeat(tx: Transaction, branchId: string, stationId: string): Promise<StaffSeat> {
    const seat = await repo.lockSeat(tx, branchId, stationId);
    if (seat === undefined) throw notFound();
    return seat;
  }

  /** For a change of the seat alone. A retired seat and an archived branch take none. */
  private async lockStation(tx: Transaction, branchId: string, stationId: string): Promise<void> {
    const station = await repo.lockStationForChange(tx, branchId, stationId);
    if (station === undefined) throw notFound();
    if (station.retired) throw retired();
    if (!station.branchActive) throw archived();
  }

  private async session(branchId: string, id: string): Promise<Session> {
    const row = await this.read((tx) => repo.findSession(tx, branchId, id));
    if (row === undefined) throw notFound();
    return sessionView(row);
  }

  private read<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.database.withTransaction({ isolation: 'read committed', readOnly: true }, work);
  }

  /** Once per (caller, key); the unique indexes have the last word on who sits where. */
  private async once<T extends JsonValue>(
    call: {
      caller: CallerRef;
      key: string;
      route: string;
      params: Readonly<Record<string, string>>;
      body: unknown;
      status: number;
    },
    operation: (tx: Transaction) => Promise<T>,
  ): Promise<{ body: T; replayed: boolean }> {
    const scope = idempotencyScope({
      actor: { type: 'operator', id: call.caller.operatorId },
      method: 'POST',
      routeTemplate: call.route,
      params: call.params,
    });
    const requestHash = this.requestHasher.hash({ scope, body: call.body });
    try {
      const outcome = await this.idempotency.run(
        { scope, key: call.key, requestHash },
        async (tx) => ({ status: call.status, body: await operation(tx) }),
      );
      return { body: outcome.body as T, replayed: outcome.replayed };
    } catch (err) {
      if (err instanceof DatabaseQueryError) {
        if (err.constraint === 'sessions_open_station_key') throw inUse();
        if (err.constraint === 'sessions_open_customer_key') throw memberInUse();
        if (err.code === '55P03') {
          throw conflict('operation_in_progress', 'Another change is in progress. Retry shortly.');
        }
      }
      throw err;
    }
  }

  private async record(
    tx: Transaction,
    actor: Actor,
    action: string,
    entityType: 'session' | 'station',
    entityId: string,
    branchId: string,
    changes: Readonly<Record<string, FieldChange>>,
  ): Promise<void> {
    await this.audit.record(tx, actor.audit, {
      action,
      entity: { type: entityType, id: entityId },
      branchId,
      changes,
    });
  }
}
