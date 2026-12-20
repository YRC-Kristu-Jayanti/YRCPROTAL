import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { env } from '../config/env.js';

type ValidationIssue = {
  code: string;
  path: Array<string | number>;
  message: string;
};

const zodIssueCodes = new Set([
  'custom',
  'invalid_arguments',
  'invalid_date',
  'invalid_element',
  'invalid_enum_value',
  'invalid_format',
  'invalid_key',
  'invalid_literal',
  'invalid_return_type',
  'invalid_string',
  'invalid_type',
  'invalid_value',
  'invalid_union',
  'invalid_union_discriminator',
  'not_finite',
  'not_multiple_of',
  'too_big',
  'too_small',
  'unrecognized_keys',
]);

function isValidationIssue(issue: unknown): issue is ValidationIssue {
  if (!issue || typeof issue !== 'object' || Array.isArray(issue)) return false;
  const candidate = issue as Record<string, unknown>;
  return typeof candidate.code === 'string'
    && zodIssueCodes.has(candidate.code)
    && Array.isArray(candidate.path)
    && candidate.path.every((segment) => typeof segment === 'string' || typeof segment === 'number')
    && typeof candidate.message === 'string';
}

/**
 * Zod may be installed once by the API and again by a workspace package.
 * Their error constructors differ, so instanceof is not a reliable boundary check.
 */
function getZodValidationIssues(error: unknown): ValidationIssue[] | null {
  if (!(error instanceof Error) || error.name !== 'ZodError') return null;

  const issues = (error as Error & { issues?: unknown }).issues;
  if (!Array.isArray(issues) || issues.length === 0 || !issues.every(isValidationIssue)) {
    return null;
  }
  return issues;
}

export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

export function errorMiddleware(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
): void {
  if (err instanceof AppError) {
    res.status(err.statusCode).json({
      success: false,
      error: {
        code: err.code,
        message: err.message,
        details: err.details,
      },
    });
    return;
  }

  const validationIssues = getZodValidationIssues(err);
  if (validationIssues) {
    res.status(400).json({
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Input validation failed',
        details: validationIssues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
      },
    });
    return;
  }

  // PostgreSQL unique violation or foreign key error
  const pgErr = err as { code?: string; detail?: string; constraint?: string; message?: string };
  if (pgErr?.code === '23505') {
    res.status(409).json({
      success: false,
      error: {
        code: 'DUPLICATE_RECORD',
        message: 'A record with this unique identifier already exists.',
        details: pgErr.constraint,
      },
    });
    return;
  }
  if (pgErr?.code === '23503') {
    res.status(400).json({
      success: false,
      error: {
        code: 'REFERENCE_CONSTRAINT',
        message: 'Referenced institutional record does not exist or cannot be removed while linked.',
        details: pgErr.constraint,
      },
    });
    return;
  }

  const error = err instanceof Error ? err : new Error(String(err));
  const diagnostic = err as {
    code?: string;
    hint?: string;
    schema?: string;
    table?: string;
    column?: string;
    constraint?: string;
  };
  const redact = (value: string | undefined) => value
    ?.replace(/(postgres(?:ql)?:\/\/)[^\s/@]+(?::[^\s/@]*)?@/gi, '$1[redacted]@')
    .replace(/\bBearer\s+[^\s,;"']+/gi, 'Bearer [redacted]')
    .replace(/((?:password|passwd|secret|access[_-]?token|refresh[_-]?token|authorization)\s*["']?\s*[:=]\s*["']?)[^"'\s,;}]+/gi, '$1[redacted]');
  console.error(JSON.stringify({
    level: 'error',
    event: 'unhandled_api_error',
    requestId: res.locals.requestId ?? null,
    method: req.method,
    route: `${req.baseUrl ?? ''}${req.route?.path ?? req.path}`,
    error: {
      name: error.name,
      message: redact(error.message),
      stack: redact(error.stack),
      code: diagnostic.code,
      hint: redact(diagnostic.hint),
      schema: diagnostic.schema,
      table: diagnostic.table,
      column: diagnostic.column,
      constraint: diagnostic.constraint,
    },
    institution: env.institutionName,
    userRole: req.authUser?.role ?? null,
    departmentScopeCount: req.authUser?.departmentIds.length ?? null,
  }));
  res.status(500).json({
    success: false,
    error: {
      code: 'INTERNAL_SERVER_ERROR',
      message: 'An unexpected institutional system error occurred.',
    },
  });
}
