import { Module, type DynamicModule, type ModuleMetadata, type Type } from '@nestjs/common';
import { APP_GUARD, DiscoveryModule } from '@nestjs/core';
import { BranchResolverRegistry } from './branch-resolvers.js';
import { DeviceSourceRegistry } from './device-source.js';
import { PermissionGuard } from './permission.guard.js';
import { PermissionService } from './permission.service.js';
import { PRINCIPAL_SOURCE, type PrincipalSource } from './principal.js';
import {
  ACCESS_OPTIONS,
  RouteAccessVerifier,
  type AccessControlOptions,
} from './route-access.verifier.js';

export interface AccessControlModuleOptions extends AccessControlOptions {
  /**
   * How a request names its operator. Required: there is no default that trusts the request. P1-15
   * supplies the access-token implementation (see `PrincipalSource`).
   */
  readonly principalSource: Type<PrincipalSource>;
  /** Modules that provide what `principalSource` injects (for example the session and token services). */
  readonly imports?: ModuleMetadata['imports'];
}

/**
 * Makes every route deny by default: the global guard decides each request, and the verifier stops
 * the server from starting when a route has no access rule. `ApiModule` always imports it, so a
 * process cannot serve HTTP without it. `PermissionService` uses the global `Database` when there
 * is one; without it the guard denies everything except public routes.
 */
@Module({})
export class AccessControlModule {
  static register(options: AccessControlModuleOptions): DynamicModule {
    return {
      module: AccessControlModule,
      global: true,
      imports: [DiscoveryModule, ...(options.imports ?? [])],
      providers: [
        PermissionService,
        BranchResolverRegistry,
        DeviceSourceRegistry,
        RouteAccessVerifier,
        { provide: PRINCIPAL_SOURCE, useClass: options.principalSource },
        { provide: ACCESS_OPTIONS, useValue: options },
        { provide: APP_GUARD, useClass: PermissionGuard },
      ],
      exports: [PermissionService, BranchResolverRegistry, DeviceSourceRegistry, PRINCIPAL_SOURCE],
    };
  }
}
