// Merges openapi/ and schemas/ into one OpenAPI document and refuses what a generator gets wrong.
import fs from 'node:fs';
import path from 'node:path';
import { checkOperations, checkResponseSecrets } from './operations.ts';

export type Json = string | number | boolean | null | Json[] | JsonObject;
export interface JsonObject {
  [key: string]: Json;
}

export interface Contract {
  document: JsonObject & { components: JsonObject & { schemas: JsonObject } };
  events: { schemaName: string; type: string }[];
}

const ENVELOPE_REF = '#/components/schemas/EventEnvelope';
const FORMATS = ['int32', 'int64', 'uuid', 'date', 'date-time', 'uri-reference'];

export const isObject = (value: Json | undefined): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const readJson = (file: string) =>
  rewriteRefs(JSON.parse(fs.readFileSync(file, 'utf8')) as JsonObject);

/** Turns references to a schema file into #/components/schemas references. */
const rewriteRefs = (file: JsonObject) =>
  JSON.parse(JSON.stringify(file), (key, value: unknown) =>
    key === '$ref' && typeof value === 'string'
      ? value.replace(/^.*#\/\$defs\//, '#/components/schemas/')
      : value,
  ) as JsonObject;

export function loadContract(root: string): Contract {
  const api = readJson(path.join(root, 'openapi/openapi.json'));
  const components = isObject(api.components) ? api.components : {};
  if (components.schemas) throw new Error('Define schemas in schemas/, not in openapi.json.');

  const schemas: JsonObject = {};
  for (const file of fs.readdirSync(path.join(root, 'schemas')).sort()) {
    const { $defs } = readJson(path.join(root, 'schemas', file));
    if (!isObject($defs)) throw new Error(`${file} has no $defs.`);
    for (const [name, schema] of Object.entries($defs)) {
      if (name in schemas) throw new Error(`${name} is defined twice (again in ${file}).`);
      if (!/^([A-Z][a-z0-9]+)+$/.test(name)) throw new Error(`${name}: write QrCode, not QRCode.`);
      schemas[name] = schema;
    }
  }
  const document = { ...api, components: { ...components, schemas } };
  check(document, '#', document);
  const events = expandEvents(schemas);
  checkOperations(document);
  checkResponseSecrets(document);
  return { document, events };
}

function resolve(ref: string, document: JsonObject): Json | undefined {
  const keys = ref.replace(/^#\//, '').split('/');
  return keys.reduce<Json | undefined>(
    (node, key) => (isObject(node) ? node[key] : undefined),
    document,
  );
}

function allowsNull(schema: Json | undefined, document: JsonObject): boolean {
  if (!isObject(schema)) return false;
  if (typeof schema.$ref === 'string') return allowsNull(resolve(schema.$ref, document), document);
  if (Array.isArray(schema.allOf)) return schema.allOf.some((item) => allowsNull(item, document));
  if (Array.isArray(schema.oneOf)) return schema.oneOf.some((item) => allowsNull(item, document));
  return [schema.type].flat().includes('null');
}

/** Refuses what would otherwise become wrong code without a warning. */
function check(value: Json, where: string, document: JsonObject): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => check(item, `${where}/${index}`, document));
  }
  if (!isObject(value)) return;
  const refuse = (problem: string) => {
    throw new Error(`${where}: ${problem}`);
  };
  const { $ref, additionalProperties, allOf, format, oneOf, properties, required } = value;
  const types = [value.type].flat();

  if (typeof $ref === 'string' && resolve($ref, document) === undefined) {
    refuse(`broken reference ${$ref}`);
  }
  if ($ref === ENVELOPE_REF && !/^#\/components\/schemas\/\w+Event\/allOf\/0$/.test(where)) {
    refuse('only a schema whose name ends in Event may use EventEnvelope, first in its allOf.');
  }
  const isNull = (item: Json) => isObject(item) && item.type === 'null';
  const isUnion = types.filter((type) => type !== 'null').length > 1;
  if (
    isUnion ||
    value.anyOf ||
    (Array.isArray(oneOf) && (oneOf.length !== 2 || !oneOf.some(isNull)))
  ) {
    refuse('C# has no unions. Only oneOf with one schema and { "type": "null" } is supported.');
  }
  if (types.includes('number')) {
    refuse('number is a float. Use integer, or Money for an amount.');
  }
  if (types.includes('integer') && format !== 'int32' && format !== 'int64') {
    refuse('integer needs the format int32 or int64.');
  }
  if (typeof format === 'string' && !FORMATS.includes(format)) {
    refuse(`the format ${format} is not supported. Use one of ${FORMATS.join(', ')}.`);
  }
  if (Array.isArray(value.enum) && value.enum.some((item) => typeof item !== 'string')) {
    refuse('enum values must be strings.');
  }
  if (isObject(additionalProperties) && isObject(properties)) {
    refuse('C# drops the extra entries of an object that also has fixed properties.');
  }
  const hasFields = (item: Json) => isObject(item) && isObject(item.properties);
  if (Array.isArray(allOf) && allOf.filter((item) => !hasFields(item)).length > 1) {
    refuse('C# keeps unknown fields unless all but one part of allOf have their own properties.');
  }
  // A request that carries an unknown field is a client bug, and the server refuses it. Responses and
  // events stay open, because old clients must read what a newer server sends.
  const closedRequest = /^#\/components\/schemas\/\w+(Request|Input)$/.test(where);
  if ((additionalProperties === false && !closedRequest) || value.unevaluatedProperties === false) {
    refuse('a closed object breaks old clients when a field is added.');
  }
  for (const [key, child] of Object.entries(value)) check(child, `${where}/${key}`, document);
  for (const name of Array.isArray(required) ? (required as string[]) : []) {
    const property = isObject(properties) ? properties[name] : undefined;
    if (!property) refuse(`${name} is required but not in properties.`);
    if (allowsNull(property, document)) {
      refuse(`C# does not write null, so ${name} may not be required.`);
    }
  }
}

