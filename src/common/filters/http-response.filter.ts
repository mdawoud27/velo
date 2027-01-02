import { ArgumentsHost, Catch, ExceptionFilter, HttpException } from '@nestjs/common';
import { Response } from 'express';
import { STATUS_CODE_MAP } from '../constants';

@Catch(HttpException)
export class HttpResponseFilter implements ExceptionFilter {
  catch(exception: HttpException, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const status = exception.getStatus();
    const timestamp = new Date().toLocaleString('en-US', {
      dateStyle: 'full',
      timeStyle: 'long',
    });

    const exceptionResponse = exception.getResponse();

    if (
      typeof exceptionResponse === 'object' &&
      exceptionResponse !== null &&
      'error' in exceptionResponse &&
      typeof (exceptionResponse as Record<string, unknown>).error === 'object' &&
      (exceptionResponse as Record<string, unknown>).error !== null
    ) {
      return response.status(status).json({
        success: false,
        ...(exceptionResponse as Record<string, unknown>),
        timestamp,
      });
    }

    const rawMessage =
      typeof exceptionResponse === 'string'
        ? exceptionResponse
        : (exceptionResponse as Record<string, unknown>).message;

    response.status(status).json({
      success: false,
      error: {
        code: STATUS_CODE_MAP[status] ?? 'HTTP_ERROR',
        message: typeof rawMessage === 'string' ? rawMessage : 'An error occurred',
      },
      timestamp,
    });
  }
}
