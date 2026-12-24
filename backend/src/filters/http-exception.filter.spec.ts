import {
  HttpException,
  HttpStatus,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { QueryFailedError } from 'typeorm';
import { HttpExceptionFilter } from './http-exception.filter';

describe('HttpExceptionFilter', () => {
  let filter: HttpExceptionFilter;
  let mockResponse: any;
  let mockRequest: any;
  let mockHost: any;

  beforeEach(() => {
    filter = new HttpExceptionFilter();

    mockResponse = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
      getHeader: jest.fn(),
      setHeader: jest.fn(),
    };
    mockRequest = {
      method: 'GET',
      url: '/test',
    };
    mockHost = {
      switchToHttp: () => ({
        getResponse: () => mockResponse,
        getRequest: () => mockRequest,
      }),
    };
  });

  it('handles HttpException with string response', () => {
    const exception = new HttpException('Not found', HttpStatus.NOT_FOUND);

    filter.catch(exception, mockHost);

    expect(mockResponse.status).toHaveBeenCalledWith(404);
    expect(mockResponse.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 404,
        message: 'Not found',
        error: 'Not Found',
        path: '/test',
      }),
    );
  });

  describe('outages', () => {
    const terminated = new Error('Connection terminated unexpectedly');

    it('answers 503 with Retry-After and no internals', () => {
      const refused = Object.assign(
        new Error('connect ECONNREFUSED 10.0.0.5:5432'),
        { code: 'ECONNREFUSED', syscall: 'connect' },
      );
      filter.catch(refused, mockHost);

      expect(mockResponse.status).toHaveBeenCalledWith(503);
      expect(mockResponse.setHeader).toHaveBeenCalledWith('Retry-After', 5);
      expect(mockResponse.json).toHaveBeenCalledWith({
        statusCode: 503,
        message: 'The service is temporarily unavailable. Try again shortly.',
        error: 'Service Unavailable',
        timestamp: expect.any(String),
        path: '/test',
      });
    });

    it('covers a query that was cut off', () => {
      filter.catch(new QueryFailedError('SELECT 1', [], terminated), mockHost);
      expect(mockResponse.status).toHaveBeenCalledWith(503);
    });

    it('logs one line without a stack', () => {
      const error = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      filter.catch(terminated, mockHost);
      expect(error.mock.calls).toEqual([
        ['GET /test - 503 - Connection terminated unexpectedly'],
      ]);
      error.mockRestore();
    });

    it('keeps a query error a 500', () => {
      const syntax = Object.assign(new Error('syntax error'), {
        code: '42601',
      });
      filter.catch(new QueryFailedError('SELEC', [], syntax), mockHost);
      expect(mockResponse.status).toHaveBeenCalledWith(500);
      expect(mockResponse.setHeader).not.toHaveBeenCalled();
    });

    it('adds Retry-After to any 503, but keeps one that is set', () => {
      const unavailable = new HttpException('Unavailable', 503);
      filter.catch(unavailable, mockHost);
      expect(mockResponse.setHeader).toHaveBeenCalledTimes(1);

      mockResponse.getHeader.mockReturnValue('30');
      filter.catch(unavailable, mockHost);
      expect(mockResponse.setHeader).toHaveBeenCalledTimes(1);
    });
  });

  it('labels a string-message 429 as Too Many Requests', () => {
    const exception = new HttpException(
      'Too many failed API key attempts. Try again later.',
      HttpStatus.TOO_MANY_REQUESTS,
    );

    filter.catch(exception, mockHost);

    expect(mockResponse.status).toHaveBeenCalledWith(429);
    expect(mockResponse.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 429,
        error: 'Too Many Requests',
      }),
    );
  });

  it('handles HttpException with object response', () => {
    const exception = new BadRequestException('Validation failed');

    filter.catch(exception, mockHost);

    expect(mockResponse.status).toHaveBeenCalledWith(400);
    expect(mockResponse.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 400,
        message: 'Validation failed',
      }),
    );
  });

  it('passes plan limit details on, so clients can name the next plan', () => {
    filter.catch(
      new HttpException(
        {
          message: 'Connector limit reached',
          code: 'plan_limit_exceeded',
          limit: 1,
          current: 1,
          plan: 'free',
          upgradeTo: 'pro',
          internal: 'not for clients',
        },
        402,
      ),
      mockHost,
    );

    const body = mockResponse.json.mock.calls[0][0];
    expect(body).toMatchObject({
      statusCode: 402,
      message: 'Connector limit reached',
      code: 'plan_limit_exceeded',
      limit: 1,
      current: 1,
      plan: 'free',
      upgradeTo: 'pro',
    });
    expect(body).not.toHaveProperty('internal');
  });

  it('leaves out an unlimited limit and the fields of other errors', () => {
    filter.catch(
      new HttpException(
        { message: 'x', code: 'plan_limit_exceeded', limit: Infinity },
        402,
      ),
      mockHost,
    );
    expect(mockResponse.json.mock.calls[0][0]).not.toHaveProperty('limit');

    filter.catch(
      new HttpException({ message: 'y', code: 'other', limit: 3 }, 400),
      mockHost,
    );
    const body = mockResponse.json.mock.calls[1][0];
    expect(body).not.toHaveProperty('code');
    expect(body).not.toHaveProperty('limit');
  });

  it('keeps the code and accepted algorithms of a refused connector key algorithm', () => {
    filter.catch(
      new HttpException(
        {
          message: 'Ed25519 connector keys are no longer accepted',
          error: 'Forbidden',
          code: 'connector_key_algorithm_not_allowed',
          keyAlgorithms: ['ecdsa-p384'],
          limit: 3,
        },
        403,
      ),
      mockHost,
    );
    const body = mockResponse.json.mock.calls[0][0];
    expect(body).toMatchObject({
      statusCode: 403,
      code: 'connector_key_algorithm_not_allowed',
      keyAlgorithms: ['ecdsa-p384'],
    });
    expect(body).not.toHaveProperty('limit');
  });

  it('answers 500 without the message of an unexpected error', () => {
    const exception = new TypeError(
      'connect ECONNREFUSED 172.25.0.4:5432 (user kk_app)',
    );

    filter.catch(exception, mockHost);

    expect(mockResponse.status).toHaveBeenCalledWith(500);
    expect(mockResponse.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 500,
        message: 'Internal server error',
        error: 'Internal Server Error',
      }),
    );
  });

  it('uses the status of an error body-parser raises for a bad request', () => {
    // What it passes on for a body that doesn't decompress
    const exception = Object.assign(new Error('incorrect header check'), {
      code: 'Z_DATA_ERROR',
      expose: true,
      status: 400,
      statusCode: 400,
    });

    filter.catch(exception, mockHost);

    expect(mockResponse.status).toHaveBeenCalledWith(400);
    expect(mockResponse.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 400,
        message: 'incorrect header check',
        error: 'Bad Request',
      }),
    );
  });

  it.each([
    ['a 4xx from an upstream API', { status: 404, statusCode: 404 }],
    ['a hidden 4xx', { expose: false, status: 404, statusCode: 404 }],
    ['an exposed 5xx', { expose: true, status: 503, statusCode: 503 }],
  ])('keeps an error with %s a 500', (_name, props) => {
    filter.catch(Object.assign(new Error('x'), props), mockHost);

    expect(mockResponse.status).toHaveBeenCalledWith(500);
  });

  describe('a value the database refuses', () => {
    const refused = (code: string, message: string) =>
      new QueryFailedError(
        'SELECT 1',
        [],
        Object.assign(new Error(message), { code }),
      );

    it.each([
      ['22P02', 'invalid input syntax for type uuid: "nope"', 'nope'],
      ['22P02', 'invalid input syntax for type integer: "NaN"', 'nope'],
      ['22P02', 'invalid input syntax for type integer: "1.5"', '1.5'],
      [
        '22003',
        'value "99999999999" is out of range for type integer',
        '99999999999',
      ],
    ])(
      'is a 400 when it is the id in the URL (%s, %s)',
      (code, message, id) => {
        mockRequest.params = { id };

        filter.catch(refused(code, message), mockHost);

        expect(mockResponse.status).toHaveBeenCalledWith(400);
        expect(mockResponse.json).toHaveBeenCalledWith(
          expect.objectContaining({
            message: 'The id in the URL is not valid',
            error: 'Bad Request',
          }),
        );
      },
    );

    it.each([
      ['a value that is not in the URL', '22P02', 'type uuid: "other"'],
      ['NaN with a numeric id', '22P02', 'type integer: "NaN"'],
      ['another database error', '23505', 'duplicate key "7"'],
    ])('stays a 500 for %s', (_name, code, message) => {
      mockRequest.params = { id: '7' };

      filter.catch(refused(code, message), mockHost);

      expect(mockResponse.status).toHaveBeenCalledWith(500);
      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Internal server error' }),
      );
    });
  });

  it('handles unknown exceptions (non-Error)', () => {
    filter.catch('string error', mockHost);

    expect(mockResponse.status).toHaveBeenCalledWith(500);
    expect(mockResponse.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 500,
        message: 'Internal server error',
      }),
    );
  });

  it('includes timestamp and path in response', () => {
    filter.catch(new BadRequestException('test'), mockHost);

    const body = mockResponse.json.mock.calls[0][0];
    expect(body.timestamp).toBeDefined();
    expect(body.path).toBe('/test');
  });
});
