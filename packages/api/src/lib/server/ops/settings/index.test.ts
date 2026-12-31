import * as privateEnv from '$app/env/private';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Db } from '@zamfono/shared';
import { defaultFeatureCodes, seedSettings } from '@zamfono/shared/testDb.js';

import { propagateConfig } from '#lib/server/propagation.js';
import { decrypt, encrypt, keyringFromEnv } from '#lib/server/secretbox.js';
import { asRun, makeTestDb, owner } from '#testing/testDb.js';

import { runOperation } from '../runner.js';
import { hostClient } from '../system/_updater.js';
import { type Actor } from '../types.js';
import { loadSettings } from './_shared.js';

import './index.js';

vi.mock('../system/_updater.js', async importOriginal => {
  const original =
    await importOriginal<typeof import('../system/_updater.js')>();
  return { ...original, hostClient: vi.fn(original.hostClient) };
});

const admin: Actor = { id: 'admin-1', name: 'Admin', role: 'admin' };

/** Marks the tenant as already provisioned with Ringotel, so `activeRingotelProvider` pushes. */
async function enableRingotel(db: Db): Promise<void> {
  await db
    .updateTable('settings')
    .set({
      ringotelOrgId: 'org-1',
      ringotelBranchId: 'branch-1',
      ringotelApiTokenEnc: encrypt(
        keyringFromEnv(privateEnv),
        'settings.ringotelApiTokenEnc',
        'ringotel-key'
      )
    })
    .where('id', '=', 1)
    .execute();
}

type FetchCall = { method: string; params?: Record<string, unknown> };

