import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseFilters,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { AnyOperator, Caller, Public, type CallerContext } from '../../auth/permissions/index.js';
import { ProblemException } from '../../common/errors/problem.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { ClearCookieOn401Filter } from './clear-cookie-on-401.filter.js';
import {
  clearedRefreshCookie,
  csrfPasses,
  readRefreshCookie,
  refreshCookie,
} from './refresh-cookie.js';
import { SessionService } from './session.service.js';
import { SESSION_SETTINGS, type SessionSettings } from './sessions.tokens.js';

const REFRESH_INVALID = 'refresh_token_invalid';
const CSRF_FAILED = 'csrf_check_failed';

const mobileRefreshBody = z.strictObject({ refreshToken: z.string().min(43).max(512) });
const listQuery = z.strictObject({
  cursor: z.string().min(1).max(512).optional(),
  limit: z
    .string()
    .regex(/^\d{1,3}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(200))
    .default(50),
});
const sessionParams = z.strictObject({
  sessionId: z.string().regex(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/),
});

/** Responses with tokens or personal data are never cached (ADR 0017, H5). */
function noStore(res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
}

const clearCookie = (res: Response): void => {
  res.append('Set-Cookie', clearedRefreshCookie());
};

/** A family that rotated a moment ago: 429, the token was not consumed, so the cookie stays. */
function tooSoon(res: Response, retryAfterSeconds: number): never {
  res.setHeader('Retry-After', String(retryAfterSeconds));
  throw new ProblemException(429, 'rate_limited');
}

@Controller('auth')
export class SessionsController {
  constructor(
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(SESSION_SETTINGS) private readonly settings: SessionSettings,
  ) {}

  /** Origin and `X-Requested-With` are checked BEFORE the cookie is read: a refused call consumes nothing. */
  private checkCsrf(req: Request): void {
    const origin = req.headers.origin;
    const requestedWith = req.headers['x-requested-with'];
    const ok = csrfPasses(
      {
        origin: typeof origin === 'string' ? origin : undefined,
        requestedWith: typeof requestedWith === 'string' ? requestedWith : undefined,
      },
      this.settings.allowedOrigins,
    );
    if (!ok) throw new ProblemException(403, CSRF_FAILED);
  }

  @Public()
  @Post('refresh')
  @HttpCode(200)
  async refreshWeb(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    noStore(res);
    this.checkCsrf(req);
    const token = readRefreshCookie(req.headers.cookie);
    const outcome =
      token === undefined
        ? undefined
        : await this.sessions.refresh({ refreshToken: token, app: 'manager_web' });
    if (outcome?.kind === 'too_soon') return tooSoon(res, outcome.retryAfterSeconds);
    if (outcome?.kind !== 'rotated') {
      clearCookie(res);
      throw new ProblemException(401, REFRESH_INVALID);
    }
    res.append('Set-Cookie', refreshCookie(outcome.refreshToken));
    return {
      accessToken: outcome.accessToken.token,
      accessTokenExpiresAt: outcome.accessToken.expiresAt.toISOString(),
    };
  }

  @Public()
  @Post('mobile/refresh')
  @HttpCode(200)
  async refreshMobile(
    @Body(new ZodValidationPipe(mobileRefreshBody)) body: z.output<typeof mobileRefreshBody>,
    @Res({ passthrough: true }) res: Response,
  ) {
    noStore(res);
    const outcome = await this.sessions.refresh({
      refreshToken: body.refreshToken,
      app: 'manager_mobile',
    });
    if (outcome.kind === 'too_soon') return tooSoon(res, outcome.retryAfterSeconds);
    if (outcome.kind !== 'rotated') throw new ProblemException(401, REFRESH_INVALID);
    return {
      accessToken: outcome.accessToken.token,
      accessTokenExpiresAt: outcome.accessToken.expiresAt.toISOString(),
      refreshToken: outcome.refreshToken,
      refreshTokenExpiresAt: outcome.refreshTokenExpiresAt,
    };
  }

  /**
   * Signs the caller's session out. The contract marks this route `x-any-operator`, so the
   * permission guard has already verified the access token and the live session; a request without
   * a usable access token never reaches this method (401 from the guard). A usable cookie must
   * belong to the same session as the token, otherwise nothing is revoked. Every 401 of this
   * handler clears the cookie.
   *
   * The contract text also promises a cookie-only sign-out after the access token expired. That
   * cannot be served while the route is `x-any-operator`: see the report (contract note).
   */
  @Post('logout')
  @HttpCode(204)
  @UseFilters(ClearCookieOn401Filter)
  @AnyOperator({ allowedWhilePasswordChange: true })
  async logout(
    @Caller() caller: CallerContext,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    noStore(res);
    const principal = caller.principal;
    const unauthenticated = (): never => {
      clearCookie(res);
      throw new ProblemException(401, 'unauthenticated');
    };
    // An unusable cookie (missing, empty or duplicated) cannot be attributed to anyone: the access
    // token decides, and the cookie is cleared with the answer.
    const cookie = readRefreshCookie(req.headers.cookie);
    if (cookie !== undefined) {
      const cookieSession = await this.sessions.sessionIdOfRefreshToken(cookie);
      if (cookieSession !== principal.sessionId) return unauthenticated();
    }
    if (!(await this.sessions.signOut(principal))) return unauthenticated();
    clearCookie(res);
  }

  /** Reading is not activity (ADR 0021). */
  @Get('activity')
  @AnyOperator({ allowedWhilePasswordChange: true })
  idleState(@Caller() caller: CallerContext, @Res({ passthrough: true }) res: Response) {
    noStore(res);
    return this.sessions.idleState(caller.principal);
  }

  /** The only request besides sign-in that counts as activity. No body, no Idempotency-Key. */
  @Post('activity')
  @HttpCode(200)
  @AnyOperator({ allowedWhilePasswordChange: true })
  recordActivity(@Caller() caller: CallerContext, @Res({ passthrough: true }) res: Response) {
    noStore(res);
    return this.sessions.recordActivity(caller.principal);
  }

  @Get('sessions')
  @AnyOperator()
  async list(
    @Caller() caller: CallerContext,
    @Query(new ZodValidationPipe(listQuery)) query: z.output<typeof listQuery>,
    @Res({ passthrough: true }) res: Response,
  ) {
    noStore(res);
    return this.sessions.listOwn(caller.principal, {
      limit: query.limit,
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    });
  }

  @Delete('sessions/:sessionId')
  @HttpCode(204)
  @AnyOperator()
  async revoke(
    @Caller() caller: CallerContext,
    @Param(new ZodValidationPipe(sessionParams)) params: z.output<typeof sessionParams>,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    noStore(res);
    await this.sessions.revokeOwn(caller.principal, params.sessionId);
  }
}
