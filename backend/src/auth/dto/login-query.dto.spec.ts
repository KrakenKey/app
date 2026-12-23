import { ValidationPipe } from '@nestjs/common';
import { LoginQueryDto, RegisterQueryDto } from './login-query.dto';

const pipe = new ValidationPipe({ whitelist: true, transform: true });

describe('RegisterQueryDto', () => {
  // A broken campaign link must never stop someone from signing up.
  it.each([
    [{ ref: 'Reddit/My Post' }, 'reddit/my-post'],
    [{ ref: 'a'.repeat(500) }, 'a'.repeat(64)],
    [{ ref: '' }, undefined],
    [{ ref: '???' }, undefined],
    [{ ref: ['a', 'b'] }, undefined],
    [{ ref: { a: 'b' } }, undefined],
    [{}, undefined],
  ])('accepts %j', async (query, ref) => {
    const dto = (await pipe.transform(query, {
      type: 'query',
      metatype: RegisterQueryDto,
    })) as RegisterQueryDto;
    expect(dto.ref).toBe(ref);
  });
});

describe('LoginQueryDto', () => {
  it('takes source and ref together', async () => {
    await expect(
      pipe.transform(
        { source: 'microsoft', ref: 'CLI' },
        { type: 'query', metatype: LoginQueryDto },
      ),
    ).resolves.toEqual({ source: 'microsoft', ref: 'cli' });
  });

  it('still refuses an unknown source', async () => {
    await expect(
      pipe.transform(
        { source: 'other', ref: 'cli' },
        { type: 'query', metatype: LoginQueryDto },
      ),
    ).rejects.toThrow();
  });
});
