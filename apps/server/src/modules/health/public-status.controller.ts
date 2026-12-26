import type { PublicStatus } from '@club/contracts';
import { Controller, Get, Header, Inject } from '@nestjs/common';
import { Public } from '../../auth/permissions/decorators.js';
import { ProblemCodes, ProblemException } from '../../common/errors/problem.js';
import { PublicStatusService } from './public-status.service.js';

/** `GET /status` on the public API (ADR 0017): whether the server can serve, and nothing else. */
@Controller('status')
export class PublicStatusController {
  constructor(@Inject(PublicStatusService) private readonly status: PublicStatusService) {}

  @Get()
  @Public()
  @Header('Cache-Control', 'no-store')
  @Header('Pragma', 'no-cache')
  async get(): Promise<PublicStatus> {
    // No detail: the caller is anonymous and must not learn which dependency failed.
    if (!(await this.status.isReady())) throw new ProblemException(503, ProblemCodes.notReady);
    return { status: 'ok' };
  }
}
