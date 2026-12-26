import { Module } from '@nestjs/common';
import { HealthService } from './health.service.js';
import { PublicStatusController } from './public-status.controller.js';
import { PublicStatusService } from './public-status.service.js';

/**
 * The readiness checks and the public `GET /status`. The `/health/*` and `/metrics` routes belong
 * to the internal listener (`InternalModule`, which does not import this module), so the public API
 * never serves them.
 */
@Module({
  controllers: [PublicStatusController],
  providers: [HealthService, PublicStatusService],
  exports: [HealthService],
})
export class HealthModule {}
