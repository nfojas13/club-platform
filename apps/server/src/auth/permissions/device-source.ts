import { Injectable, createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';

/** The PC of a request, as the database says it is now. */
export interface DeviceCaller {
  readonly deviceId: string;
  readonly branchId: string;
  readonly setupKeyId: string;
  readonly bootId: string;
  readonly stationId: string;
  readonly stationNumber: number;
  readonly stationName: string;
}

export interface DeviceRequest extends Request {
  device?: DeviceCaller;
}

/**
 * Names the PC of a request from its device token and checks its rows. Undefined: no valid token
 * (401). It throws the problem of a PC that is known and refused.
 */
export interface DeviceSource {
  deviceOf(request: Request): Promise<DeviceCaller | undefined>;
}

/** Where the module that owns PCs says who they are. Once; without it every device route is 401. */
@Injectable()
export class DeviceSourceRegistry {
  #source: DeviceSource | undefined;

  register(source: DeviceSource): void {
    if (this.#source !== undefined) throw new Error('A device source is registered already');
    this.#source = source;
  }

  deviceOf(request: Request): Promise<DeviceCaller | undefined> {
    return this.#source?.deviceOf(request) ?? Promise.resolve(undefined);
  }
}

/** The PC of a `@DeviceOnly()` route that passed the guard. */
export const CallingDevice = createParamDecorator((_data: unknown, context: ExecutionContext) => {
  const { device } = context.switchToHttp().getRequest<DeviceRequest>();
  if (device === undefined) throw new Error('@CallingDevice() used on a route without a PC');
  return device;
});
