export { AccessControlModule, type AccessControlModuleOptions } from './access-control.module.js';
export {
  AnyOperator,
  DeviceOnly,
  type BranchFrom,
  Public,
  RequirePermission,
  type ResourceRef,
} from './decorators.js';
export { BranchResolverRegistry, type BranchResolver } from './branch-resolvers.js';
export { Caller } from './permission.guard.js';
export {
  CallingDevice,
  DeviceSourceRegistry,
  type DeviceCaller,
  type DeviceSource,
} from './device-source.js';
export { PermissionService, PermissionSnapshot } from './permission.service.js';
export {
  NoPrincipalSource,
  isProductionPrincipalSource,
  PRINCIPAL_SOURCE,
  type AccessRequest,
  type AuthenticatedPrincipal,
  type CallerContext,
  type PrincipalSource,
} from './principal.js';
export { RouteAccessError } from './route-access.verifier.js';
