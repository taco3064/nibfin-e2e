import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ValidateFunction } from 'ajv/dist/2020.js';

/**
 * Validates against a JSON Schema draft 2020-12 file in strict mode, so a keyword this
 * validator does not know fails instead of passing silently.
 */
export function schemaValidator(schema: unknown): (value: unknown) => string[] {
  const ajv = new Ajv2020({ strict: true, allowUnionTypes: true, allErrors: true });
  const validate: ValidateFunction = ajv.compile(schema as object);
  return (value) => {
    if (validate(value)) return [];
    return (validate.errors ?? []).slice(0, 10).map((e) => `${e.instancePath || '/'} ${e.message ?? 'is invalid'}`);
  };
}

/** Where gh-nibfin commits the `status --json` schema in a clone (Proposal R5.47's fixed path). */
export function statusSchemaPath(ghNibfinClone: string): string {
  return `${ghNibfinClone}/schema/status.schema.json`;
}

/** gh-nibfin's `schema/status.schema.json` at the commit under test, parsed. */
export function readStatusSchema(ghNibfinClone: string): unknown {
  return JSON.parse(readFileSync(statusSchemaPath(ghNibfinClone), 'utf8'));
}

/** gh-nibfin's `schema/status.schema.json` at the commit under test (Proposal R5.47's fixed path). */
export function statusValidator(ghNibfinClone: string): (value: unknown) => string[] {
  return schemaValidator(readStatusSchema(ghNibfinClone));
}

/** The parts of a JSON Schema node that `schemaHasField` follows. */
interface SchemaNode {
  $ref?: unknown;
  $defs?: Record<string, unknown>;
  properties?: Record<string, unknown>;
  oneOf?: unknown[];
  anyOf?: unknown[];
}

/**
 * Whether a JSON Schema defines the property path `path` (for example `['image', 'latest']`).
 * The path is resolved from the root and from each of the root's `oneOf`/`anyOf` branches; at
 * every step only local `#/$defs/…` references are followed and the next name is looked up in
 * `properties`. It is true when any branch defines the whole path.
 */
export function schemaHasField(schema: unknown, path: string[]): boolean {
  if (!schema || typeof schema !== 'object') return false;
  const root = schema as SchemaNode;
  const deref = (n: unknown, depth = 0): SchemaNode | undefined => {
    if (!n || typeof n !== 'object') return undefined;
    const ref = (n as SchemaNode).$ref;
    if (ref === undefined) return n as SchemaNode;
    const m = typeof ref === 'string' ? /^#\/\$defs\/(.+)$/.exec(ref) : null;
    const name = m?.[1];
    if (name === undefined || depth >= 32) return undefined;
    return deref(root.$defs?.[name.replace(/~1/g, '/').replace(/~0/g, '~')], depth + 1);
  };
  const has = (n: unknown, rest: string[]): boolean => {
    const [head, ...tail] = rest;
    if (head === undefined) return true;
    const node = deref(n);
    if (!node) return false;
    const props = node.properties ?? {};
    return Object.hasOwn(props, head) && has(props[head], tail);
  };
  return [root, ...(root.oneOf ?? []), ...(root.anyOf ?? [])].some((b) => has(b, path));
}
