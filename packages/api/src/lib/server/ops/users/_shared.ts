import type { Selectable } from 'kysely';
import { z } from 'zod';

import {
  findMeColumn,
  findMeSchema,
  HTTP_CONFLICT,
  HTTP_UNPROCESSABLE_CONTENT,
  isE164,
  mfaMethods,
  USER_ROLES,
  type DB,
  type Db,
  type FindMeLeg
} from '@zamfono/shared';

import { mfaOut } from '#lib/server/auth/mfa/status.js';

import { assertNoLiveHolder } from '../liveHolder.js';
import { mailboxMaxMessagesField } from '../mailbox.js';
import { liveRow } from '../rows.js';
import { logLevelOutputFields, logLevelWire } from '../settings/logLevel.js';
import { timeoutSeconds } from '../timeoutInput.js';
import { OpError, type Context } from '../types.js';
import { accountLockedUntil } from './_accountLock.js';
import { userExtension } from './_extensions.js';

/** A `users` row as Kysely's `CamelCasePlugin` maps it (§11.2). */
export type UserRow = Selectable<DB['users']>;

/** The user extension's meaning (§11.2 `extensions`). */
export const EXTENSION_DESCRIPTION =
  "The internal number colleagues dial, digits of the tenant's fixed extension length; null for none: no devices, no ring groups, not dialable. A user has an e-mail, an extension or both.";

/** The user e-mail's meaning (§5.2, §11.2 `users`). */
export const EMAIL_DESCRIPTION =
  'Where the set-password link and mail go, and the login; null for none: a phone-only user, role user, who cannot log in. A user has an e-mail, an extension or both.';

/** The call-handling fields `users.create` and `users.update` share, each optional (§11.2 `users`). */
export const userCallFields = {
  ringTimeoutS: timeoutSeconds
    .optional()
    .describe(
      "Seconds the user's devices ring before the noAnswer rule applies; 25 by default; self-service."
    ),
  clir: z
    .boolean()
    .nullish()
    .describe(
      'Withholds the number on outbound calls; null inherits from the trunk, then settings.clir; self-service.'
    ),
  rejectAnonymous: z
    .boolean()
    .nullish()
    .describe(
      'Refuses callers who withhold their number; null follows settings.rejectAnonymous; self-service.'
    ),
  recordCalls: z
    .boolean()
    .optional()
    .describe(
      "Records this user's calls; admin-set (see zamfono.help recording-consent)."
    ),
  notifyMissedCalls: z
    .boolean()
    .optional()
    .describe(
      'Sends an e-mail per missed inbound call; on by default; self-service.'
    ),
  mailboxEnabled: z
    .boolean()
    .optional()
    .describe(
      'Gives the user a voicemail box, where an absent forward rule sends the call; on by default.'
    ),
  ...mailboxMaxMessagesField
};

/** A user's wire shape (§10.3), as `toUserOut` assembles it: never the password hash. */
export const userOut = z
  .object({
    id: z.string(),
    name: z.string(),
    email: z.string().nullable().describe(EMAIL_DESCRIPTION),
    role: z.enum(USER_ROLES),
    extension: z.string().nullable().describe(EXTENSION_DESCRIPTION),
    ringTimeoutS: z.number(),
    dnd: z.boolean(),
    findMe: findMeSchema,
    callerIdDidId: z.string().nullable(),
    clir: z.boolean().nullable(),
    rejectAnonymous: z.boolean().nullable(),
    recordCalls: z.boolean(),
    notifyMissedCalls: z.boolean(),
    mailboxEnabled: z.boolean(),
    mailboxAudioId: z.string().nullable(),
    mailboxMaxMessages: z.number().nullable(),
    ...logLevelOutputFields,
    lockedUntil: z
      .string()
      .nullable()
      .describe(
        'When an active login lock on this account (§5.5) expires, ISO 8601; null while unlocked.'
      ),
    mfa: mfaOut,
    createdAt: z.string()
  })
  .meta({ id: 'User' });
export type UserOut = z.infer<typeof userOut>;

