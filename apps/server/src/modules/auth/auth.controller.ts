import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Post,
  Req,
  Res,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import type { CurrentOperator, LoginResponse, MobileLoginResponse } from '@club/contracts';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { AnyOperator, Caller, Public, type CallerContext } from '../../auth/permissions/index.js';
import { parseIdempotencyKey } from '../../db/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { ChangePasswordService } from './change-password.service.js';
import { CurrentOperatorService } from './current-operator.service.js';
import { LoginService, type LoginApp, type LoginResult } from './login.service.js';
import { RateLimitedFilter, setNoStore } from './rate-limited.filter.js';
import { LoginOriginGuard, refreshCookie } from '../sessions/index.js';

// Controls (C0, C1) and bidirectional controls are refused, as in the contract.
// eslint-disable-next-line no-control-regex -- the contract refuses control characters on purpose
const NO_CONTROLS = /^[^\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]+$/;

const loginBody = z.strictObject({
  username: z
    .string()
    .min(3)
    .max(64)
    .regex(/^[A-Za-z0-9._-]+$/),
  // Only the maximum is checked: a short password is a wrong password, not a different answer.
  password: z.string().min(1).max(128),
  deviceLabel: z.string().min(1).max(100).regex(NO_CONTROLS).optional(),
});

const changePasswordBody = z.strictObject({
  currentPassword: z.string().min(1).max(128),
  newPassword: z.string().min(1).max(512),
});

type LoginBody = z.output<typeof loginBody>;

@Controller('auth')
@UseFilters(RateLimitedFilter)
export class AuthController {
  constructor(
    @Inject(LoginService) private readonly logins: LoginService,
    @Inject(ChangePasswordService) private readonly passwords: ChangePasswordService,
    @Inject(CurrentOperatorService) private readonly current: CurrentOperatorService,
  ) {}

  /** Takes nothing from the request but the verified principal. */
  @Get('me')
  @AnyOperator({ allowedWhilePasswordChange: true })
  me(
    @Caller() caller: CallerContext,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CurrentOperator> {
    setNoStore(res);
    return this.current.read(caller.principal);
  }

  @Public()
  @Post('login')
  @HttpCode(200)
  @UseGuards(LoginOriginGuard)
  async login(
    @Body(new ZodValidationPipe(loginBody)) body: LoginBody,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<LoginResponse> {
    setNoStore(res);
    const result = await this.signIn(body, req, 'manager_web');
    res.setHeader('Set-Cookie', refreshCookie(result.refreshToken));
    // The refresh token is in the cookie only, never in the body.
    return {
      accessToken: result.accessToken,
      accessTokenExpiresAt: result.accessTokenExpiresAt,
      operator: result.operator,
    };
  }

  @Public()
  @Post('mobile/login')
  @HttpCode(200)
  async mobileLogin(
    @Body(new ZodValidationPipe(loginBody)) body: LoginBody,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<MobileLoginResponse> {
    setNoStore(res);
    const result = await this.signIn(body, req, 'manager_mobile');
    return {
      accessToken: result.accessToken,
      accessTokenExpiresAt: result.accessTokenExpiresAt,
      refreshToken: result.refreshToken,
      refreshTokenExpiresAt: result.refreshTokenExpiresAt,
      operator: result.operator,
    };
  }

  @Post('change-password')
  @HttpCode(204)
  @AnyOperator({ allowedWhilePasswordChange: true, handlesExpiredPassword: true })
  async changePassword(
    @Body(new ZodValidationPipe(changePasswordBody)) body: z.output<typeof changePasswordBody>,
    @Caller() caller: CallerContext,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ): Promise<void> {
    setNoStore(res);
    // After the guard (who) and the body check (what), as the idempotency rules require (R1).
    const key = parseIdempotencyKey(idempotencyKey);
    await this.passwords.changePassword({
      operatorId: caller.principal.operatorId,
      sessionId: caller.principal.sessionId,
      authVersion: caller.principal.authVersion,
      // The database's verdict; the service ends the session and answers 403.
      temporaryPasswordExpired: caller.permissions.password.expired,
      idempotencyKey: key,
      currentPassword: body.currentPassword,
      newPassword: body.newPassword,
      ip: req.ip,
    });
  }

  private signIn(body: LoginBody, req: Request, app: LoginApp): Promise<LoginResult> {
    return this.logins.login({
      username: body.username,
      password: body.password,
      deviceLabel: body.deviceLabel,
      app,
      ip: req.ip,
    });
  }
}
