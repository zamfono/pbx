import process from 'node:process';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { epochSeconds, nowIso } from '@zamfono/shared';
import { migrateForTest, seedSettings } from '@zamfono/shared/testDb.js';

import { dictionaryFor } from '#lib/i18n/index.js';
import { encodeLinkToken } from '#lib/server/auth/jwt.js';
import { getDb } from '#lib/server/db.js';
import {
  openSecretEntry,
  resolveSecretRefs,
  secretRef
} from '#lib/server/secretEntry.js';

import { save } from './secret.remote.js';

const JWT_SECRET = 'test-secret';

process.env.DB_FILE = ':memory:';
process.env.JWT_SECRET = JWT_SECRET;
process.env.FQDN = 'pbx.example';

// `form` hands back the handler behind its schema, as in the upload page's test.
vi.mock('$app/server', () => ({
  form: (
    schema: { parse: (input: unknown) => unknown },
    handler: (payload: unknown) => Promise<unknown>
  ) =>
    Object.assign((input: unknown) => handler(schema.parse(input)), {
      __: { type: 'form' }
    })
}));

const submit = save as unknown as (
  payload: Record<string, unknown>
) => Promise<unknown>;
const owner = { userId: 'admin1', clientId: null };

beforeAll(async () => {
  const db = getDb();
  await migrateForTest(db);
  await seedSettings(db, { language: 'de' });
  await db
    .insertInto('users')
    .values(
      ['admin1', 'admin2'].map(id => ({
        id,
        name: 'Admin',
        email: `${id}@x`,
        role: 'admin',
        passwordHash: 'x',
        createdAt: nowIso()
      }))
    )
    .execute();
});

/** The page link of entry `id`, its token for `sub`, expiring in `expiresInS`. */
async function link(
  id: string,
  expiresInS = 300,
  sub = 'admin1'
): Promise<string> {
  const nowS = epochSeconds(Date.now());
  const token = await encodeLinkToken(JWT_SECRET, 'secret', {
    sub,
    cid: null,
    ep: 0,
    aud: `/secret/${id}`,
    iat: nowS,
    exp: nowS + expiresInS
  });
  return `/secret/${id}?access_token=${token}`;
}

describe('the secret page form (§10.5 "Secrets")', () => {
  it("keeps the value for the link's entry", async () => {
    const { id } = openSecretEntry(owner, 'API key');
    expect(await submit({ link: await link(id), _value: 's3cret' })).toEqual({
      saved: true
    });
    expect(resolveSecretRefs({ password: secretRef(id) }, owner).args).toEqual({
      password: 's3cret'
    });
  });

  it('says the link has expired, in the tenant language, for an expired token, another user or a gone entry', async () => {
    const { id } = openSecretEntry(owner, 'API key');
    const outcomes = await Promise.all(
      [link(id, -1), link(id, 300, 'admin2'), link('gone')].map(async href =>
        submit({ link: await href, _value: 'x' })
      )
    );
    for (const outcome of outcomes) {
      expect(outcome).toEqual({ refusal: dictionaryFor('de').secret.expired });
    }
  });
});