/**
 * Replaces each `allOf: [EventEnvelope, details]` by one object, so that `data` has only the type of
 * the details, and adds the KnownEvent union.
 */
function expandEvents(schemas: JsonObject): Contract['events'] {
  const envelope = schemas.EventEnvelope;
  const names = Object.keys(schemas).filter((name) => name.endsWith('Event'));
  const events = names.map((schemaName) => {
    const schema = schemas[schemaName];
    const { allOf, ...rest } = isObject(schema) ? schema : {};
    const [base, details, ...others] = Array.isArray(allOf) ? allOf : [];
    const { properties, ...detailsRest } = isObject(details) ? details : {};
    const { type, v, data, ...otherFields } = isObject(properties) ? properties : {};
    // The expansion below would drop these without a warning.
    const dropped = [...others, ...Object.keys({ ...detailsRest, ...otherFields })];
    if (
      !isObject(envelope) ||
      !isObject(envelope.properties) ||
      !isObject(base) ||
      base.$ref !== ENVELOPE_REF ||
      !isObject(type) ||
      typeof type.const !== 'string' ||
      !isObject(v) ||
      v.const !== 1 ||
      !isObject(data) ||
      dropped.length > 0 ||
      Object.keys(rest).some((key) => key !== 'description')
    ) {
      throw new Error(`${schemaName} must be EventEnvelope plus only a const type, v 1 and data.`);
    }
    schemas[schemaName] = {
      ...envelope,
      ...rest,
      properties: { ...envelope.properties, type, v, data },
    };
    return { schemaName, type: type.const };
  });
  if (new Set(events.map((event) => event.type)).size !== events.length) {
    throw new Error('Two events have the same type.');
  }
  schemas.KnownEvent = {
    description: 'Every event of this contract version. Narrow it by type.',
    oneOf: names.map((name) => ({ $ref: `#/components/schemas/${name}` })),
  };
  return events;
}
