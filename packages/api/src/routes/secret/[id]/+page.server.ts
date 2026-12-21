import * as env from '$app/env/private';

import { getDb } from '#lib/server/db.js';
import { secretPageEntry } from '#lib/server/secretEntry.js';

import type { PageServerLoad } from './$types.js';

/**
 * A secret link opened in a browser (§10.5 "Secrets"): what the assistant asks for and the field
 * to enter it in while the link opens, else the page's expired-link message.
 */
export const load: PageServerLoad = async ({ url, setHeaders }) => {
  // RFC 6750 §2.3: a response to a request whose token is in the URI is kept from shared caches.
  setHeaders({ 'cache-control': 'private' });
  const page = await secretPageEntry(
    { db: getDb(), jwtSecret: env.JWT_SECRET },
    url
  );
  return page
    ? { live: true, label: page.label, clientName: page.clientName }
    : { live: false, label: null, clientName: null };
};
