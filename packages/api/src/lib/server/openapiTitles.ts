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
