import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { epochSeconds, type UserRole } from '@zamfono/shared';
import { seedUser } from '@zamfono/shared/testDb.js';

import { signAccessToken } from '#lib/server/auth/jwt.js';
import { registry } from '#lib/server/ops/registry.js';
import {
  CLIENT_ID,
  currentHeaders,
  currentMeta,
  JWT_SECRET,
  mcpRequest,
  ORIGIN,
  publishedTools,
  rpc,
  seededDeps
} from '#testing/mcp/testKit.js';
import { seedSession } from '#testing/testDb.js';

/** A request of `method` with `params` by a signed-in user of `role`, and its answer. */
async function rpcAs(
  role: UserRole,
  method: string,
  params: Record<string, unknown> = {}
): Promise<Awaited<ReturnType<typeof rpc>>> {
  const deps = await seededDeps();
  await seedUser(deps.db, { id: role, role, passwordHash: 'x' });
  await seedSession(deps.db, role, CLIENT_ID, `session-${role}`);
  const token = await signAccessToken(
    JWT_SECRET,
    { sub: role, role, cid: CLIENT_ID, sid: `session-${role}` },
    epochSeconds(Date.now()),
    ORIGIN
  );
  return rpc(
    deps,
    mcpRequest(
      {
        jsonrpc: '2.0',
        id: 1,
        method,
        params: { ...params, _meta: currentMeta() }
      },
      currentHeaders(method, params),
      token
    )
  );
}

/** The tool names `tools/list` publishes to a signed-in user of `role`. */
async function toolNamesFor(role: UserRole): Promise<string[]> {
  const body = await rpcAs(role, 'tools/list');
  return (body.result?.tools as { name: string }[]).map(tool => tool.name);
}

describe('tools/list', () => {
  it("lets a destructive tool's input carry `confirm: true`, the fallback's second call (§10.5)", async () => {
    const remove = (await publishedTools()).find(
      tool => tool.name === 'users.delete'
    );
    expect(remove?.annotations?.destructiveHint).toBe(true);
    const validator = z.fromJSONSchema(
      remove?.inputSchema as Parameters<typeof z.fromJSONSchema>[0]
    );
    expect(validator.safeParse({ id: 'x1', confirm: true }).success).toBe(true);
    // Elicitation asks first, so the unconfirmed call is a valid input too; unknown keys are not.
    expect(validator.safeParse({ id: 'x1' }).success).toBe(true);
    expect(validator.safeParse({ id: 'x1', force: true }).success).toBe(false);
  });

  // A multipart upload's bytes have no JSON Schema of their own, so the tool schema falls back to
  // an unconstrained value.
  it('publishes an upload operation without its file, which its upload link takes (§10.5)', async () => {
    const tools = await publishedTools();
    const upload = tools.find(tool => tool.name === 'audio.create');
    expect(upload?.inputSchema).toMatchObject({
      type: 'object',
      properties: { kind: {}, label: {} }
    });
    expect(upload?.inputSchema).not.toHaveProperty('properties.upload');
  });

  it('publishes the object a tool answers with as its output schema (§10.5)', async () => {
    const tools = await publishedTools();
    const get = tools.find(tool => tool.name === 'users.get');
    expect(get?.outputSchema).toMatchObject({
      type: 'object',
      properties: { id: {}, email: {} }
    });
    // A file and an upload answer with their link, not with the operation's own result.
    for (const name of ['voicemails.audio', 'audio.create']) {
      expect(tools.find(tool => tool.name === name)?.outputSchema).toEqual({
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: { url: { type: 'string' }, expiresAt: { type: 'string' } },
        required: ['url', 'expiresAt'],
        additionalProperties: false
      });
    }
  });

  it('publishes a union of objects as one object schema, each member with the warnings of a write (§10.5)', async () => {
    const tools = await publishedTools();
    const update = tools.find(tool => tool.name === 'system.update');
    expect(update?.outputSchema).toMatchObject({ type: 'object' });
    const schema = update?.outputSchema as {
      anyOf: { $ref?: string }[];
      $defs: Record<string, object>;
    };
    // Each member is a named write result (`ManualUpdateRunWriteResult`) under `$defs`.
    const members = schema.anyOf.map(member =>
      member.$ref === undefined
        ? member
        : schema.$defs[member.$ref.replace('#/$defs/', '')]
    );
    expect(members.length).toBeGreaterThan(1);
    for (const member of members) {
      expect(member).toMatchObject({
        properties: { warnings: { type: 'array' } }
      });
    }
    expect(
      tools.find(tool => tool.name === 'system.checkUpdate')?.outputSchema
    ).toMatchObject({ type: 'object', anyOf: expect.any(Array) as unknown[] });
  });

  it("publishes the help tool's two answers, the topic list and one topic, as one output schema", async () => {
    const help = (await publishedTools()).find(
      tool => tool.name === 'zamfono.help'
    );
    expect(help?.outputSchema).toMatchObject({
      type: 'object',
      properties: {
        topics: { type: 'array', items: { type: 'string' } },
        topic: { type: 'string' },
        content: { type: 'string' }
      },
      additionalProperties: false
    });
    expect(help?.outputSchema).not.toHaveProperty('required');
  });

  it('sorts tools by code point and always offers the help tool', async () => {
    const names = (await publishedTools()).map(tool => tool.name);
    expect(names).toContain('zamfono.help');
    expect([...names].sort()).toEqual(names);
  });

  it('publishes only the tools the caller may run, by its role, beside help and secret (§10.5)', async () => {
    const user = await toolNamesFor('user');
    expect(user).toEqual(
      expect.arrayContaining(['calls.list', 'zamfono.help', 'zamfono.secret'])
    );
    for (const name of user) {
      expect(registry.get(name)?.minRole ?? 'user').toBe('user');
    }
    const admin = await toolNamesFor('admin');
    expect(admin).toContain('users.create');
    expect(admin).not.toContain('users.erase');
    const owner = (await publishedTools()).map(tool => tool.name);
    expect(owner).toContain('users.erase');
    expect(user.length).toBeLessThan(admin.length);
    expect(admin.length).toBeLessThan(owner.length);
  });

  it("refuses a tool above the caller's role as unknown, one its list does not hold (§10.5)", async () => {
    const body = await rpcAs('user', 'tools/call', {
      name: 'users.create',
      arguments: { name: 'X' }
    });
    expect(body.error?.message).toContain('users.create not found');
  });
});
