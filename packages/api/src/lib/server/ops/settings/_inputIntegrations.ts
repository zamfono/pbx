import { z } from 'zod';

import { MAX_PORT, SMTP_SECURITIES, SSO_PROVIDERS } from '@zamfono/shared';

const MIN_SMTP_CHECK_INTERVAL_S = 60;
const MAX_SMTP_CHECK_INTERVAL_S = 86_400;

/** The mail relay fields of `PATCH /settings` (§10.2, §11.4). */
export const mailInputFields = {
  smtpHost: z
    .string()
    .min(1)
    .nullish()
    .describe('The mail relay host; null: no mail is sent. Owner-only.'),
  smtpPort: z
    .number()
    .int()
    .min(1)
    .max(MAX_PORT)
    .optional()
    .describe('The mail relay port, 465 by default. Owner-only.'),
  smtpSecurity: z
    .enum(SMTP_SECURITIES)
    .optional()
    .describe(
      'tls (default) for implicit TLS, starttls to upgrade a plain connection. Owner-only.'
    ),
  smtpUser: z.string().nullish().describe('The mail relay user. Owner-only.'),
  smtpPassword: z
    .string()
    .nullish()
    .describe(
      'The mail relay password; write-only, read as smtpPasswordSet; null clears it. Owner-only.'
    ),
  mailFrom: z
    .email()
    .nullish()
    .describe(
      'Sender address of every mail, a plain address such as no-reply@example.com; the relay must be allowed to send for its domain; null: no mail. Owner-only.'
    ),
  smtpCheckIntervalS: z
    .number()
    .int()
    .min(MIN_SMTP_CHECK_INTERVAL_S)
    .max(MAX_SMTP_CHECK_INTERVAL_S)
    .nullish()
    .describe(
      'Seconds between background checks of the mail relay, 60 to 86400, 900 by default; null: none besides those at start and after a relay change. Owner-only.'
    )
};

/** The single sign-on fields of `PATCH /settings` (§5.2, §11.4). */
export const ssoInputFields = {
  ssoProvider: z
    .enum(SSO_PROVIDERS)
    .nullish()
    .describe(
      'Single sign-on provider: microsoft, google or a generic oidc; null: local passwords only. Owner-only.'
    ),
  ssoLabel: z
    .string()
    .nullish()
    .describe('Sign-in button text, required for oidc. Owner-only.'),
  ssoIssuer: z
    .string()
    .nullish()
    .describe(
      'The OIDC issuer URL, required for oidc and preset for microsoft and google. Owner-only.'
    ),
  ssoClientId: z
    .string()
    .nullish()
    .describe(
      'The OIDC client id, required whenever a provider is set. Owner-only.'
    ),
  ssoTenantId: z
    .string()
    .nullish()
    .describe(
      "The customer's Entra tenant id, required for microsoft, so no other tenant's tokens are accepted. Owner-only."
    ),
  ssoAllowedDomain: z
    .string()
    .nullish()
    .describe('Only accounts of this mail domain may sign in. Owner-only.'),
  ssoClientSecret: z
    .string()
    .nullish()
    .describe(
      'The OIDC client secret; write-only, read as ssoClientSecretSet; null clears it. Owner-only.'
    )
};

/** The Ringotel fields of `PATCH /settings` (§10.4, §11.4). */
export const ringotelInputFields = {
  ringotelMaxRegs: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      'Registrations per Ringotel user, 3 by default; Ringotel setup sets the package value. Owner-only.'
    ),
  ringotelApiToken: z
    .string()
    .nullish()
    .describe(
      'The Ringotel Admin API bearer token; write-only, read as ringotelApiTokenSet; null clears it. Owner-only.'
    )
};
