import { Inject, Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { PATH_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { ApplicationConfig, DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import type { Logger } from 'pino';
import type { AppConfig } from '../../common/config/config.js';
import { APP_CONFIG, LOGGER } from '../../common/tokens.js';
import { BranchResolverRegistry } from './branch-resolvers.js';
import {
  PRINCIPAL_SOURCE,
  isProductionPrincipalSource,
  type PrincipalSource,
} from './principal.js';
import { loadContractOperations, type ContractOperation } from './contract-operations.js';
import { ACCESS_METADATA, type AccessMark } from './decorators.js';
import {
  checkRouteAccess,
  unimplementedOperations,
  type RegisteredRoute,
  type RouteAccessFinding,
} from './route-access.js';

export const ACCESS_OPTIONS = Symbol('ACCESS_OPTIONS');

export interface AccessControlOptions {
  /** The contract's operations, for tests. Refused in production, which always uses the real contract. */
  readonly contract?: readonly ContractOperation[];
  /** Also refuse to start while a contract operation has no route. Off until every phase is built. */
  readonly requireEveryOperation?: boolean;
}

/** Thrown at start-up; the message lists every offending route. */
export class RouteAccessError extends Error {
  override readonly name = 'RouteAccessError';
  constructor(readonly findings: readonly RouteAccessFinding[]) {
    super(
      `Refusing to start: ${findings.length} route(s) have no valid access rule.\n` +
        findings.map((f) => `  - ${f.route} ${f.detail}`).join('\n'),
    );
  }
}

const METHOD_NAMES: Readonly<Record<number, string>> = {
  [RequestMethod.GET]: 'GET',
  [RequestMethod.POST]: 'POST',
  [RequestMethod.PUT]: 'PUT',
  [RequestMethod.DELETE]: 'DELETE',
  [RequestMethod.PATCH]: 'PATCH',
  [RequestMethod.ALL]: 'ALL',
  [RequestMethod.OPTIONS]: 'OPTIONS',
  [RequestMethod.HEAD]: 'HEAD',
};

/** Nest allows strings and arrays of strings. Anything else (a RegExp) cannot be matched to the contract. */
function pathsOf(value: unknown, where: string): string[] {
  const list = Array.isArray(value) ? (value as unknown[]) : [value ?? ''];
  return list.map((p) => {
    if (typeof p !== 'string') {
      throw new Error(`Refusing to start: ${where} has a route path that is not a string`);
    }
    return p;
  });
}

/**
 * Runs once all modules are initialised, before the server listens. A route without a decision,
 * or one that disagrees with the contract, stops the start.
 */
@Injectable()
export class RouteAccessVerifier implements OnApplicationBootstrap {
  constructor(
    @Inject(DiscoveryService) private readonly discovery: DiscoveryService,
    @Inject(MetadataScanner) private readonly scanner: MetadataScanner,
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(ApplicationConfig) private readonly appConfig: ApplicationConfig,
    @Inject(BranchResolverRegistry) private readonly resolvers: BranchResolverRegistry,
    @Inject(ACCESS_OPTIONS) private readonly options: AccessControlOptions,
    @Inject(PRINCIPAL_SOURCE) private readonly principals: PrincipalSource,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  onApplicationBootstrap(): void {
    if (this.config.nodeEnv === 'production') {
      // Not opt-in: only a source on the allow-list may sign operators in, so a header-driven test
      // source or a stub cannot run in production, whatever it says about itself.
      if (!isProductionPrincipalSource(this.principals.constructor)) {
        throw new Error(
          'Refusing to start: the principal source is not on the production allow-list (a test-only principal source?) while NODE_ENV is production',
        );
      }
      if (this.options.contract !== undefined) {
        throw new Error('Refusing to start: a contract override is not allowed in production');
      }
    }
    const routes = this.collectRoutes();
    const contract = this.options.contract ?? loadContractOperations();
    const findings = checkRouteAccess({
      routes,
      contract,
      hasResolver: (type) => this.resolvers.has(type),
    });
    const missing = unimplementedOperations(routes, contract);
    if (this.options.requireEveryOperation === true) {
      for (const op of missing) {
        findings.push({
          problem: 'not_in_contract',
          route: `${op.method} ${op.path}`,
          detail: `(${op.operationId}) is in the contract but has no route`,
        });
      }
    }
    if (findings.length > 0) throw new RouteAccessError(findings);
    this.logger.info(
      { routes: routes.length, contractOperationsWithoutRoute: missing.length },
      'route access rules verified',
    );
  }

  collectRoutes(): RegisteredRoute[] {
    const prefix = this.appConfig.getGlobalPrefix();
    const routes: RegisteredRoute[] = [];
    for (const wrapper of this.discovery.getControllers()) {
      const metatype: unknown = wrapper.metatype;
      if (typeof metatype !== 'function') {
        throw new Error('Refusing to start: a controller without a class cannot be checked');
      }
      // A request-scoped controller has no instance yet; its prototype has the same routes.
      const prototype = metatype.prototype as Record<string, unknown>;
      const where = metatype.name;
      const basePaths = pathsOf(Reflect.getMetadata(PATH_METADATA, metatype), where);
      for (const name of this.scanner.getAllMethodNames(prototype)) {
        const handler = prototype[name];
        if (typeof handler !== 'function') continue;
        const method = Reflect.getMetadata(METHOD_METADATA, handler) as number | undefined;
        if (method === undefined) continue;
        const onMethod = this.reflector.get<AccessMark | undefined>(ACCESS_METADATA, handler);
        const mark =
          onMethod ?? this.reflector.get<AccessMark | undefined>(ACCESS_METADATA, metatype);
        const subs = pathsOf(Reflect.getMetadata(PATH_METADATA, handler), `${where}.${name}`);
        for (const base of basePaths) {
          for (const sub of subs) {
            routes.push({
              method: METHOD_NAMES[method] ?? String(method),
              path: `/${[prefix, base, sub].join('/')}`.replace(/\/{2,}/g, '/'),
              handler: `${where}.${name}`,
              mark,
              markOnClass: onMethod === undefined && mark !== undefined,
            });
          }
        }
      }
    }
    return routes;
  }
}
