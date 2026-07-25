import { createInterface } from 'node:readline/promises';
import { hashPassword } from '../auth/password.ts';

/**
 * Produce the value for A1M_ADMIN_PASSWORD_HASH.
 *
 * Reads from stdin rather than argv so the password does not end up in shell
 * history or the process list.
 */
async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const password = await rl.question('Password: ');
  const confirm = await rl.question('Confirm: ');
  rl.close();

  if (password !== confirm) {
    process.stderr.write('Passwords did not match.\n');
    process.exit(1);
  }
  if (password.length < 12) {
    process.stderr.write('Use at least 12 characters — this is the only thing between a phone and your fleet.\n');
    process.exit(1);
  }

  process.stderr.write('\nAdd this to your .env:\n\n');
  process.stdout.write(`A1M_ADMIN_PASSWORD_HASH='${await hashPassword(password)}'\n`);
}

void main();
