import { ArgumentsHost, Catch, ExceptionFilter, HttpStatus, Logger } from '@nestjs/common';
import { Response } from 'express';
import { STATUS_CODE_MAP } from '../constants';

interface StatusBearingError {
  statusCode?: unknown;
  status?: unknown;
}

function httpStatusOf(exception: unknown): number {
  if (typeof exception !== 'object' || exception === null) return HttpStatus.INTERNAL_SERVER_ERROR;

  const candidate = exception as StatusBearingError;
  const status = typeof candidate.statusCode === 'number' ? candidate.statusCode : candidate.status;

  return typeof status === 'number' && status >= 400 && status <= 599
    ? status
    : HttpStatus.INTERNAL_SERVER_ERROR;
}

/**
 * Last resort for anything that is not an HttpException or a known Prisma error.
 * Without it Nest answers { statusCode, message }, the only response in the API
 * that is not the standard envelope.
 * Errors that carry their own 4xx status (Express body-parser's 413, for one)
 * keep that status; only genuinely unexpected failures become 500.
 * Register it FIRST in AppModule: filters are matched from the last registered
 * backwards, so first here means checked last.
 */
@Catch()
export class UnhandledExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(UnhandledExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<Response>();
    const status = httpStatusOf(exception);

    this.logger.error(
      exception instanceof Error ? (exception.stack ?? exception.message) : String(exception),
    );

    response.status(status).json({
      success: false,
      error: {
        code: STATUS_CODE_MAP[status] ?? 'HTTP_ERROR',
        message: 'An error occurred',
      },
      timestamp: new Date().toLocaleString('en-US', {
        dateStyle: 'full',
        timeStyle: 'long',
      }),
    });
  }
}
