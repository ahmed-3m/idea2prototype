// Idea2Prototype feature: validation — request body validation & handler wrapper.
// Zero dependencies. Pure ESM.
//
// Contract:
//   validate(body, schema) -> null when valid, or [400, { error: '...' }]
//   validated(schema)      -> handler wrapper checking ctx.body before execution
//
// Schema format — a flat object mapping field name to a tag. Two tag forms:
//
//   1. String shorthand (types only):
//        'string' | 'number' | 'boolean' | 'array'
//      Append '?' for optional fields (e.g. 'number?').
//
//   2. Object form, for constraints beyond the type (#108):
//        { type: 'string' | 'number' | 'boolean' | 'array',
//          optional?: boolean,
//          enum?:   Array<string | number | boolean>,  // exact === membership
//          min?: number, max?: number,                 // string: length; number: value
//          format?: 'email' | 'date' }                 // string only; date = ISO 8601
//      e.g. { status: { type: 'string', enum: ['pending', 'confirmed', 'cancelled'] } }
//           { email: { type: 'string', format: 'email', optional: true } }
//      The object must be a plain object literal (JSON-shaped): keys outside
//      the six above are a schema error, mirroring the body's unknown-field
//      policy.
//
// Policies:
//   - Non-object bodies: rejects null, primitives, and arrays with
//     [400, { error: 'JSON object body required' }].
//   - Unknown keys: rejects unrecognized fields with
//     [400, { error: 'unknown field "<key>"' }] to protect prototypes from typos.
//   - Missing fields: required fields missing from body fail with
//     [400, { error: 'field "<key>" is required' }].
//   - Type mismatch: invalid field types fail with
//     [400, { error: 'field "<key>" must be a <type>' }] (or 'an array').
//   - Constraint failures (checked after the type, in this order):
//       enum   -> [400, { error: 'field "<key>" must be one of: a, b, c' }]
//       min    -> '... must be at least N characters'   (string length)
//                 '... must be >= N'                    (number value)
//       max    -> '... must be at most N characters' / '... must be <= N'
//       format -> '... must be a valid email' / '... must be an ISO 8601 date'
//   - Null values: null never satisfies a field, even an optional one —
//     send the field with a valid value or omit it entirely.
//   - Bad schema: throws (never a [400]) when schema is not an object, a
//     tag is not string, number, boolean, or array, optionally ending in "?",
//     or an object-form tag breaks one of the rules above.
//     validate() checks before the body; validated() checks when created.
//
// Usage:
//   // Inline:
//   const bad = validate(body, { title: 'string', count: 'number?' });
//   if (bad) return bad;
//
//   // Constraints (object form):
//   const bad = validate(body, {
//     title: { type: 'string', min: 1, max: 200 },
//     seats: { type: 'number', min: 1, max: 8 },
//     email: { type: 'string', format: 'email', optional: true },
//   });
//
//   // Wrapper composition (rateLimit / cors / requireAuth pattern):
//   POST: validated({ title: 'string' })(async (ctx) => [201, { ok: true }])

const TYPES = ['string', 'number', 'boolean', 'array'];
const OBJECT_FORM_KEYS = ['type', 'optional', 'enum', 'min', 'max', 'format'];

// Prototype-grade email shape: non-empty local part, no whitespace, one @,
// and a domain with at least one dot. Not RFC 5322 — good enough to catch
// typos in a prototype without rejecting valid addresses.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ISO 8601 date or date-time: 2026-12-20, 2026-12-20T10:30:00Z,
// 2026-12-20T10:30:00.123+02:00, 2026-12-20T10:30+0200. Named groups feed the
// component checks below — Date.parse is NOT used because it accepts
// calendar lies like 2026-02-30 (V8 rolls them over to the next month).
const ISO_DATE_RE =
  /^(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})(?:T(?<hour>\d{2}):(?<minute>\d{2})(?::(?<second>\d{2})(?:\.\d+)?)?(?:Z|[+-](?<offHour>\d{2}):?(?<offMinute>\d{2}))?)?$/;

function isIsoDateTime(s) {
  const m = ISO_DATE_RE.exec(s);
  if (!m) return false;
  const g = m.groups;
  const year = Number(g.year);
  const month = Number(g.month);
  const day = Number(g.day);
  if (month < 1 || month > 12) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (day < 1 || day > daysInMonth) return false;
  // A time, when present, must be a real one (a date-only string has no time).
  if (g.hour !== undefined) {
    if (Number(g.hour) > 23 || Number(g.minute) > 59) return false;
    if (g.second !== undefined && Number(g.second) > 59) return false;
    if (g.offHour !== undefined && (Number(g.offHour) > 23 || Number(g.offMinute) > 59)) return false;
  }
  return true;
}

