import { HttpException, HttpStatus, BadRequestException } from '@nestjs/common';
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
