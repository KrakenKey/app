import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { STATUS_CODES } from 'http';
import { Request, Response } from 'express';
import {
  CONNECTOR_KEY_ALGORITHM_NOT_ALLOWED,
  type ApiErrorResponse,
} from '@krakenkey/shared';

/** The plan limit fields of an exception body that are safe to return. */
function pickPlanLimitFields(
  body: Record<string, unknown>,
): Partial<ApiErrorResponse> {
  const out: Partial<ApiErrorResponse> = { code: 'plan_limit_exceeded' };
  // Infinity isn't JSON; an unlimited plan never reaches its limit anyway.
  if (typeof body.limit === 'number' && Number.isFinite(body.limit)) {
    out.limit = body.limit;
  }
  if (typeof body.current === 'number') out.current = body.current;
  if (typeof body.plan === 'string') {
    out.plan = body.plan as ApiErrorResponse['plan'];
  }
  if (typeof body.upgradeTo === 'string' || body.upgradeTo === null) {
    out.upgradeTo = body.upgradeTo as ApiErrorResponse['upgradeTo'];
  }
  return out;
}

/**
 * The fields of a connector_key_algorithm_not_allowed body that are safe to
 * return: the code and the list of accepted algorithm names.
 */
function pickKeyAlgorithmFields(
  body: Record<string, unknown>,
): Partial<ApiErrorResponse> {
  const out: Partial<ApiErrorResponse> = {
    code: CONNECTOR_KEY_ALGORITHM_NOT_ALLOWED,
  };
  if (
    Array.isArray(body.keyAlgorithms) &&
    body.keyAlgorithms.every((a) => typeof a === 'string')
  ) {
    out.keyAlgorithms = body.keyAlgorithms as string[];
  }
  return out;
}

/**
 * The status of an error Express's body parsers raise for a bad request, or
 * null for any other error. They fail before a route runs and pass on a plain
 * error, not an HttpException: 400 for a body that doesn't decompress, 413
 * for one that is too large, 415 for an unknown encoding or charset. (Nest
 * itself turns malformed JSON into a BadRequestException.)
 *
 * `expose` is how the `http-errors` package marks an error as the client's
 * fault, with a message meant for the client. Don't go by the status alone:
 * Stripe and Axios errors carry the 4xx an upstream API gave us, and those
 * are still our own 500.
 */
function clientErrorStatus(exception: unknown): number | null {
  if (!(exception instanceof Error)) return null;
  const { expose, status } = exception as {
    expose?: unknown;
    status?: unknown;
  };
  return expose === true &&
    typeof status === 'number' &&
    status >= 400 &&
    status < 500
    ? status
    : null;
}

/**
 * Global exception filter that catches all HTTP exceptions
 * and formats them consistently for the frontend
 */
@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    // Determine status code
    const clientError = clientErrorStatus(exception);
    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : (clientError ?? HttpStatus.INTERNAL_SERVER_ERROR);

    // Extract error message
    let message: string | string[] = 'Internal server error';
    // Plan limit details (code, limit, current, plan, upgradeTo), so clients
    // can tell a plan limit from other errors and name the next plan; or,
    // for a refused connector key algorithm, the code and the accepted ones.
    let codeFields: Partial<ApiErrorResponse> = {};
    // Standard reason phrase for the status, e.g. "Too Many Requests" for 429,
    // so exceptions built from a plain string still get the right label.
    let error = STATUS_CODES[status] ?? 'Internal Server Error';

    if (exception instanceof HttpException) {
      const exceptionResponse = exception.getResponse();

      if (typeof exceptionResponse === 'string') {
        message = exceptionResponse;
      } else if (typeof exceptionResponse === 'object') {
        const responseObj = exceptionResponse as any;
        message = responseObj.message || message;
        error = responseObj.error || error;
        if (responseObj.code === 'plan_limit_exceeded') {
          codeFields = pickPlanLimitFields(responseObj);
        } else if (responseObj.code === CONNECTOR_KEY_ALGORITHM_NOT_ALLOWED) {
          codeFields = pickKeyAlgorithmFields(responseObj);
        }
      }
    } else if (clientError !== null) {
      message = (exception as Error).message;
    }
    // Anything else is unexpected. Its message can hold SQL, hostnames or an
    // upstream service's answer, so it is only logged.

    // Log the error (useful for debugging)
    if (status >= 500) {
      this.logger.error(
        `${request.method} ${request.url}`,
        exception instanceof Error ? exception.stack : exception,
      );
    } else {
      this.logger.warn(
        `${request.method} ${request.url} - ${status} - ${message}`,
      );
    }

    // Send consistent error response
    const body: ApiErrorResponse = {
      statusCode: status,
      message,
      error,
      timestamp: new Date().toISOString(),
      path: request.url,
      ...codeFields,
    };
    response.status(status).json(body);
  }
}
