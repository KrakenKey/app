import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyToClipboard } from './clipboard';
import { toast } from './toast';

vi.mock('./toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

function stubClipboard(clipboard: unknown) {
  vi.stubGlobal('navigator', { clipboard });
}

describe('copyToClipboard', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('says so once the text is copied', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubClipboard({ writeText });

    await expect(copyToClipboard('kk_secret', 'Key copied')).resolves.toBe(
      true,
    );
    expect(writeText).toHaveBeenCalledWith('kk_secret');
    expect(toast.success).toHaveBeenCalledWith('Key copied');
  });

  it.each([
    [
      'the browser refuses',
      { writeText: vi.fn().mockRejectedValue(new Error('NotAllowedError')) },
    ],
    ['there is no clipboard', undefined],
  ])('reports a failure when %s', async (_, clipboard) => {
    stubClipboard(clipboard);

    await expect(copyToClipboard('kk_secret')).resolves.toBe(false);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledOnce();
  });
});
