// Test-only. Its routes are public on purpose: the guard is covered by access-probe.module.ts.
// Test-only. Not part of the build (tsconfig.build.json compiles src only) and never imported by src.
import { Body, Controller, Get, Module, Post } from '@nestjs/common';
import { z } from 'zod';
import { Public } from '../src/auth/permissions/index.js';
import { ProblemException } from '../src/common/errors/problem.js';
import { ZodValidationPipe } from '../src/common/validation/zod-validation.pipe.js';

const createThing = z.strictObject({
  name: z.string().min(1).max(20),
  quantity: z.number().int().min(1),
  tags: z.array(z.string()).optional(),
  // Nested object, array of objects, and objects behind optional, nullable and union.
  a: z.strictObject({ b: z.string().optional() }).optional(),
  l: z.array(z.strictObject({ n: z.number().optional() })).optional(),
  u: z.union([z.strictObject({ x: z.string() }), z.strictObject({ y: z.string() })]).optional(),
  m: z.record(z.string(), z.strictObject({ k: z.string().optional() })).optional(),
});

@Controller('test-only')
class SampleController {
  @Post('things')
  @Public()
  create(@Body(new ZodValidationPipe(createThing)) body: z.output<typeof createThing>) {
    return body;
  }

  @Get('boom')
  @Public()
  boom(): never {
    throw new Error('exploded: postgres://app:http-secret@db:5432/club at C:\\internal\\path.ts');
  }

  @Get('denied')
  @Public()
  denied(): never {
    throw new ProblemException(403, 'forbidden', 'You may not do this.');
  }
}

@Module({ controllers: [SampleController] })
export class SampleModule {}
