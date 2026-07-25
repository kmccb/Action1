import { randomBytes } from 'node:crypto';
import { generateTotpSecret, totpCode, totpProvisioningUri, currentStep } from '../auth/totp.ts';

/**
 * Generate the TOTP secret and cookie secret needed for a first-time setup, and
 * print the current code so the operator can confirm their authenticator app
 * agrees before locking themselves out.
 */
const account = process.argv[2] ?? 'admin';
const secret = generateTotpSecret();

process.stdout.write(`A1M_ADMIN_TOTP_SECRET='${secret}'\n`);
process.stdout.write(`A1M_COOKIE_SECRET='${randomBytes(32).toString('base64url')}'\n`);
process.stderr.write(`\nAdd to your authenticator app:\n  ${totpProvisioningUri(secret, account)}\n`);
process.stderr.write(`\nCurrent code (check your app shows the same): ${totpCode(secret, currentStep())}\n`);
