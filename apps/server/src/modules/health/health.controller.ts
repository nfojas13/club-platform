import type { HealthStatus } from '@club/contracts';
import { Controller, Get, Inject } from '@nestjs/common';
import { Public } from '../../auth/permissions/decorators.js';
import { ProblemCodes, ProblemException } from '../../common/errors/problem.js';
import { HealthService } from './health.service.js';

/** Internal network only: the proxy does not publish these paths. */
@Controller('health')
export class HealthController {
  constructor(@Inject(HealthService) private readonly health: HealthService) {}

  /** The process runs. Does not look at any dependency, so it never fails because of one. */
  @Get('live')
  @Public()
  live(): HealthStatus {
    return { status: 'ok' };
  }

  /** The process can serve requests: every registered dependency works. */
  @Get('ready')
  @Public()
  async ready(): Promise<HealthStatus> {
    const result = await this.health.readiness();
    if (!result.ready) {
      throw new ProblemException(
        503,
        ProblemCodes.notReady,
        `Not ready: ${result.failed.join(', ')}`,
      );
    }
    return { status: 'ok' };
  }
}
