import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Post,
  Req,
  UseFilters,
  UseInterceptors,
} from '@nestjs/common';
import type { Request } from 'express';
import type { z } from 'zod';
import { CallingDevice, DeviceOnly, type DeviceCaller } from '../../auth/permissions/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { RateLimitedFilter } from '../auth/index.js';
import { NoStoreInterceptor } from '../operators/index.js';
import { ClientSessionService } from './client-session.service.js';
import { clientChangePasswordBody, clientLoginBody, clientLogoutBody } from './validation.js';

/** Sign-in and sign-out at a PC (P2-11). The PC is the caller; a member has no token (ADR 0027). */
@Controller('client')
@UseInterceptors(NoStoreInterceptor)
@UseFilters(RateLimitedFilter)
export class ClientSessionController {
  constructor(@Inject(ClientSessionService) private readonly service: ClientSessionService) {}

  @Post('login')
  @HttpCode(200)
  @DeviceOnly()
  login(
    @CallingDevice() device: DeviceCaller,
    @Req() request: Request,
    @Body(new ZodValidationPipe(clientLoginBody)) body: z.output<typeof clientLoginBody>,
  ) {
    return this.service.login(device, body, request.ip);
  }

  @Post('change-password')
  @HttpCode(200)
  @DeviceOnly()
  changePassword(
    @CallingDevice() device: DeviceCaller,
    @Req() request: Request,
    @Body(new ZodValidationPipe(clientChangePasswordBody))
    body: z.output<typeof clientChangePasswordBody>,
  ) {
    return this.service.changePassword(device, body, request.ip);
  }

  @Post('guest')
  @HttpCode(200)
  @DeviceOnly()
  guest(@CallingDevice() device: DeviceCaller) {
    return this.service.guest(device);
  }

  @Get('me')
  @DeviceOnly()
  me(@CallingDevice() device: DeviceCaller) {
    return this.service.me(device);
  }

  @Post('logout')
  @HttpCode(204)
  @DeviceOnly()
  logout(
    @CallingDevice() device: DeviceCaller,
    @Body(new ZodValidationPipe(clientLogoutBody)) body: z.output<typeof clientLogoutBody>,
  ) {
    return this.service.logout(device, body);
  }
}
