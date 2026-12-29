import { Module, type DynamicModule } from '@nestjs/common';
import { MembersController } from './members.controller.js';
import { MembersService } from './members.service.js';

/**
 * Needs the global modules `DatabaseModule`, `AuditModule`, `AuthModule` (password hasher) and access
 * control, and `OrganizationModule`, which registers the `branch` resolver.
 */
@Module({})
export class MembersModule {
  static register(): DynamicModule {
    return {
      module: MembersModule,
      controllers: [MembersController],
      providers: [MembersService],
    };
  }
}
