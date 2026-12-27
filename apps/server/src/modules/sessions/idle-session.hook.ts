import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { PermissionService } from '../../auth/permissions/index.js';
import { SessionService } from './session.service.js';

/**
 * Tells the permission service how to end a session it finds past the idle limit (ADR 0021), so
 * that the guard and the manager socket end it and audit it on first sight.
 */
@Injectable()
export class IdleSessionHook implements OnModuleInit {
  constructor(
    @Inject(PermissionService) private readonly permissions: PermissionService,
    @Inject(SessionService) private readonly sessions: SessionService,
  ) {}

  onModuleInit(): void {
    this.permissions.onIdleSession((sessionId) => this.sessions.endIdle(sessionId));
  }
}
