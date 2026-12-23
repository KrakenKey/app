import { toast } from './toast';

/**
 * Copies text and says whether it worked. Some of what is copied is shown only
 * once (API keys, private keys), so a failed copy must not look like a success.
 */
export async function copyToClipboard(
  text: string,
  successMessage = 'Copied to clipboard!',
): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Blocked by the browser or a policy, or no clipboard access at all
    toast.error('Could not copy. Select the text and copy it yourself.');
    return false;
  }
  toast.success(successMessage);
  return true;
}
