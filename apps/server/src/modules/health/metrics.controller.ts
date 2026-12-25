import { Controller, Get, Header, Inject } from '@nestjs/common';
import { Public } from '../../auth/permissions/decorators.js';
import { HealthService } from './health.service.js';
import { renderMetrics } from './metrics.js';

/** Served by the internal listener only (ADR 0017), like the health routes. */
@Controller('metrics')
export class MetricsController {
  constructor(@Inject(HealthService) private readonly health: HealthService) {}

  @Get()
  @Public()
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  @Header('Pragma', 'no-cache')
  async metrics(): Promise<string> {
    const memory = process.memoryUsage();
    return renderMetrics({
      uptimeSeconds: process.uptime(),
      residentMemoryBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      ready: (await this.health.readiness()).ready,
    });
  }
}
