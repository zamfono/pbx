import * as env from '$app/env/private';
import { z } from 'zod';

import { HTTP_BAD_GATEWAY, HTTP_UNPROCESSABLE_CONTENT } from '@zamfono/shared';

import {
  createRingotelClient,
  type RingotelClient
} from '#lib/server/provisioning/ringotelClient.js';
import { keyringFromEnv } from '#lib/server/secretbox.js';

import { loadSettings } from '../settings/_shared.js';
import { defineOperation, OpError } from '../types.js';

/** A region an organization can be created in, as Ringotel names it (§10.4 "Organization"). */
const ringotelRegion = z
  .object({ id: z.string(), name: z.string() })
  .meta({ id: 'RingotelRegion' });
type Region = z.infer<typeof ringotelRegion>;
/** A plan `packageid` selects, as the account offers it. */
const ringotelPackage = z
  .object({
    id: z.number(),
    name: z.string(),
    maxregs: z
      .number()
      .optional()
      .describe(
        'The registrations per user the package allows, where Ringotel names them.'
      )
  })
  .meta({ id: 'RingotelPackage' });
type Package = z.infer<typeof ringotelPackage>;
const outputSchema = z.object({
  regions: z.array(ringotelRegion),
  packages: z.array(ringotelPackage)
});
type Output = z.infer<typeof outputSchema>;

/**
 * What the account offers, read live (`getRegions`, `getPackages`): Ringotel adds regions, an
 * account may have a server of its own among them, and the packages are the account's own, so
 * no list fixed in this code could be right for every account.
 */
export async function ringotelOffer(client: RingotelClient): Promise<Output> {
  const regions = await client.call<Region[]>('getRegions');
  const packages =
    await client.call<
      { id: number; name: string; features?: { maxregs?: unknown } }[]
    >('getPackages');
  return {
    regions: regions.map(({ id, name }) => ({ id, name })),
    packages: packages.map(({ id, name, features }) =>
      typeof features?.maxregs === 'number'
        ? { id, name, maxregs: features.maxregs }
        : { id, name }
    )
  };
}

/** Refuses a `region` or `packageid` the account does not offer, naming the ones it does, and
 *  returns the chosen package. */
export async function assertOffered(
  client: RingotelClient,
  region: string,
  packageid: number
): Promise<Package> {
  const offer = await ringotelOffer(client);
  const list = (items: { id: string | number; name: string }[]): string =>
    items.map(item => `${item.id} (${item.name})`).join(', ');
  if (!offer.regions.some(item => item.id === region)) {
    throw new OpError(
      HTTP_UNPROCESSABLE_CONTENT,
      `provisioning: Ringotel offers no region ${region}; choose one of ${list(offer.regions)}`
    );
  }
  const chosen = offer.packages.find(item => item.id === packageid);
  if (chosen === undefined) {
    throw new OpError(
      HTTP_UNPROCESSABLE_CONTENT,
      `provisioning: Ringotel offers no package ${packageid}; choose one of ${list(offer.packages)}`
    );
  }
  return chosen;
}

export const ringotelOptions = defineOperation({
  name: 'provisioning.ringotelOptions',
  description:
    'Lists the Ringotel regions and packages the account offers, the choices provisioning.ringotelSetup takes.',
  input: z.object({}).strict(),
  output: outputSchema,
  problems: [HTTP_BAD_GATEWAY],
  minRole: 'owner',
  readOnly: true,
  run: async ctx => {
    const settings = await loadSettings(ctx.db);
    return ringotelOffer(createRingotelClient(settings, keyringFromEnv(env)));
  }
});
