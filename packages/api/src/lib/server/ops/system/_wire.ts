import { z } from 'zod';

const RUN_STATES = ['idle', 'running', 'succeeded', 'failed'] as const;

const runFields = {
  state: z.enum(RUN_STATES),
  from: z.string().optional(),
  to: z.string().optional(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  error: z.string().optional()
};

/** An update run's record (`UpdateState`, §6.3 "Updates"), with who asked for it. */
export const updateStateOut = z
  .union([
    z
      .object({
        ...runFields,
        trigger: z.literal('manual'),
        by: z.string().describe('The owner who asked for the run.')
      })
      .meta({ title: 'ManualUpdateRun' }),
    z
      .object({ ...runFields, trigger: z.enum(['automatic', 'host']) })
      .meta({ title: 'AutomaticUpdateRun' }),
    z.object(runFields).meta({ title: 'UpdateRunWithoutTrigger' })
  ])
  .meta({ id: 'UpdateRun' });

/** The update status (`UpdaterStatus`, §6.3 "Updates"). */
export const updaterStatusOut = z
  .object({
    current: z.string().nullable(),
    latest: z
      .object({ version: z.string(), url: z.string(), publishedAt: z.string() })
      .meta({ id: 'Release' })
      .nullable(),
    latestError: z
      .string()
      .optional()
      .describe('Why latest is null when GitHub could not be asked.'),
    updatable: z
      .boolean()
      .describe(
        'Whether latest is newer and non-breaking: what system.update takes.'
      ),
    breaking: z
      .boolean()
      .describe(
        'Whether latest is newer and breaking: system.update with breaking: true, or update.sh on the host, takes it.'
      ),
    last: updateStateOut,
    unavailable: z
      .string()
      .optional()
      .describe('Why the stack cannot be updated through the API at all.')
  })
  .meta({ id: 'UpdateStatus' });

/** `system.info`'s and `system.checkUpdate`'s `update`: the update status, or why there is
 * none. */
export const updateOut = z
  .union([
    updaterStatusOut,
    z.object({ unavailable: z.string() }).meta({ title: 'UpdateUnavailable' })
  ])
  .describe(
    'The update status (§6.3): the latest release, whether system.update can take the stack there (a breaking one with breaking: true), and how the last update went and who asked for it; unavailable says why there is none.'
  );

/** A process's version (`ZamfonoVersion`, §7 "Version"). */
export const versionOut = z
  .object({
    version: z.string(),
    revision: z.string(),
    display: z.string()
  })
  .meta({ id: 'ProcessVersion' });
