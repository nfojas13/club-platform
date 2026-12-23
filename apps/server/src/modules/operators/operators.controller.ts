import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import type { z } from 'zod';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import type { Transaction } from '../../db/index.js';
import {
  NoStoreInterceptor,
  PrincipalGuard,
  RequirePermission,
  principalOf,
  type Principal,
} from './access.js';
import { OperatorsService, translateDatabaseError } from './operators.service.js';
import { IDEMPOTENCY_PORT, type IdempotencyPort } from './operators.tokens.js';
import {
  OperatorIdPipe,
  changeStatusBody,
  createOperatorBody,
  listOperatorsQuery,
  pageQuery,
  replaceAssignmentsBody,
  resetPasswordBody,
  updateOperatorBody,
} from './validation.js';

/** The concrete path without the query string or trailing slashes: one name for one operation. */
const pathOf = (req: Request): string => (req.originalUrl.split('?')[0] ?? '').replace(/\/+$/, '');
const who = (req: Request): Principal => principalOf(req);

/**
 * `/operators` (P1-17). The guard (P1-16) decides first; each service call decides again under the
 * security lock. Idempotent calls take their scope from the verified principal and send the
 * service only the id of the result: the stored response never holds the operator record, and no
 * password is ever in a stored value (the request digest is keyed, see `IdempotencyPort`).
 */
@Controller('operators')
@UseGuards(PrincipalGuard)
@UseInterceptors(NoStoreInterceptor)
export class OperatorsController {
  constructor(
    @Inject(OperatorsService) private readonly service: OperatorsService,
    @Inject(IDEMPOTENCY_PORT) private readonly idempotency: IdempotencyPort,
  ) {}

  @Get()
  @RequirePermission('operators.view')
  list(
    @Req() req: Request,
    @Query(new ZodValidationPipe(listOperatorsQuery)) query: z.output<typeof listOperatorsQuery>,
  ) {
    return this.service.list(who(req), query);
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('operators.manage')
  async create(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body(new ZodValidationPipe(createOperatorBody)) body: z.output<typeof createOperatorBody>,
  ) {
    const principal = who(req);
    const key = this.idempotency.parseKey(req.headers['idempotency-key']);
    const passwordHash = await this.service.hashTemporaryPassword(body.temporaryPassword);
    return this.idempotent(principal, req, res, key, body, 201, (tx) =>
      this.service.createIn(tx, principal, { ...body, passwordHash }),
    );
  }

  @Get(':operatorId')
  @RequirePermission('operators.view')
  get(@Req() req: Request, @Param('operatorId', OperatorIdPipe) id: string) {
    return this.service.get(who(req), id);
  }

  @Patch(':operatorId')
  @RequirePermission('operators.manage')
  update(
    @Req() req: Request,
    @Param('operatorId', OperatorIdPipe) id: string,
    @Body(new ZodValidationPipe(updateOperatorBody)) body: z.output<typeof updateOperatorBody>,
  ) {
    return this.service.update(who(req), id, body);
  }

  @Post(':operatorId/reset-password')
  @HttpCode(200)
  @RequirePermission('operators.manage')
  async resetPassword(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param('operatorId', OperatorIdPipe) id: string,
    @Body(new ZodValidationPipe(resetPasswordBody)) body: z.output<typeof resetPasswordBody>,
  ) {
    const principal = who(req);
    const key = this.idempotency.parseKey(req.headers['idempotency-key']);
    const passwordHash = await this.service.hashTemporaryPassword(body.temporaryPassword);
    return this.idempotent(principal, req, res, key, body, 200, (tx) =>
      this.service.resetPasswordIn(tx, principal, id, { ...body, passwordHash }),
    );
  }

  @Post(':operatorId/disable')
  @HttpCode(200)
  @RequirePermission('operators.manage')
  async disable(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param('operatorId', OperatorIdPipe) id: string,
    @Body(new ZodValidationPipe(changeStatusBody)) body: z.output<typeof changeStatusBody>,
  ) {
    const principal = who(req);
    const key = this.idempotency.parseKey(req.headers['idempotency-key']);
    return this.idempotent(principal, req, res, key, body, 200, (tx) =>
      this.service.disableIn(tx, principal, id, body),
    );
  }

  @Post(':operatorId/enable')
  @HttpCode(200)
  @RequirePermission('operators.manage')
  async enable(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param('operatorId', OperatorIdPipe) id: string,
    @Body(new ZodValidationPipe(changeStatusBody)) body: z.output<typeof changeStatusBody>,
  ) {
    const principal = who(req);
    const key = this.idempotency.parseKey(req.headers['idempotency-key']);
    return this.idempotent(principal, req, res, key, body, 200, (tx) =>
      this.service.enableIn(tx, principal, id, body),
    );
  }

  @Get(':operatorId/sessions')
  @RequirePermission('operators.manage')
  listSessions(
    @Req() req: Request,
    @Param('operatorId', OperatorIdPipe) id: string,
    @Query(new ZodValidationPipe(pageQuery)) query: z.output<typeof pageQuery>,
  ) {
    return this.service.listSessions(who(req), id, query);
  }

  @Delete(':operatorId/sessions')
  @HttpCode(204)
  @RequirePermission('operators.manage')
  async revokeSessions(@Req() req: Request, @Param('operatorId', OperatorIdPipe) id: string) {
    await this.service.revokeSessions(who(req), id);
  }

  @Put(':operatorId/assignments')
  @RequirePermission('operators.manage')
  replaceAssignments(
    @Req() req: Request,
    @Param('operatorId', OperatorIdPipe) id: string,
    @Body(new ZodValidationPipe(replaceAssignmentsBody))
    body: z.output<typeof replaceAssignmentsBody>,
  ) {
    return this.service.replaceAssignments(who(req), id, body);
  }

  /**
   * Runs `operation` once per (caller, key). The stored response is `{ operatorId }` and the
   * status; the answer to the client (first call and replay alike) is the operator as it is now,
   * so a replay never hands out a stale `version`.
   */
  private async idempotent(
    principal: Principal,
    req: Request,
    res: Response,
    key: string,
    body: unknown,
    status: number,
    operation: (tx: Transaction) => Promise<string>,
  ) {
    let outcome;
    try {
      outcome = await this.idempotency.run(
        {
          key,
          actorId: principal.operatorId,
          method: req.method,
          path: pathOf(req),
          request: body,
        },
        async (tx) => ({ status, body: { operatorId: await operation(tx) } }),
      );
    } catch (err) {
      throw translateDatabaseError(err);
    }
    res.status(outcome.status);
    return this.service.get(principal, outcome.body.operatorId, ['operators.manage']);
  }
}

/** `/permissions` and `/permission-sets` (read only; P1-18 adds the changes to sets). */
@Controller()
@UseGuards(PrincipalGuard)
@UseInterceptors(NoStoreInterceptor)
export class PermissionCatalogueController {
  constructor(@Inject(OperatorsService) private readonly service: OperatorsService) {}

  @Get('permissions')
  @RequirePermission('operators.view')
  permissions(
    @Req() req: Request,
    @Query(new ZodValidationPipe(pageQuery)) query: z.output<typeof pageQuery>,
  ) {
    return this.service.listPermissions(who(req), query);
  }

  @Get('permission-sets')
  @RequirePermission('operators.view')
  permissionSets(
    @Req() req: Request,
    @Query(new ZodValidationPipe(pageQuery)) query: z.output<typeof pageQuery>,
  ) {
    return this.service.listPermissionSets(who(req), query);
  }
}
