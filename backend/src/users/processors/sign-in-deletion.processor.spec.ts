import { ConfigService } from '@nestjs/config';
import { SignInDeletionProcessor } from './sign-in-deletion.processor';

describe('SignInDeletionProcessor', () => {
  const data = { userId: 'uid-1', email: 'a@example.com' };
  const users = { existsBy: jest.fn() };
  const signIn = { delete: jest.fn() };
  const email = { sendOpsNotification: jest.fn() };
  const processor = (env: Record<string, string> = {}) =>
    new SignInDeletionProcessor(
      users as any,
      signIn as any,
      email as any,
      new ConfigService(env),
    );

  beforeEach(() => jest.resetAllMocks());

  it('deletes the sign-in account once the user is gone', async () => {
    users.existsBy.mockResolvedValue(false);
    await processor().process({ data } as any);
    expect(signIn.delete).toHaveBeenCalledWith(data);
  });

  it('keeps it when the user still exists or signed in again', async () => {
    users.existsBy.mockResolvedValue(true);
    await processor().process({ data } as any);
    expect(signIn.delete).not.toHaveBeenCalled();
  });

  it('tells the operator only after the last attempt', async () => {
    const p = processor({ KK_OPS_NOTIFY_EMAIL: 'ops@example.com' });

    await p.onFailed({ data } as any, new Error('down'));
    expect(email.sendOpsNotification).not.toHaveBeenCalled();

    await p.onFailed({ data, finishedOn: 1 } as any, new Error('down'));
    const [to, subject, text] = email.sendOpsNotification.mock.calls[0];
    expect(to).toBe('ops@example.com');
    // The subject is logged
    expect(subject).not.toContain(data.email);
    expect(text).toContain('Reason: down');
  });

  it('does not fail when the notice cannot be sent', async () => {
    email.sendOpsNotification.mockRejectedValue(new Error('smtp'));
    await expect(
      processor({ KK_OPS_NOTIFY_EMAIL: 'ops@example.com' }).onFailed(
        { data, finishedOn: 1 } as any,
        new Error('down'),
      ),
    ).resolves.toBeUndefined();
  });
});
