/**
 * How the OpenAPI document (§10.3) names its schemas: the named ones lifted from the operations'
 * JSON Schemas into its components, each other JSON result named after its operation, the
 * options of a union titled, and what nothing refers to dropped (`openapi.ts`).
 */
import type { JsonSchema } from './ops/publishedSchema.js';

/** The name and value of the first property `schema` fixes to one value (`kind`, `user`), if any. */
function constProperty(
  schema: JsonSchema | undefined
): [string, string] | undefined {
  const properties = (schema?.properties ?? {}) as Record<string, JsonSchema>;
  for (const [name, property] of Object.entries(properties)) {
    if (typeof property.const === 'string') {
      return [name, property.const];
    }
  }
  return undefined;
}

/**
 * Titles every option of a `oneOf` or `anyOf` that a property fixed to one value tells apart, in
 * place, by the union's name and that value: the schema's own name in `components` or the field
 * that holds it (`ForwardTarget: user`, `scope: user`), else by the property (`kind: user`). Viewers label an option by its
 * title, numbering it otherwise, and code generators name its type after it, so the union's name
 * keeps a request's, a response's and a scope's `kind: user` apart. An option that is a
 * reference is titled where it is defined.
 */
export function titleVariants(
  paths: unknown,
  components: Record<string, JsonSchema>
): void {
  const visit = (node: unknown, union: string): void => {
    if (node === null || typeof node !== 'object') {
      return;
    }
    const record = node as Record<string, unknown>;
    for (const key of ['oneOf', 'anyOf']) {
      const options = record[key];
      if (!Array.isArray(options)) {
        continue;
      }
      for (const option of options as JsonSchema[]) {
        const ref = option.$ref;
        const target =
          typeof ref === 'string'
            ? components[ref.replace('#/components/schemas/', '')]
            : option;
        const fixed = constProperty(target);
        if (target !== undefined && fixed !== undefined) {
          target.title ??= `${union || fixed[0]}: ${fixed[1]}`;
        }
      }
    }
    for (const [key, value] of Object.entries(record)) {
      if (key === 'properties' && value !== null && typeof value === 'object') {
        for (const [field, schema] of Object.entries(value)) {
          visit(schema, field);
        }
      } else {
        visit(value, union);
      }
    }
  };
  for (const [name, schema] of Object.entries(components)) {
    visit(schema, name);
  }
  visit(paths, '');
}

/**
 * Lifts the JSON result in `responses` into `components` under its operation's name
 * (`users.setPresence` → `UsersSetPresenceResult`), in place, where it is no reference to a named
 * schema already: code generators name a type after its component, and an inline result after
 * its route and status (`UsersSetPresence200Response`). A component rather than a title, since
 * the routes one operation serves (`hours.get` for each scope) would each get a numbered copy.
 */
export function liftResult(
  responses: Record<
    string,
    { content?: Record<string, { schema?: JsonSchema }> }
  >,
  operation: string,
  components: Record<string, JsonSchema>
): void {
  const content = responses['200']?.content?.['application/json'];
  const schema = content?.schema;
  if (content === undefined || schema === undefined || '$ref' in schema) {
    return;
  }
  const name = `${operation
    .split('.')
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join('')}Result`;
  const result = { ...schema };
  delete result.$schema;
  components[name] = result;
  content.schema = { $ref: `#/components/schemas/${name}` };
}

/** The named schemas the operations' JSON Schemas define (`$defs`), lifted into the document's
 * components as they are published, an input one's name suffixed `Input`, since a field with a
 * default is optional only there. */
export type LiftedSchemas = Record<string, JsonSchema>;

/** `name` as lifted with `suffix`: an input-only schema named `…Input` keeps its name. */
function liftedName(name: string, suffix: string): string {
  return name.endsWith(suffix) ? name : `${name}${suffix}`;
}

/** Moves every `$defs` within `node` into `lifted`, already renamed (`liftDefs`); throws where
 * two different schemas would share a name. */
function moveDefs(node: unknown, suffix: string, lifted: LiftedSchemas): void {
  if (node === null || typeof node !== 'object') {
    return;
  }
  const record = node as Record<string, unknown>;
  const defs = record.$defs as Record<string, JsonSchema> | undefined;
  delete record.$defs;
  for (const [name, def] of Object.entries(defs ?? {})) {
    moveDefs(def, suffix, lifted);
    const lift = liftedName(name, suffix);
    const held = lifted[lift];
    if (held !== undefined && JSON.stringify(held) !== JSON.stringify(def)) {
      throw new Error(`openapi: two different schemas are named ${lift}`);
    }
    lifted[lift] = def;
  }
  for (const value of Object.values(record)) {
    moveDefs(value, suffix, lifted);
  }
}

/** `schemas`, an operation's JSON Schemas or what holds them, with their `$defs` lifted into
 * `lifted` under `<name><suffix>` and their references pointing there: a schema's own `$defs`
 * resolve against the document's root once embedded in it. */
export function liftDefs<T>(
  schemas: T,
  suffix: string,
  lifted: LiftedSchemas
): T {
  const copy = JSON.parse(
    JSON.stringify(schemas).replaceAll(
      /"#\/\$defs\/(?<name>[^"]+)"/gu,
      (_match, name: string) =>
        `"#/components/schemas/${liftedName(name, suffix)}"`
    )
  ) as T;
  moveDefs(copy, suffix, lifted);
  return copy;
}

/** Deletes from `lifted` each schema nothing in `paths` or another schema refers to, such as an
 * input schema only a field the route fills from its path holds (`ScopeInput`). */
export function dropUnreferenced(paths: unknown, lifted: LiftedSchemas): void {
  const unused = (name: string): boolean =>
    !JSON.stringify([paths, lifted]).includes(`"#/components/schemas/${name}"`);
  let name = Object.keys(lifted).find(unused);
  for (; name !== undefined; name = Object.keys(lifted).find(unused)) {
    Reflect.deleteProperty(lifted, name);
  }
}
