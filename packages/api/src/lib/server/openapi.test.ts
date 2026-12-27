import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
  SIP_HEADER_NAME_PATTERN,
  SIP_HEADER_PLACEHOLDERS
} from '@zamfono/shared';

import { PLACEHOLDERS } from './mail/index.js';
import { buildOpenApiDocument } from './openapi.js';
// The real registry, as `/api/v1/openapi.json` serves it.
import './ops/index.js';

type Schema = Record<string, unknown> & {
  properties?: Record<string, unknown>;
  required?: string[];
};

function bodySchema(pattern: string, method: string): Schema {
  const operation = buildOpenApiDocument({ hostControl: true }).paths[
    pattern
  ]?.[method];
  if (operation === undefined) {
    throw new Error(`openapi test: no operation for ${method} ${pattern}`);
  }
  const schema = operation.requestBody?.content['application/json']?.schema;
  expect(schema).toBeDefined();
  return schema as Schema;
}

const COMPONENTS = buildOpenApiDocument({ hostControl: true }).components;

/** `schema` as a validator, the way a client generated from the document would check a body,
 * its references resolved against the document's components, as `$defs` since zod resolves
 * those alone. */
function accepts(schema: Schema, body: unknown): boolean {
  const withDefs = JSON.parse(
    JSON.stringify({ ...schema, $defs: COMPONENTS.schemas }).replaceAll(
      '#/components/schemas/',
      '#/$defs/'
    )
  ) as Parameters<typeof z.fromJSONSchema>[0];
  return z.fromJSONSchema(withDefs).safeParse(body).success;
}

/** `schema`, or the component it is a reference to: a named result is one (`User`). */
function resolved(schema: Schema): Schema {
  const ref = schema.$ref;
  return typeof ref === 'string'
    ? (COMPONENTS.schemas[ref.replace('#/components/schemas/', '')] as Schema)
    : schema;
}

describe('the OpenAPI request bodies describe the REST contract (§10.3)', () => {
  it.each([
    ['/users/{id}', 'delete'],
    ['/users/{id}/erase', 'post'],
    ['/devices/{id}/rotate', 'post']
  ])(
    '%s %s documents `confirm` and leaves the path parameter to the URL',
    (pattern, method) => {
      const schema = bodySchema(pattern, method);
      expect(schema.properties).toHaveProperty('confirm', {
        type: 'boolean',
        description: expect.stringContaining('409') as unknown
      });
      expect(schema.properties).not.toHaveProperty('id');
      expect(schema.required ?? []).not.toContain('id');
      // The first, unconfirmed call is what earns the question, so `confirm` is not required.
      expect(schema.required ?? []).not.toContain('confirm');
      expect(accepts(schema, { confirm: true })).toBe(true);
      expect(accepts(schema, {})).toBe(true);
    }
  );

  it('keeps a plain write free of `confirm` and still forbids a strict schema’s unknown keys', () => {
    const presence = bodySchema('/users/{id}/presence', 'put');
    expect(presence.properties).toEqual({
      dnd: {
        type: 'boolean',
        description: expect.stringContaining('Do not disturb') as unknown
      }
    });
    expect(presence.required).toEqual(['dnd']);
    expect(accepts(presence, { dnd: true })).toBe(true);
    expect(accepts(presence, { dnd: true, colour: 'red' })).toBe(false);

    const usersCreate = bodySchema('/users', 'post');
    expect(usersCreate.properties).not.toHaveProperty('confirm');
    // A user has an e-mail, an extension or both (§11.2), so neither is required alone.
    expect(usersCreate.required).toEqual(['name']);
  });
});

function responsesOf(
  pattern: string,
  method: string
): Record<string, { content?: Record<string, { schema?: Schema }> }> {
  const operation = buildOpenApiDocument({ hostControl: true }).paths[
    pattern
  ]?.[method];
  if (operation === undefined) {
    throw new Error(`openapi test: no operation for ${method} ${pattern}`);
  }
  return operation.responses;
}

