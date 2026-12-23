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
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { ProblemException } from '../../common/errors/problem.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { CurrentOperator, OperatorAuthGuard, bearerToken } from './operator-auth.guard.js';
import {
  clearedRefreshCookie,
  csrfPasses,
  readRefreshCookie,
  refreshCookie,
} from './refresh-cookie.js';
import { SessionService, type AuthenticatedOperator } from './session.service.js';
import {
  ACCESS_TOKEN_VERIFIER,
  SESSION_SETTINGS,
  type AccessTokenVerifier,
  type SessionSettings,
} from './sessions.tokens.js';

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
    @Inject(ACCESS_TOKEN_VERIFIER) private readonly verifier: AccessTokenVerifier,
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
    res.append(
      'Set-Cookie',
      refreshCookie(outcome.refreshToken, outcome.refreshTokenMaxAgeSeconds),
    );
    return {
      accessToken: outcome.accessToken.token,
      accessTokenExpiresAt: outcome.accessToken.expiresAt.toISOString(),
    };
  }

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
   * The bearer token when there is one, otherwise the web cookie (same CSRF checks as refresh).
   * Every 401 clears the cookie. A bearer token and a cookie of different sessions revoke nothing.
   */
  @Post('logout')
  @HttpCode(204)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    noStore(res);
    const unauthenticated = (code: string): never => {
      clearCookie(res);
      throw new ProblemException(401, code);
    };
    const cookie = readRefreshCookie(req.headers.cookie);
    if (req.headers.authorization !== undefined) {
      const token = bearerToken(req);
      const claims = token === undefined ? undefined : await this.verifier.verify(token);
      const principal = claims === undefined ? undefined : await this.sessions.authenticate(claims);
      if (principal === undefined) return unauthenticated('unauthenticated');
      // A usable cookie must belong to the same session. An unusable one (missing, empty or
      // duplicated) cannot be attributed to anyone: the bearer token decides, and the cookie is cleared.
      if (cookie !== undefined) {
        const cookieSession = await this.sessions.sessionIdOfRefreshToken(cookie);
        if (cookieSession !== principal.sessionId) return unauthenticated('unauthenticated');
      }
      if (!(await this.sessions.signOut(principal))) return unauthenticated('unauthenticated');
    } else {
      this.checkCsrf(req);
      const done =
        cookie !== undefined &&
        (await this.sessions.signOutWithRefreshToken({ refreshToken: cookie, app: 'manager_web' }));
      if (!done) return unauthenticated(cookie === undefined ? 'unauthenticated' : REFRESH_INVALID);
    }
    clearCookie(res);
  }

  @Get('sessions')
  @UseGuards(OperatorAuthGuard)
  async list(
    @CurrentOperator() operator: AuthenticatedOperator,
    @Query(new ZodValidationPipe(listQuery)) query: z.output<typeof listQuery>,
    @Res({ passthrough: true }) res: Response,
  ) {
    noStore(res);
    return this.sessions.listOwn(operator, {
      limit: query.limit,
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    });
  }

  @Delete('sessions/:sessionId')
  @HttpCode(204)
  @UseGuards(OperatorAuthGuard)
  async revoke(
    @CurrentOperator() operator: AuthenticatedOperator,
    @Param(new ZodValidationPipe(sessionParams)) params: z.output<typeof sessionParams>,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    noStore(res);
    await this.sessions.revokeOwn(operator, params.sessionId);
  }
}
