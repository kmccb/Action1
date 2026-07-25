/**
 * RustDesk's mobile URI scheme accepts several shapes; `rustdesk://<id>` is the
 * one confirmed to work from a cold start on both iOS and Android.
 *
 * The scheme cannot carry a password — that's why unattended sessions surface a
 * copy button in the UI instead of a single tap-to-connect.
 */
export function rustdeskDeepLink(rustdeskId: string): string {
  return `rustdesk://${encodeURIComponent(rustdeskId)}`;
}

/**
 * Alphabet for one-time session passwords: no 0/O/1/l/I, because the operator
 * may end up reading it aloud or typing it on a phone keyboard.
 */
export const PASSWORD_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';

export const PASSWORD_LENGTH = 14;