function jsonResult(pattern: string, method: string): Schema {
  const schema = responsesOf(pattern, method)['200']?.content?.[
    'application/json'
  ]?.schema;
  if (schema === undefined) {
    throw new Error(`openapi test: no JSON result for ${method} ${pattern}`);
  }
  return resolved(schema);
}

describe('the OpenAPI responses describe what each operation answers (§10.3)', () => {
  it('documents a list as a page of its items, the next page token and the total', () => {
    const page = jsonResult('/users', 'get');
    expect(page.required).toEqual(['items', 'nextPageToken', 'totalSize']);
    expect(
      accepts(page, { items: [], nextPageToken: 'abc', totalSize: 60 })
    ).toBe(true);
    expect(
      accepts(page, { items: [], nextPageToken: null, totalSize: 0 })
    ).toBe(true);
    expect(
      accepts(page, {
        items: [{ id: 'u1' }],
        nextPageToken: null,
        totalSize: 1
      })
    ).toBe(false);
    expect(accepts(page, { items: [], nextPageToken: null })).toBe(false);
  });

  it('documents a write’s result with the warnings its commit may add', () => {
    const presence = jsonResult('/users/{id}/presence', 'put');
    expect(accepts(presence, { id: 'u1', dnd: true })).toBe(true);
    expect(
      accepts(presence, { id: 'u1', dnd: true, warnings: ['not propagated'] })
    ).toBe(true);
    expect(accepts(presence, { id: 'u1', dnd: 'on' })).toBe(false);
    expect(jsonResult('/users/{id}', 'get').properties).not.toHaveProperty(
      'warnings'
    );
  });

  it('documents a file download as its bytes in each media type, never as JSON', () => {
    const content = responsesOf('/voicemails/{id}/audio', 'get')['200']
      ?.content;
    expect(Object.keys(content ?? {}).sort()).toEqual([
      'audio/mpeg',
      'audio/ogg',
      'audio/wav'
    ]);
  });

  it.each([
    ['/users', 'get', ['401', '403', '422']],
    ['/users/{id}', 'get', ['401', '403', '404', '422']],
    [
      '/users/{id}',
      'delete',
      ['400', '401', '403', '404', '409', '422', '502']
    ],
    ['/users/{id}/presence', 'put', ['400', '401', '403', '404', '422']]
  ])(
    '%s %s documents exactly the problem statuses it answers with',
    (pattern, method, statuses) => {
      const problems = Object.entries(responsesOf(pattern, method)).filter(
        ([status]) => status !== '200'
      );
      expect(problems.map(([status]) => status)).toEqual(statuses);
      for (const [, response] of problems) {
        expect(response.content).toHaveProperty(['application/problem+json']);
      }
    }
  );
});

/** Every schema in `node` with a `properties` map, however deep. */
function schemasWithProperties(node: unknown): Schema[] {
  if (typeof node !== 'object' || node === null) {
    return [];
  }
  const own = 'properties' in node ? [node as Schema] : [];
  return [...own, ...Object.values(node).flatMap(schemasWithProperties)];
}

describe('the OpenAPI descriptions list every placeholder a template may name', () => {
  it("names each mail kind's placeholders and required ones in PUT /mailTemplates/{kind}/{language}", () => {
    const body = bodySchema('/mailTemplates/{kind}/{language}', 'put');
    const { description } = body.properties?.bodyText as {
      description: string;
    };
    for (const [kind, { offered, required }] of Object.entries(PLACEHOLDERS)) {
      const entry = new RegExp(`${kind}: ([^;]*)`, 'u').exec(description)?.[1];
      expect(entry, kind).toBeDefined();
      for (const name of offered) {
        expect(entry, `${kind} ${name}`).toMatch(
          new RegExp(`\\b${name}\\b`, 'u')
        );
      }
      for (const name of required) {
        expect(entry, `${kind} requires ${name}`).toContain(
          `required: ${name}`
        );
      }
    }
  });

  it('names every SIP header placeholder in each header value of a forward target', () => {
    const headers = schemasWithProperties(
      buildOpenApiDocument({ hostControl: true })
    ).filter(
      schema =>
        (schema.properties?.name as { pattern?: string } | undefined)
          ?.pattern === SIP_HEADER_NAME_PATTERN.source
    );
    expect(headers.length).toBeGreaterThan(0);
    for (const header of headers) {
      const { description } = header.properties?.value as {
        description: string;
      };
      for (const name of Object.keys(SIP_HEADER_PLACEHOLDERS)) {
        expect(description).toContain(`{{${name}}}`);
      }
    }
  });
});