/** Stubs `globalThis.fetch` to record every Ringotel RPC call (§10.4), as `ops/provisioning`. */
function stubFetch(results: Record<string, unknown> = {}): FetchCall[] {
  const calls: FetchCall[] = [];
  globalThis.fetch = ((_url: string, init?: RequestInit) => {
    const body = JSON.parse(init?.body as string) as FetchCall;
    calls.push(body);
    return Promise.resolve(
      new Response(JSON.stringify({ result: results[body.method] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    );
  }) as typeof fetch;
  return calls;
}

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('settings', () => {
  it('never returns a secret, reports whether each is set, and takes every string as is', async () => {
    const db = await makeTestDb();
    await seedSettings(db);
    const get = async (): Promise<Record<string, unknown>> =>
      (await runOperation(db, 'settings.get', {}, asRun())) as Record<
        string,
        unknown
      >;
    await runOperation(
      db,
      'settings.update',
      { smtpHost: 'mail.example.com', smtpPassword: '***' },
      asRun()
    );
    const set = await get();
    expect(set).toMatchObject({
      smtpHost: 'mail.example.com',
      smtpPasswordSet: true,
      ssoClientSecretSet: false,
      ringotelApiTokenSet: false
    });
    for (const secret of [
      'smtpPassword',
      'ssoClientSecret',
      'ringotelApiToken'
    ]) {
      expect(set).not.toHaveProperty(secret);
    }
    const row = await loadSettings(db);
    if (row.smtpPasswordEnc === null) {
      throw new Error('expected smtp_password_enc to be set');
    }
    expect(
      decrypt(
        keyringFromEnv(privateEnv),
        'settings.smtpPasswordEnc',
        row.smtpPasswordEnc
      ).toString()
    ).toBe('***');
    await runOperation(db, 'settings.update', { smtpPort: 587 }, asRun());
    expect(await get()).toMatchObject({ smtpPasswordSet: true });
    await runOperation(db, 'settings.update', { smtpPassword: null }, asRun());
    expect(await get()).toMatchObject({ smtpPasswordSet: false });
    await expect(
      runOperation(db, 'settings.update', { smtpPasswordSet: true }, asRun())
    ).rejects.toMatchObject({ status: 422 });
  });

  // §5.4: a stored secret is write-only, so it must not follow a change of where it is sent.
  it('needs smtpPassword again for a new smtpHost and ssoClientSecret for a new issuer', async () => {
    const db = await makeTestDb();
    await seedSettings(db);
    const update = (input: Record<string, unknown>): Promise<unknown> =>
      runOperation(db, 'settings.update', input, asRun());
    await update({ smtpHost: 'mail.example.com', smtpPassword: 'pw' });
    await expect(
      update({ smtpHost: 'evil.example.net' })
    ).rejects.toMatchObject({ status: 422 });
    await update({ smtpHost: 'mail.example.com' });
    await update({ smtpPort: 587, smtpSecurity: 'starttls' });
    await update({ smtpHost: 'relay.example.com', smtpPassword: 'pw2' });
    await update({ smtpHost: null });
    await expect(
      update({ smtpHost: 'mail.example.com' })
    ).rejects.toMatchObject({ status: 422 });
    await update({ smtpPassword: null });
    await update({ smtpHost: 'mail.example.com' });

    await update({
      ssoProvider: 'oidc',
      ssoLabel: 'Corp',
      ssoClientId: 'client',
      ssoIssuer: 'https://idp.example.com',
      ssoClientSecret: 's3cret'
    });
    await expect(
      update({ ssoIssuer: 'https://idp.evil.example.net' })
    ).rejects.toMatchObject({ status: 422 });
    await update({ ssoLabel: 'Corporate', ssoClientId: 'client2' });
    await update({
      ssoIssuer: 'https://idp2.example.com',
      ssoClientSecret: 's3cret2'
    });
    expect((await loadSettings(db)).ssoIssuer).toBe('https://idp2.example.com');
  });

  // §10.2 "Sender": the address MAIL_FROM must be at boot; nodemailer refuses to send from any other.
  it.each(['Zamfono <pbx@example.com>', 'pbx@ex ample.com', 'pbx', ''])(
    'refuses %j as mailFrom with 422',
    async mailFrom => {
      const db = await makeTestDb();
      await seedSettings(db);
      await expect(
        runOperation(db, 'settings.update', { mailFrom }, asRun())
      ).rejects.toMatchObject({ status: 422 });
    }
  );

  it('takes a plain address or null as mailFrom', async () => {
    const db = await makeTestDb();
    await seedSettings(db);
    const update = (mailFrom: string | null): Promise<unknown> =>
      runOperation(db, 'settings.update', { mailFrom }, asRun());
    await expect(update('no-reply@example.com')).resolves.toMatchObject({
      mailFrom: 'no-reply@example.com'
    });
    await expect(update(null)).resolves.toMatchObject({ mailFrom: null });
  });

  // §3.1 "Config propagation": `core` reads `language` (§9.1, §9.4 "Cross-trunk failover") from
  // a cache it only drops once told to, whether or not Asterisk needs a reload alongside it;
  // untold, `core` keeps the tenant's previous language until an unrelated PJSIP-reloading write
  // happens to refresh it too.
  it('propagates a column change that names no reload kind, language among them', async () => {
    const db = await makeTestDb();
    await seedSettings(db);
    vi.mocked(propagateConfig).mockClear();

    await runOperation(db, 'settings.update', { language: 'de' }, asRun());

    expect(vi.mocked(propagateConfig).mock.calls).toEqual([[db, []]]);
  });

  it('stores and returns the prompt voice, female unless set, and propagates it to core (§9.1)', async () => {
    const db = await makeTestDb();
    await seedSettings(db);
    vi.mocked(propagateConfig).mockClear();

    type Voiced = { promptVoice: string };
    expect(
      ((await runOperation(db, 'settings.get', {}, asRun())) as Voiced)
        .promptVoice
    ).toBe('female');
    const updated = (await runOperation(
      db,
      'settings.update',
      { promptVoice: 'male' },
      asRun()
    )) as Voiced;

    expect(updated.promptVoice).toBe('male');
    expect(vi.mocked(propagateConfig).mock.calls).toEqual([[db, []]]);
    await expect(
      runOperation(db, 'settings.update', { promptVoice: 'robot' }, asRun())
    ).rejects.toMatchObject({ status: 422 });
  });

  it('propagates nothing for a settings.update that changed no column', async () => {
    const db = await makeTestDb();
    await seedSettings(db);
    await runOperation(db, 'settings.update', { language: 'de' }, asRun());
    vi.mocked(propagateConfig).mockClear();

    // The tenant is already `de`: nothing in `columns` changes, so this write, unlike the one
    // above, has nothing for `core` to re-read.
    await runOperation(db, 'settings.update', { language: 'de' }, asRun());

    expect(propagateConfig).not.toHaveBeenCalled();
  });

  it('refuses an owner-only field for an admin and allows it for an owner', async () => {
    const db = await makeTestDb();
    await seedSettings(db);
    await expect(
      runOperation(
        db,
        'settings.update',
        { smtpHost: 'mail.example.com' },
        asRun({ actor: admin })
      )
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runOperation(
        db,
        'settings.update',
        { smtpHost: 'mail.example.com' },
        asRun({ actor: owner })
      )
    ).resolves.toMatchObject({ smtpHost: 'mail.example.com' });
  });

  it('lets only an owner switch automatic updates on (§6.3 "Updates")', async () => {
    const db = await makeTestDb();
    await seedSettings(db);
    await expect(
      runOperation(
        db,
        'settings.update',
        { autoUpdate: true },
        asRun({ actor: admin })
      )
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runOperation(
        db,
        'settings.update',
        { autoUpdate: true },
        asRun({ actor: owner })
      )
    ).resolves.toMatchObject({ autoUpdate: true });
    await expect(
      runOperation(db, 'settings.get', {}, asRun({ actor: owner }))
    ).resolves.toMatchObject({ autoUpdate: true });
  });

  it('offers hostUpdates and autoReboot only with host control, to an owner, applying hostUpdates to the host (§6.3 "Host control")', async () => {
    const db = await makeTestDb();
    await seedSettings(db);
    await expect(
      runOperation(
        db,
        'settings.update',
        { autoReboot: true },
        asRun({ actor: owner })
      )
    ).rejects.toMatchObject({ status: 422 });
    const plain = await runOperation(
      db,
      'settings.get',
      {},
      asRun({ actor: owner })
    );
    expect(plain).not.toHaveProperty('hostUpdates');
    expect(plain).not.toHaveProperty('autoReboot');

    vi.stubEnv('HOST_CONTROL', 'true');
    const asked: boolean[] = [];
    const report = { rebootRequired: null, updates: true };
    vi.mocked(hostClient).mockImplementation(() => ({
      read: () => Promise.resolve(report),
      check: () => Promise.resolve(report),
      setUpdates: enabled => {
        asked.push(enabled);
        return Promise.resolve();
      },
      reboot: () => Promise.reject(new Error('unused'))
    }));
    try {
      await expect(
        runOperation(
          db,
          'settings.update',
          { hostUpdates: true },
          asRun({ actor: admin })
        )
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        runOperation(
          db,
          'settings.update',
          { hostUpdates: true, autoReboot: false },
          asRun({ actor: owner })
        )
      ).resolves.toMatchObject({ hostUpdates: true, autoReboot: false });
      expect(asked).toEqual([true]);
    } finally {
      vi.mocked(hostClient).mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('refuses feature codes where one is a prefix of another, with 422', async () => {
    const db = await makeTestDb();
    await seedSettings(db);
    await expect(
      runOperation(
        db,
        'settings.update',
        { featureCodes: { ...(await defaultFeatureCodes()), park: '*9' } },
        asRun()
      )
    ).rejects.toMatchObject({ status: 422 });
  });

  it('rejects the read-only extLength field', async () => {
    const db = await makeTestDb();
    await seedSettings(db);
    await expect(
      runOperation(db, 'settings.update', { extLength: 4 }, asRun())
    ).rejects.toMatchObject({ status: 422 });
  });

  it('clears every users.sso_subject when ssoIssuer changes', async () => {
    const db = await makeTestDb();
    await seedSettings(db);
    await db
      .updateTable('users')
      .set({ ssoSubject: 'sub-1' })
      .where('id', '=', 'owner')
      .execute();
    await runOperation(
      db,
      'settings.update',
      {
        ssoProvider: 'oidc',
        ssoLabel: 'Corp SSO',
        ssoIssuer: 'https://issuer.example',
        ssoClientId: 'client-1'
      },
      asRun()
    );
    const user = await db
      .selectFrom('users')
      .select('ssoSubject')
      .where('id', '=', 'owner')
      .executeTakeFirstOrThrow();
    expect(user.ssoSubject).toBeNull();
  });

  it('persists callLogLevel and ssoProvider to their columns', async () => {
    const db = await makeTestDb();
    await seedSettings(db);
    await runOperation(
      db,
      'settings.update',
      {
        callLogLevel: 'qos',
        ssoProvider: 'oidc',
        ssoLabel: 'Corp SSO',
        ssoIssuer: 'https://issuer.example',
        ssoClientId: 'client-1'
      },
      asRun()
    );
    const row = await db
      .selectFrom('settings')
      .select(['callLogLevel', 'ssoProvider'])
      .where('id', '=', 1)
      .executeTakeFirstOrThrow();
    expect(row.callLogLevel).toBe('qos');
    expect(row.ssoProvider).toBe('oidc');
  });

  it('rejects an sso combination that would violate the §11.2 CHECK constraints', async () => {
    const db = await makeTestDb();
    await seedSettings(db);
    await expect(
      runOperation(
        db,
        'settings.update',
        { ssoProvider: 'microsoft', ssoClientId: 'client-1' },
        asRun()
      )
    ).rejects.toMatchObject({ status: 422 });
  });

  it('pushes onTenantProfileChanged on a codecs change once Ringotel is provisioned (§10.4)', async () => {
    const db = await makeTestDb();
    await seedSettings(db);
    await enableRingotel(db);
    const calls = stubFetch();

    await runOperation(db, 'settings.update', { codecs: ['opus'] }, asRun());

    // onTenantProfileChanged always pushes both the branch profile and the organization's
    // language (§10.4), whichever of the three fields triggered it.
    expect(calls.map(call => call.method)).toEqual([
      'updateBranch',
      'updateOrganization'
    ]);
    expect(
      (calls[0]?.params?.provision as { codecs: unknown[] }).codecs
    ).toEqual([{ codec: 'Opus', frame: 20 }]);
  });

  it('pushes onTenantProfileChanged on a language change once Ringotel is provisioned (§10.4)', async () => {
    const db = await makeTestDb();
    await seedSettings(db);
    await enableRingotel(db);
    const calls = stubFetch();

    await runOperation(db, 'settings.update', { language: 'fr' }, asRun());

    expect(calls[1]).toEqual({
      method: 'updateOrganization',
      params: {
        id: 'org-1',
        params: { hidePassInEmail: true, lang: 'fr' }
      }
    });
  });

  it('pushes the branch profile on a feature-code change, which it carries (§10.4)', async () => {
    const db = await makeTestDb();
    await seedSettings(db);
    await enableRingotel(db);
    const calls = stubFetch();

    await runOperation(
      db,
      'settings.update',
      {
        featureCodes: {
          ...(await defaultFeatureCodes()),
          dndOn: '*78',
          ownVoicemail: '*76'
        }
      },
      asRun()
    );

    const provision = calls.find(call => call.method === 'updateBranch')?.params
      ?.provision as {
      dnd: { on: string };
      vmail: { ext: string };
    };
    expect(provision.dnd.on).toBe('*78');
    expect(provision.vmail.ext).toBe('*76');
  });

  it('pushes the branch profile on an emergency-number change, which it carries (§10.1, §10.4)', async () => {
    const db = await makeTestDb();
    await seedSettings(db);
    await enableRingotel(db);
    const calls = stubFetch();

    await runOperation(
      db,
      'settings.update',
      { emergencyNumbers: ['112', '110'] },
      asRun()
    );

    const provision = calls.find(call => call.method === 'updateBranch')?.params
      ?.provision as { emergency: { title: string; number: string }[] };
    expect(provision.emergency).toEqual([
      { title: '112', number: '112' },
      { title: '110', number: '110' }
    ]);
  });

  it('pushes nothing on an unrelated field even once Ringotel is provisioned', async () => {
    const db = await makeTestDb();
    await seedSettings(db);
    await enableRingotel(db);
    const calls = stubFetch();

    await runOperation(
      db,
      'settings.update',
      { smtpHost: 'mail.example.com' },
      asRun()
    );

    expect(calls).toEqual([]);
  });
  it('refuses a country that names no calling code, with 422', async () => {
    const db = await makeTestDb();
    await seedSettings(db);

    const attempt = runOperation(
      db,
      'settings.update',
      { country: 'XX' },
      asRun()
    );

    await expect(attempt).rejects.toMatchObject({ status: 422 });
    const row = await db
      .selectFrom('settings')
      .select('country')
      .where('id', '=', 1)
      .executeTakeFirstOrThrow();
    expect(row.country).toBe('DE');
  });

  it('refuses an emergency number a live extension already holds', async () => {
    const db = await makeTestDb();
    await seedSettings(db);
    await db
      .insertInto('extensions')
      .values({ ext: '110', userId: null, ringGroupId: null, isParkingSlot: 1 })
      .execute();
    // Dialling resolves an emergency number before any extension (§9.4), so adopting one an
    // extension holds would leave that extension unreachable with no sign of why.
    await expect(
      runOperation(
        db,
        'settings.update',
        { emergencyNumbers: ['112', '110'] },
        asRun()
      )
    ).rejects.toMatchObject({ status: 422 });
  });

  it('accepts a country that names a calling code', async () => {
    const db = await makeTestDb();
    await seedSettings(db);

    await runOperation(db, 'settings.update', { country: 'AT' }, asRun());

    const row = await db
      .selectFrom('settings')
      .select('country')
      .where('id', '=', 1)
      .executeTakeFirstOrThrow();
    expect(row.country).toBe('AT');
  });

  it('refuses a timezone that is no IANA time zone, with 422 (§11.4)', async () => {
    const db = await makeTestDb();
    await seedSettings(db);

    await Promise.all(
      ['Mars/Olympus', '+01:00', ''].map(timezone =>
        expect(
          runOperation(db, 'settings.update', { timezone }, asRun())
        ).rejects.toMatchObject({ status: 422 })
      )
    );
    await expect(
      runOperation(
        db,
        'settings.update',
        { timezone: 'Europe/Berlin' },
        asRun()
      )
    ).resolves.toMatchObject({ timezone: 'Europe/Berlin' });
    await expect(
      runOperation(db, 'settings.update', { timezone: null }, asRun())
    ).resolves.toMatchObject({ timezone: null });
  });

  it('refuses a backupCron the backup scheduler cannot parse, with 422 (§11.4)', async () => {
    const db = await makeTestDb();
    await seedSettings(db);

    await Promise.all(
      ['bogus', '61 * * * *', '0 0 30 2 *'].map(backupCron =>
        expect(
          runOperation(db, 'settings.update', { backupCron }, asRun())
        ).rejects.toMatchObject({ status: 422 })
      )
    );
    await expect(
      runOperation(
        db,
        'settings.update',
        { backupCron: '30 2 * * 1-5' },
        asRun()
      )
    ).resolves.toMatchObject({ backupCron: '30 2 * * 1-5' });
  });

  // The deletion's audit entry is what undo reverts (§5.8), so it must outlive the deleted row.
  it.each([
    { patch: { softDeleteRetentionDays: 61 } },
    { patch: { auditRetentionDays: 44 } },
    { patch: { softDeleteRetentionDays: 90, auditRetentionDays: 89 } },
    { patch: { softDeleteRetentionDays: null } }
  ])(
    'refuses $patch, a soft-delete retention beyond the audit retention, with 422',
    async ({ patch }) => {
      const db = await makeTestDb();
      await seedSettings(db, {
        softDeleteRetentionDays: 45,
        auditRetentionDays: 60
      });
      await expect(
        runOperation(db, 'settings.update', patch, asRun())
      ).rejects.toMatchObject({ status: 422 });
    }
  );

  it.each([
    { patch: { softDeleteRetentionDays: 60 } },
    { patch: { auditRetentionDays: 45 } },
    { patch: { softDeleteRetentionDays: 400, auditRetentionDays: null } }
  ])(
    'accepts $patch, a soft-delete retention within the audit retention',
    async ({ patch }) => {
      const db = await makeTestDb();
      await seedSettings(db, {
        softDeleteRetentionDays: 45,
        auditRetentionDays: 60
      });
      await expect(
        runOperation(db, 'settings.update', patch, asRun())
      ).resolves.toMatchObject(patch);
    }
  );

  it.each([
    'recordingRetentionDays',
    'softDeleteRetentionDays',
    'auditRetentionDays'
  ])(
    'takes %s up to a hundred years or null for forever, and refuses more with 422 (§11.4)',
    async field => {
      const db = await makeTestDb();
      await seedSettings(db);
      await expect(
        runOperation(db, 'settings.update', { [field]: 36_500 }, asRun())
      ).resolves.toMatchObject({ [field]: 36_500 });
      await expect(
        runOperation(db, 'settings.update', { [field]: null }, asRun())
      ).resolves.toMatchObject({ [field]: null });
      await expect(
        runOperation(db, 'settings.update', { [field]: 36_501 }, asRun())
      ).rejects.toMatchObject({ status: 422 });
    }
  );
});