function checkType(val, type) {
  if (type === 'string') return typeof val === 'string';
  if (type === 'number') return typeof val === 'number' && Number.isFinite(val);
  if (type === 'boolean') return typeof val === 'boolean';
  if (type === 'array') return Array.isArray(val);
  return false;
}

// The object form is an object literal / JSON object — anything with a
// stranger prototype (null-prototype, class instance, ...) is not a schema
// we can interpret, and falls through to the unrepresentable-tag diagnostic.
function isPlainSchemaObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    && Object.getPrototypeOf(v) === Object.prototype;
}

function shown(tag) {
  // JSON.stringify renders NaN and Infinity as null — say the actual value,
  // or a "min: NaN" schema error would blame a null the author never wrote.
  if (typeof tag === 'number' && !Number.isFinite(tag)) return String(tag);
  // JSON.stringify itself throws on a BigInt or circular tag, and that
  // TypeError would mask the diagnostic — fall back to String() so the
  // field and the supported tags always reach the error. A null-prototype
  // tag has no toPrimitive, so String() can throw too; the fixed
  // placeholder keeps the field and tags in the error in every case.
  try {
    return JSON.stringify(tag);
  } catch {
    try {
      return String(tag);
    } catch {
      return 'an unrepresentable value';
    }
  }
}

// Normalize one schema entry to
//   { type, optional, enum, min, max, format }
// throwing on any malformed tag. A bad schema is a bug in the route, not a
// bad request. Throw so a wrong validated() call fails at import (check
// names the file) instead of answering 400 or 500 on every request.
function normalizeEntry(key, tag) {
  if (typeof tag === 'string') {
    const optional = tag.endsWith('?');
    const type = optional ? tag.slice(0, -1) : tag;
    if (!TYPES.includes(type)) {
      throw new Error(
        `invalid validation schema: field "${key}" has tag ${shown(tag)} — use one of string, number, boolean, array, optionally ending in "?"`,
      );
    }
    return { type, optional, enum: undefined, min: undefined, max: undefined, format: undefined };
  }

  if (isPlainSchemaObject(tag)) {
    for (const k of Object.keys(tag)) {
      if (!OBJECT_FORM_KEYS.includes(k)) {
        throw new Error(
          `invalid validation schema: field "${key}" has unknown key "${k}" — allowed: type, optional, enum, min, max, format`,
        );
      }
    }
    const type = tag.type;
    if (type === undefined) {
      throw new Error(`invalid validation schema: field "${key}" is missing "type"`);
    }
    if (!TYPES.includes(type)) {
      throw new Error(
        `invalid validation schema: field "${key}" has type ${shown(type)} — use one of string, number, boolean, array`,
      );
    }
    const optional = tag.optional ?? false;
    if (optional !== true && optional !== false) {
      throw new Error(`invalid validation schema: field "${key}" has optional ${shown(optional)} — use true or false`);
    }
    if (tag.enum !== undefined) {
      if (type === 'array') {
        throw new Error(`invalid validation schema: field "${key}" has enum but type is array — enum needs string, number, or boolean`);
      }
      const ok = Array.isArray(tag.enum) && tag.enum.length > 0
        && tag.enum.every((v) => typeof v === 'string' || typeof v === 'boolean'
          || (typeof v === 'number' && Number.isFinite(v)));
      if (!ok) {
        throw new Error(`invalid validation schema: field "${key}" has enum ${shown(tag.enum)} — use a non-empty array of string, number, or boolean values`);
      }
    }
    if ((tag.min !== undefined || tag.max !== undefined) && type !== 'string' && type !== 'number') {
      const which = tag.min !== undefined ? 'min' : 'max';
      throw new Error(`invalid validation schema: field "${key}" has ${which} but type is ${type} — bounds need type string or number`);
    }
    const bounds = [['min', tag.min], ['max', tag.max]];
    for (const [name, value] of bounds) {
      if (value !== undefined && !(typeof value === 'number' && Number.isFinite(value))) {
        throw new Error(`invalid validation schema: field "${key}" has ${name} ${shown(value)} — use a finite number`);
      }
    }
    if (tag.min !== undefined && tag.max !== undefined && tag.min > tag.max) {
      throw new Error(`invalid validation schema: field "${key}" has min > max`);
    }
    if (tag.format !== undefined) {
      if (type !== 'string') {
        throw new Error(`invalid validation schema: field "${key}" has format but type is ${type} — format needs type string`);
      }
      if (tag.format !== 'email' && tag.format !== 'date') {
        throw new Error(`invalid validation schema: field "${key}" has format ${shown(tag.format)} — use email or date`);
      }
    }
    // Cross-check enum members against the entry's other constraints: a
    // member the runtime filters can never accept (wrong typeof, outside
    // min/max, failing format) makes the field unsatisfiable — every request
    // would 400 blaming the client. The schema is broken, so say so at import.
    if (tag.enum !== undefined) {
      for (const member of tag.enum) {
        if (!checkType(member, type)) {
          throw new Error(
            `invalid validation schema: field "${key}" has enum member ${shown(member)} which is not a ${type}`,
          );
        }
        if (tag.min !== undefined && (type === 'string' ? member.length < tag.min : member < tag.min)) {
          throw new Error(
            `invalid validation schema: field "${key}" has enum member ${shown(member)} ${type === 'string' ? 'shorter than' : 'below'} min ${tag.min}`,
          );
        }
        if (tag.max !== undefined && (type === 'string' ? member.length > tag.max : member > tag.max)) {
          throw new Error(
            `invalid validation schema: field "${key}" has enum member ${shown(member)} ${type === 'string' ? 'longer than' : 'above'} max ${tag.max}`,
          );
        }
        if (tag.format === 'email' && !EMAIL_RE.test(member)) {
          throw new Error(
            `invalid validation schema: field "${key}" has enum member ${shown(member)} which is not a valid email`,
          );
        }
        if (tag.format === 'date' && !isIsoDateTime(member)) {
          throw new Error(
            `invalid validation schema: field "${key}" has enum member ${shown(member)} which is not a valid ISO 8601 date`,
          );
        }
      }
    }
    return { type, optional, enum: tag.enum, min: tag.min, max: tag.max, format: tag.format };
  }

  throw new Error(
    `invalid validation schema: field "${key}" has tag ${shown(tag)} — use one of string, number, boolean, array, optionally ending in "?"`,
  );
}

function normalizeSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new Error('invalid validation schema: schema must be an object');
  }
  return Object.entries(schema).map(([key, tag]) => [key, normalizeEntry(key, tag)]);
}

/**
 * Validate a request body against a flat type schema.
 * Returns null when valid, or a ready-to-return route tuple [400, { error }].
 */
export function validate(body, schema) {
  const entries = normalizeSchema(schema);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return [400, { error: 'JSON object body required' }];
  }

  for (const [key, entry] of entries) {
    // own-property read: a schema field named like an Object.prototype member
    // ("toString", "valueOf", ...) must read as absent when the body omits it,
    // not as the inherited function.
    const val = Object.prototype.hasOwnProperty.call(body, key) ? body[key] : undefined;
    if (val === undefined) {
      if (!entry.optional) {
        return [400, { error: `field "${key}" is required` }];
      }
      continue;
    }
    if (!checkType(val, entry.type)) {
      const article = entry.type === 'array' ? 'an' : 'a';
      return [400, { error: `field "${key}" must be ${article} ${entry.type}` }];
    }
    if (entry.enum !== undefined && !entry.enum.includes(val)) {
      return [400, { error: `field "${key}" must be one of: ${entry.enum.map(String).join(', ')}` }];
    }
    if (entry.type === 'string') {
      if (entry.min !== undefined && val.length < entry.min) {
        return [400, { error: `field "${key}" must be at least ${entry.min} characters` }];
      }
      if (entry.max !== undefined && val.length > entry.max) {
        return [400, { error: `field "${key}" must be at most ${entry.max} characters` }];
      }
    } else if (entry.type === 'number') {
      if (entry.min !== undefined && val < entry.min) {
        return [400, { error: `field "${key}" must be >= ${entry.min}` }];
      }
      if (entry.max !== undefined && val > entry.max) {
        return [400, { error: `field "${key}" must be <= ${entry.max}` }];
      }
    }
    if (entry.format === 'email' && !EMAIL_RE.test(val)) {
      return [400, { error: `field "${key}" must be a valid email` }];
    }
    if (entry.format === 'date' && !isIsoDateTime(val)) {
      return [400, { error: `field "${key}" must be an ISO 8601 date` }];
    }
  }

  for (const key of Object.keys(body)) {
    if (!Object.prototype.hasOwnProperty.call(schema, key)) {
      return [400, { error: `unknown field "${key}"` }];
    }
  }

  return null;
}

/**
 * Wrap a route handler with schema validation on ctx.body.
 * Returns [400, { error }] on validation failure without calling the handler.
 */
export function validated(schema) {
  normalizeSchema(schema);
  return (handler) => async (ctx) => {
    const bad = validate(ctx?.body, schema);
    if (bad) return bad;
    return await handler(ctx);
  };
}
