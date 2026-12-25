import { Module } from '@nestjs/common';
import { HealthService } from './health.service.js';

/**
 * The readiness checks, without routes. The routes belong to the internal listener
 * (`InternalModule`), so the public API never serves them.
 */
@Module({
  providers: [HealthService],
  exports: [HealthService],
})
export class HealthModule {}
