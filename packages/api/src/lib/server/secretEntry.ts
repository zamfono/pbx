/**
 * Secrets over MCP (§10.5 "Secrets"): a password or API key the person types on the stack's own
 * page rather than into a chat. `zamfono.secret` opens an entry and hands the assistant its
 * reference, `zsr_<id>`, and the page at `/secret/<id>` takes the value; a tool call then carries
 * the reference where the value goes, and it is swapped for the value before the operation runs,
 * in a secret field only, since a secret field is write-only and the value never reaches a reply.
 *
 * Entries live in `api`'s memory alone, as a voice bot's session tokens live in `core`'s (§3.1):
 * a restart drops them, and the person enters the value again.
 */
import { randomBytes } from 'node:crypto';

import {
  HTTP_CONFLICT,
  HTTP_UNPROCESSABLE_CONTENT,
  isRecord
} from '@zamfono/shared';

import { authenticateLink, type BearerDeps } from './auth/bearer.js';
import { OpError } from './ops/types.js';

/** The path prefix of every secret page. */
export const SECRET_PREFIX = '/secret';
/** How long an entry takes a value and its reference stands for it, after which the entry and
 *  its value are deleted: the person may first have to fetch the key from another system. */
export const SECRET_TTL_MS = 600_000;
const ID_BYTES = 32;
const REF = /^zsr_(?<id>[A-Za-z0-9_-]{43})$/u;
/**
 * The input fields a value stands in for a reference: every write-only secret an operation takes
 * (§5.4), the members of a backup target's `secret` object, and the `value` of a header marked
 * `secret` (§10.6 "Request headers").
 */
const SECRET_FIELDS = new Set([
  'password',
  'secret',
  'smtpPassword',
  'ssoClientSecret',
  'ringotelApiToken'
]);

/** Who opened an entry: only the same user through the same OAuth client uses its reference. */
export type SecretOwner = { userId: string; clientId: string | null };
type Entry = SecretOwner & {
  label: string;
  value: string | null;
  expiresAtMs: number;
};

const entries = new Map<string, Entry>();

/** The live entry `id` of `owner`; `null` for one that has expired, been used, or is another's. */
function ownEntry(id: string, owner: SecretOwner): Entry | null {
  const entry = entries.get(id);
  return entry &&
    entry.expiresAtMs > Date.now() &&
    entry.userId === owner.userId &&
    entry.clientId === owner.clientId
    ? entry
    : null;
}

/** The reference an assistant passes for entry `id`. */
export function secretRef(id: string): string {
  return `zsr_${id}`;
}

/** Opens an entry for `owner` asking for `label`; its id is 256 random bits. */
export function openSecretEntry(
  owner: SecretOwner,
  label: string
): { id: string; expiresAtMs: number } {
  const id = randomBytes(ID_BYTES).toString('base64url');
  const expiresAtMs = Date.now() + SECRET_TTL_MS;
  entries.set(id, { ...owner, label, value: null, expiresAtMs });
  // The value leaves memory at expiry, not merely stops being used; `unref` keeps the timer from
  // holding the process open at shutdown.
  setTimeout(() => entries.delete(id), SECRET_TTL_MS).unref();
  return { id, expiresAtMs };
}

/** Entry `id` of `owner` as the tool and the page read it; `null` once it is gone. */
export function secretEntry(
  id: string,
  owner: SecretOwner
): { label: string; entered: boolean; expiresAtMs: number } | null {
  const entry = ownEntry(id, owner);
  return (
    entry && {
      label: entry.label,
      entered: entry.value !== null,
      expiresAtMs: entry.expiresAtMs
    }
  );
}

/** Stores `value` in entry `id` of `owner`, replacing one entered before; `false` once the
 *  entry is gone. */
export function enterSecret(
  id: string,
  owner: SecretOwner,
  value: string
): boolean {
  const entry = ownEntry(id, owner);
  if (!entry) {
    return false;
  }
  entry.value = value;
  return true;
}

/**
 * The entry a secret page's link `url` opens (`/secret/<id>`), the person's own, with the name of
 * the OAuth client that asked; `null` for a failing token (expired, another page's, another kind)
 * or an entry that is gone.
 */
export async function secretPageEntry(
  deps: BearerDeps,
  url: URL
): Promise<{
  id: string;
  owner: SecretOwner;
  label: string;
  clientName: string | null;
} | null> {
  if (!url.pathname.startsWith(`${SECRET_PREFIX}/`)) {
    return null;
  }
  const auth = await authenticateLink(deps, 'secret', url);
  if (!auth) {
    return null;
  }
  const id = url.pathname.slice(SECRET_PREFIX.length + 1);
  const owner = { userId: auth.actor.id, clientId: auth.clientId ?? null };
  const entry = ownEntry(id, owner);
  return (
    entry && {
      id,
      owner,
      label: entry.label,
      clientName: auth.clientName ?? null
    }
  );
}

/** Closes the entries `ids`: a reference is used once, by the call that succeeded with it. */
export function closeSecretEntries(ids: Iterable<string>): void {
  for (const id of ids) {
    entries.delete(id);
  }
}

/**
 * `args` with every reference of `owner`'s replaced by its value, and the entries used; refused
 * with 422 for a reference outside a secret field, which would put the value where a reply shows
 * it, or one that is unknown, expired or another's, and with 409 for one whose value the person
 * has not entered yet.
 */
export function resolveSecretRefs(
  args: Record<string, unknown>,
  owner: SecretOwner
): { args: Record<string, unknown>; used: Set<string> } {
  const used = new Set<string>();
  const resolve = (value: unknown, secret: boolean): unknown => {
    if (typeof value === 'string') {
      const id = REF.exec(value)?.groups?.id;
      if (id === undefined) {
        return value;
      }
      if (!secret) {
        throw new OpError(
          HTTP_UNPROCESSABLE_CONTENT,
          'a secret reference stands only in a secret field'
        );
      }
      const entry = ownEntry(id, owner);
      if (!entry) {
        throw new OpError(
          HTTP_UNPROCESSABLE_CONTENT,
          'the secret reference has expired or was used; call zamfono.secret again'
        );
      }
      if (entry.value === null) {
        throw new OpError(
          HTTP_CONFLICT,
          'the person has not entered the secret yet; ask them to save it on the page, then call again'
        );
      }
      used.add(id);
      return entry.value;
    }
    if (Array.isArray(value)) {
      return value.map(item => resolve(item, secret));
    }
    if (isRecord(value)) {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          resolve(
            item,
            secret ||
              SECRET_FIELDS.has(key) ||
              (key === 'value' && value.secret === true)
          )
        ])
      );
    }
    return value;
  };
  return {
    args: resolve(args, false) as Record<string, unknown>,
    used
  };
}
