import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  closeSecretEntries,
  enterSecret,
  openSecretEntry,
  resolveSecretRefs,
  SECRET_TTL_MS,
  secretEntry,
  secretRef,
  type SecretOwner
} from './secretEntry.js';

const owner: SecretOwner = { userId: 'u1', clientId: 'c1' };

/** A reference of `owner`'s whose value the person entered. */
function entered(value: string, who: SecretOwner = owner): string {
  const { id } = openSecretEntry(who, 'API key');
  enterSecret(id, who, value);
  return secretRef(id);
}

afterEach(() => {
  vi.useRealTimers();
});

describe('secret references (§10.5 "Secrets")', () => {
  it('stand for their value in every secret field, and nowhere else', () => {
    const token = entered('t0k3n');
    const header = entered('Bearer abc');
    const restic = entered('restic-pw');
    const { args, used } = resolveSecretRefs(
      {
        ringotelApiToken: token,
        request: {
          url: 'https://crm.example',
          headers: [
            { name: 'Authorization', value: header, secret: true },
            { name: 'X-Plain', value: 'zsr_not-a-reference' }
          ]
        },
        secret: { resticPassword: restic }
      },
      owner
    );
    expect(args).toEqual({
      ringotelApiToken: 't0k3n',
      request: {
        url: 'https://crm.example',
        headers: [
          { name: 'Authorization', value: 'Bearer abc', secret: true },
          { name: 'X-Plain', value: 'zsr_not-a-reference' }
        ]
      },
      secret: { resticPassword: 'restic-pw' }
    });
    expect(used.size).toBe(3);
    for (const field of [
      { companyName: entered('x') },
      { headers: [{ name: 'X-A', value: entered('x'), secret: false }] }
    ]) {
      expect(() => resolveSecretRefs(field, owner)).toThrow(
        expect.objectContaining({ status: 422 })
      );
    }
  });

  it("refuses another user's or client's reference, and one not entered yet", () => {
    const ref = entered('v');
    for (const other of [
      { userId: 'u2', clientId: 'c1' },
      { userId: 'u1', clientId: null }
    ]) {
      expect(() => resolveSecretRefs({ password: ref }, other)).toThrow(
        expect.objectContaining({ status: 422 })
      );
    }
    const { id } = openSecretEntry(owner, 'API key');
    expect(() => resolveSecretRefs({ password: secretRef(id) }, owner)).toThrow(
      expect.objectContaining({ status: 409 })
    );
  });

  it('works until closed, and is gone, value and all, at its expiry', () => {
    vi.useFakeTimers();
    const ref = entered('v');
    const id = ref.slice('zsr_'.length);
    expect(resolveSecretRefs({ password: ref }, owner).args).toEqual({
      password: 'v'
    });
    closeSecretEntries([id]);
    expect(secretEntry(id, owner)).toBeNull();

    const later = entered('w');
    const laterId = later.slice('zsr_'.length);
    vi.advanceTimersByTime(SECRET_TTL_MS - 1);
    expect(secretEntry(laterId, owner)).toMatchObject({ entered: true });
    vi.advanceTimersByTime(1);
    expect(secretEntry(laterId, owner)).toBeNull();
    expect(enterSecret(laterId, owner, 'again')).toBe(false);
  });
});