describe('the OpenAPI document groups and names what it holds (§10.3)', () => {
  const document = buildOpenApiDocument({ hostControl: true });

  it('tags each operation with its area and declares every tag once', () => {
    const operation = document.paths['/users/{id}/devices']?.post;
    expect(operation?.tags).toEqual(['devices']);
    const used = Object.values(document.paths).flatMap(methods =>
      Object.values(methods).flatMap(op => op.tags)
    );
    expect(document.tags.map(tag => tag.name)).toEqual(
      [...new Set(used)].sort()
    );
  });

  it('describes the API, every tag and every parameter', () => {
    expect(document.info.description).toBeTruthy();
    expect(document.info.license.identifier).toBe('AGPL-3.0-only');
    expect(document.info.contact.url).toBe(
      'https://github.com/zamfono/pbx/issues'
    );
    expect(
      document.tags.find(tag => tag.name === 'webhooks')?.externalDocs?.url
    ).toBe('https://github.com/zamfono/pbx/blob/main/docs/guide/webhooks.md');
    expect(document.tags.filter(tag => !tag.description)).toEqual([]);
    const undescribed = Object.entries(document.paths).flatMap(
      ([pattern, methods]) =>
        Object.values(methods).flatMap(op =>
          (op.parameters ?? [])
            .filter(parameter => !parameter.description)
            .map(parameter => `${pattern} ${parameter.name}`)
        )
    );
    expect(undescribed).toEqual([]);
    expect(
      document.paths['/users/{id}']?.get?.parameters?.[0]?.description
    ).toBe('The id of the `/users` item.');
  });

  it('links each tag to a guide topic that exists', () => {
    const guide = new URL('../../../../../docs/guide/', import.meta.url);
    const missing = document.tags
      .map(tag => tag.externalDocs?.url.split('/').pop())
      .filter(file => file !== undefined && !existsSync(new URL(file, guide)));
    expect(missing).toEqual([]);
  });

  it('titles each option of a union by the value that tells it apart', () => {
    const target = document.components.schemas.ForwardTargetInput as {
      oneOf: { title?: string; $ref?: string }[];
    };
    expect(target.oneOf[0]?.title).toBe('ForwardTargetInput: user');
    expect(target.oneOf.find(option => option.$ref)?.$ref).toBe(
      '#/components/schemas/ExternalTargetInput'
    );
    expect(document.components.schemas.ExternalTargetInput?.title).toBe(
      'ForwardTargetInput: external'
    );
  });

  it('refers to a resource by its name wherever it is read', () => {
    const json = (pattern: string) =>
      document.paths[pattern]?.get?.responses['200']?.content?.[
        'application/json'
      ]?.schema as Schema;
    expect(json('/users/{id}').$ref).toBe('#/components/schemas/User');
    expect(json('/users').$ref).toBe('#/components/schemas/UserPage');
    expect(
      (jsonResult('/users', 'get').properties?.items as Schema).items
    ).toEqual({ $ref: '#/components/schemas/User' });
    expect(
      responsesOf('/users/{id}/presence', 'put')['200']?.content?.[
        'application/json'
      ]?.schema?.$ref
    ).toBe('#/components/schemas/UsersSetPresenceResult');
    expect(json('/settings').$ref).toBe('#/components/schemas/Settings');
  });

  it('names every component schema, none an anonymous `__schema`', () => {
    expect(
      Object.keys(document.components.schemas).filter(name =>
        name.startsWith('__schema')
      )
    ).toEqual([]);
  });

  it('lists the feature codes as properties, as code generators read them', () => {
    const settings = jsonResult('/settings', 'get');
    const featureCodes = settings.properties?.featureCodes as Schema;
    expect(Object.keys(featureCodes.properties ?? {})).toEqual(
      featureCodes.required
    );
  });
});