/** Assembles the wire shape of a user from its row and extension (§10.3); never the password hash. */
export async function toUserOut(db: Db, row: UserRow): Promise<UserOut> {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    extension: await userExtension(db, row.id),
    ringTimeoutS: row.ringTimeoutS,
    dnd: row.dnd === 1,
    findMe: findMeColumn.decode(row.findMeJson),
    callerIdDidId: row.callerIdDidId,
    clir: row.clir === null ? null : row.clir === 1,
    rejectAnonymous:
      row.rejectAnonymous === null ? null : row.rejectAnonymous === 1,
    recordCalls: row.recordCalls === 1,
    notifyMissedCalls: row.notifyMissedCalls === 1,
    mailboxEnabled: row.mailboxEnabled === 1,
    mailboxAudioId: row.mailboxAudioId,
    mailboxMaxMessages: row.mailboxMaxMessages,
    ...logLevelWire(row),
    lockedUntil: row.email === null ? null : accountLockedUntil(row.email),
    mfa: await mfaMethods(db, row.id),
    createdAt: row.createdAt
  };
}

/**
 * Throws `OpError(409)` when `user` is the tenant's last live owner who can log in, one with a
 * local password: owners are never demoted or soft-deleted below one (§5.2, §5.3, §5.9, §10.3).
 * An owner who has not set a password yet keeps nobody in, so removing them is never refused.
 */
export async function assertNotLastOwner(
  db: Db,
  user: Pick<UserRow, 'id' | 'role' | 'passwordHash'>
): Promise<void> {
  if (user.role !== 'owner' || user.passwordHash === null) {
    return;
  }
  const other = await db
    .selectFrom('users')
    .select('id')
    .where('role', '=', 'owner')
    .where('passwordHash', 'is not', null)
    .where('deletedAt', 'is', null)
    .where('id', '<>', user.id)
    .executeTakeFirst();
  if (!other) {
    throw new OpError(HTTP_CONFLICT, "cannot remove the tenant's last owner");
  }
}

/** Throws `OpError(422)` for a `callerIdDidId` that is not a live, numeric DID (§9.4 "Caller-ID"). */
export async function assertCallerIdDidValid(
  db: Db,
  id: string
): Promise<void> {
  const did = await db
    .selectFrom('dids')
    .select(['id', 'number'])
    .where('id', '=', id)
    .where('deletedAt', 'is', null)
    .executeTakeFirst();
  if (!did) {
    throw new OpError(
      HTTP_UNPROCESSABLE_CONTENT,
      `unknown or deleted DID: ${id}`
    );
  }
  if (!isE164(did.number)) {
    throw new OpError(
      HTTP_UNPROCESSABLE_CONTENT,
      `callerIdDidId must be a numeric DID: ${id}`
    );
  }
}

/** Throws `OpError(422)` naming the first find-me entry that is one of the tenant's own live DIDs,
 *  which is never dialled (§10.1 step 4): the user behind it is added instead. */
export async function assertFindMeNotOwnDid(
  db: Db,
  findMe: FindMeLeg[]
): Promise<void> {
  if (findMe.length === 0) {
    return;
  }
  const own = await db
    .selectFrom('dids')
    .select('number')
    .where(
      'number',
      'in',
      findMe.map(leg => leg.number)
    )
    .where('deletedAt', 'is', null)
    .executeTakeFirst();
  if (own) {
    throw new OpError(
      HTTP_UNPROCESSABLE_CONTENT,
      `findMe: ${own.number} is one of your own numbers; add the user instead`
    );
  }
}

/** Throws `OpError(409)` when `email` is already used by another live user (`users_email` UNIQUE). */
export async function assertEmailAvailable(
  db: Db,
  email: string,
  excludeId?: string
): Promise<void> {
  await assertNoLiveHolder(
    db,
    'users: e-mail already in use',
    { table: 'users', kind: 'user', label: 'email', values: { email } },
    excludeId
  );
}

/** Loads a live user by id, or throws `OpError(404)`. */
export async function liveUser(db: Db, id: string): Promise<UserRow> {
  return liveRow(db, 'users', id, `user '${id}' not found`);
}

/** The `ownerOnly` of an operation addressing a live user by `id`: an owner's account is
 *  owner-only (§10.3). Throws `OpError(404)` when no live user has that id. */
export async function namesAnOwner(
  ctx: Context,
  input: { id: string }
): Promise<boolean> {
  return (await liveUser(ctx.db, input.id)).role === 'owner';
}
