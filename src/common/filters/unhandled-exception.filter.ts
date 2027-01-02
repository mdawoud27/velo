import { ArgumentsHost, Catch, ExceptionFilter, HttpStatus, Logger } from '@nestjs/common';
import { Response } from 'express';

/**
 * Last resort for anything that is not an HttpException or a known Prisma error.
 * Without it Nest answers { statusCode, message }, the only response in the API
 * that is not the standard envelope.
 * Register it FIRST in AppModule: filters are matched from the last registered
 * backwards, so first here means checked last.
 */
@Catch()
export class UnhandledExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(UnhandledExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<Response>();

    this.logger.error(
      exception instanceof Error ? (exception.stack ?? exception.message) : String(exception),
    );

    response.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      success: false,
      error: { code: 'INTERNAL_SERVER_ERROR', message: 'An error occurred' },
      timestamp: new Date().toLocaleString('en-US', {
        dateStyle: 'full',
        timeStyle: 'long',
      }),
    });
  }
}
