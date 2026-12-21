import * as env from '$app/env/private';
import { form } from '$app/server';
import { z } from 'zod';

import { loadBranding } from '#lib/server/auth/branding.js';
import { getDb } from '#lib/server/db.js';
import { enterSecret, secretPageEntry } from '#lib/server/secretEntry.js';
import { originFromEnv } from '#lib/server/stackAddress.js';

/** `link` is the secret link the page was opened at, whose token authorizes the entry; `_value`
 *  is the secret, its leading underscore keeping SvelteKit from sending it back to the page. */
const SecretPayloadSchema = z.object({
  link: z.string(),
  _value: z.string().min(1)
});

/** A submission's outcome: the value was kept, or the link no longer opens. */
export type SecretOutcome = { saved: true } | { refusal: string };

/** The secret page's form (§10.5 "Secrets"): keeps the value for the entry the link opens. */
export const save = form(
  SecretPayloadSchema,
  async ({ link, _value: value }): Promise<SecretOutcome> => {
    const db = getDb();
    const page = await secretPageEntry(
      { db, jwtSecret: env.JWT_SECRET },
      new URL(link, originFromEnv())
    );
    if (page && enterSecret(page.id, page.owner, value)) {
      return { saved: true };
    }
    return { refusal: (await loadBranding(db)).dictionary.secret.expired };
  }
);
