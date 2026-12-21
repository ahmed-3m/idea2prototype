import test from 'node:test';
import assert from 'node:assert/strict';
import { validate, validated } from '../validation.mjs';

const SCHEMA = {
  name: 'string',
  age: 'number?',
  active: 'boolean',
  tags: 'array',
};

test('validate(): valid body passes schema', () => {
  const result = validate({
    name: 'Alice',
    age: 30,
    active: true,
    tags: ['admin', 'user'],
  }, SCHEMA);
  assert.equal(result, null);
});

test('validate(): missing required field fails with 400', () => {
  const missingName = validate({ active: true, tags: [] }, SCHEMA);
  assert.deepEqual(missingName, [400, { error: 'field "name" is required' }]);

  const missingActive = validate({ name: 'Bob', tags: [] }, SCHEMA);
  assert.deepEqual(missingActive, [400, { error: 'field "active" is required' }]);
});

test('validate(): wrong type fails with 400', () => {
  assert.deepEqual(
    validate({ name: 123, active: true, tags: [] }, SCHEMA),
    [400, { error: 'field "name" must be a string' }],
  );
  assert.deepEqual(
    validate({ name: 'Bob', active: 'yes', tags: [] }, SCHEMA),
    [400, { error: 'field "active" must be a boolean' }],
  );
  assert.deepEqual(
    validate({ name: 'Bob', active: true, tags: 'not-array' }, SCHEMA),
    [400, { error: 'field "tags" must be an array' }],
  );
  assert.deepEqual(
    validate({ name: 'Bob', age: 'thirty', active: true, tags: [] }, SCHEMA),
    [400, { error: 'field "age" must be a number' }],
  );
});

test('validate(): optional field present or absent', () => {
  // Absent optional field
  assert.equal(validate({ name: 'Bob', active: false, tags: [] }, SCHEMA), null);
  // Present valid optional field
  assert.equal(validate({ name: 'Bob', age: 25, active: false, tags: [] }, SCHEMA), null);
});

test('validate(): unknown-key policy rejects extra fields', () => {
  const bad = validate({
    name: 'Bob',
    active: true,
    tags: [],
    extra: 'unexpected',
  }, SCHEMA);
  assert.deepEqual(bad, [400, { error: 'unknown field "extra"' }]);
});

test('validate(): non-object body rejected with 400', () => {
  for (const badBody of [null, undefined, 'string', 123, true, [1, 2, 3]]) {
    assert.deepEqual(
      validate(badBody, SCHEMA),
      [400, { error: 'JSON object body required' }],
    );
  }
});

test('validate(): null never satisfies a field, even an optional one', () => {
  assert.deepEqual(
    validate({ name: 'Bob', age: null, active: true, tags: [] }, SCHEMA),
    [400, { error: 'field "age" must be a number' }],
  );
});

test('validate(): non-finite numbers fail; __proto__ in a body is an unknown field', () => {
  for (const age of [NaN, Infinity, -Infinity]) {
    assert.deepEqual(
      validate({ name: 'Bob', age, active: true, tags: [] }, SCHEMA),
      [400, { error: 'field "age" must be a number' }],
    );
  }
  // JSON.parse makes "__proto__" an own key — it must be rejected as unknown,
  // never merged onto the object's prototype.
  const hostile = JSON.parse('{"name":"Bob","active":true,"tags":[],"__proto__":1}');
  assert.deepEqual(
    validate(hostile, SCHEMA),
    [400, { error: 'unknown field "__proto__"' }],
  );
});

test('validate(): an omitted optional field named like an Object.prototype member passes', () => {
  // "toString" is inherited when absent — it must read as omitted, not as a function
  assert.equal(validate({ name: 'Bob', active: true, tags: [] }, { ...SCHEMA, toString: 'string?' }), null);
  // a present own property with that name still validates by value
  assert.equal(
    validate({ name: 'Bob', active: true, tags: [], toString: 'literal' }, { ...SCHEMA, toString: 'string' }),
    null,
  );
});

test('validated(): wraps handler, returns 400 on invalid body without invoking handler', async () => {
  let handlerRan = false;
  const wrapped = validated(SCHEMA)(async () => {
    handlerRan = true;
    return [200, { ok: true }];
  });

  const res = await wrapped({ body: { name: 'Bob' } }); // missing active & tags
  assert.deepEqual(res, [400, { error: 'field "active" is required' }]);
  assert.equal(handlerRan, false);

  const nonObjRes = await wrapped({ body: null });
  assert.deepEqual(nonObjRes, [400, { error: 'JSON object body required' }]);
  assert.equal(handlerRan, false);
});

test('validated(): passes through to handler on valid body', async () => {
  let calledWith = null;
  const wrapped = validated(SCHEMA)(async (ctx) => {
    calledWith = ctx;
    return [201, { created: ctx.body.name }];
  });

  const ctx = {
    body: { name: 'Alice', active: true, tags: ['starter'] },
    user: { id: 42 },
  };
  const res = await wrapped(ctx);
  assert.deepEqual(res, [201, { created: 'Alice' }]);
  assert.equal(calledWith, ctx);
});

test('validate(): a bad schema throws, naming the field and the four tags', () => {
  const tags = 'use one of string, number, boolean, array, optionally ending in "?"';
  assert.throws(
    () => validate({ count: 1 }, { count: 'integer' }),
    { message: `invalid validation schema: field "count" has tag "integer" — ${tags}` },
  );
  assert.throws(
    () => validate({ count: 1 }, { count: 1 }),
    { message: `invalid validation schema: field "count" has tag 1 — ${tags}` },
  );
  assert.throws(
    () => validate({ count: 'x' }, { count: 'string??' }),
    { message: `invalid validation schema: field "count" has tag "string??" — ${tags}` },
  );
  // A tag JSON.stringify cannot serialize (BigInt) still throws the schema
  // error naming the field — not the serializer's own TypeError.
  assert.throws(
    () => validate({ count: 1 }, { count: 1n }),
    { message: `invalid validation schema: field "count" has tag 1 — ${tags}` },
  );
  // A circular tag with a null prototype breaks both JSON.stringify and
  // String() — the schema error still names the field, via the placeholder.
  const unrepresentable = Object.create(null);
  unrepresentable.self = unrepresentable;
  assert.throws(
    () => validate({ count: 1 }, { count: unrepresentable }),
    { message: `invalid validation schema: field "count" has tag an unrepresentable value — ${tags}` },
  );
  for (const schema of [null, []]) {
    assert.throws(
      () => validate({ count: 1 }, schema),
      { message: 'invalid validation schema: schema must be an object' },
    );
  }
});

test('validated(): a bad schema throws when the wrapper is created', () => {
  assert.throws(
    () => validated({ count: 'integer' }),
    { message: 'invalid validation schema: field "count" has tag "integer" — use one of string, number, boolean, array, optionally ending in "?"' },
  );
  // Same pin on this entry point: the schema error, never the serializer's.
  assert.throws(
    () => validated({ count: 1n }),
    { message: 'invalid validation schema: field "count" has tag 1 — use one of string, number, boolean, array, optionally ending in "?"' },
  );
  // Same pin for a tag neither JSON.stringify nor String() can render.
  const unrepresentable = Object.create(null);
  unrepresentable.self = unrepresentable;
  assert.throws(
    () => validated({ count: unrepresentable }),
    { message: 'invalid validation schema: field "count" has tag an unrepresentable value — use one of string, number, boolean, array, optionally ending in "?"' },
  );
  const wrapped = validated({ count: 'number?' });
  assert.equal(typeof wrapped, 'function');
});

// --- Object-form tags (#108): enum, min/max, format ---

test('validate(): object-form types behave exactly like string tags', () => {
  const schema = {
    name: { type: 'string' },
    age: { type: 'number' },
    active: { type: 'boolean' },
    tags: { type: 'array' },
  };
  assert.equal(validate({ name: 'Alice', age: 30, active: true, tags: [] }, schema), null);
  assert.deepEqual(
    validate({ name: 123, age: 30, active: true, tags: [] }, schema),
    [400, { error: 'field "name" must be a string' }],
  );
  assert.deepEqual(
    validate({ name: 'Alice', age: 30, active: true, tags: 'x' }, schema),
    [400, { error: 'field "tags" must be an array' }],
  );
});

test('validate(): object-form optional flag mirrors the "?" suffix', () => {
  const schema = { name: 'string', age: { type: 'number', optional: true } };
  assert.equal(validate({ name: 'Alice' }, schema), null);
  assert.equal(validate({ name: 'Alice', age: 30 }, schema), null);
  const required = { name: { type: 'string' }, age: { type: 'number' } };
  assert.deepEqual(
    validate({ name: 'Alice' }, required),
    [400, { error: 'field "age" is required' }],
  );
});

test('validate(): enum accepts listed values and rejects everything else', () => {
  const schema = {
    status: { type: 'string', enum: ['pending', 'confirmed', 'cancelled'] },
    seats: { type: 'number', enum: [1, 2, 4] },
  };
  assert.equal(validate({ status: 'confirmed', seats: 2 }, schema), null);
  assert.deepEqual(
    validate({ status: 'nope', seats: 2 }, schema),
    [400, { error: 'field "status" must be one of: pending, confirmed, cancelled' }],
  );
  assert.deepEqual(
    validate({ status: 'pending', seats: 3 }, schema),
    [400, { error: 'field "seats" must be one of: 1, 2, 4' }],
  );
});

test('validate(): string min/max bound the length, boundaries included', () => {
  const schema = { title: { type: 'string', min: 1, max: 5 } };
  assert.equal(validate({ title: 'x' }, schema), null); // exactly min
  assert.equal(validate({ title: 'five5' }, schema), null); // exactly max
  assert.deepEqual(
    validate({ title: '' }, schema),
    [400, { error: 'field "title" must be at least 1 characters' }],
  );
  assert.deepEqual(
    validate({ title: 'sixsix' }, schema),
    [400, { error: 'field "title" must be at most 5 characters' }],
  );
});

test('validate(): number min/max bound the value, boundaries included', () => {
  const schema = { temp: { type: 'number', min: -10, max: 40 } };
  assert.equal(validate({ temp: -10 }, schema), null);
  assert.equal(validate({ temp: 40 }, schema), null);
  assert.deepEqual(
    validate({ temp: -10.1 }, schema),
    [400, { error: 'field "temp" must be >= -10' }],
  );
  assert.deepEqual(
    validate({ temp: 40.5 }, schema),
    [400, { error: 'field "temp" must be <= 40' }],
  );
});

test('validate(): format email catches malformed addresses', () => {
  const schema = { email: { type: 'string', format: 'email' } };
  for (const good of ['a@b.co', 'user.name+tag@sub.domain.org', 'a@b-c.de']) {
    assert.equal(validate({ email: good }, schema), null, good);
  }
  for (const bad of ['a b@c.d', 'a@', '@b.c', 'a@b', 'a@b.', 'plain']) {
    assert.deepEqual(
      validate({ email: bad }, schema),
      [400, { error: 'field "email" must be a valid email' }],
      bad,
    );
  }
});

test('validate(): format date accepts real ISO 8601 and rejects calendar lies', () => {
  const schema = { when: { type: 'string', format: 'date' } };
  for (const good of [
    '2026-12-20',
    '2024-02-29', // leap year
    '2026-12-20T10:30:00Z',
    '2026-12-20T10:30:00.123+02:00',
    '2026-12-20T10:30+0200',
    '2026-12-20T10:30Z',
  ]) {
    assert.equal(validate({ when: good }, schema), null, good);
  }
  for (const bad of [
    '2026-02-30', // Date.parse would roll this over — must still fail
    '2026-13-01',
    '2026-12-3',
    '12/20/2026',
    '2026-12-20 10:30',
    '2026-12-20T24:00:00Z',
    '2026-12-20T10:60:00Z',
    '2026-12-20T10:30:60Z',
    '2026-12-20T10:30+25:00',
  ]) {
    assert.deepEqual(
      validate({ when: bad }, schema),
      [400, { error: 'field "when" must be an ISO 8601 date' }],
      bad,
    );
  }
});

test('validate(): object-form schema errors throw, naming field and reason', () => {
  const pre = 'invalid validation schema: field "status" ';
  assert.throws(
    () => validate({}, { status: { type: 'string', enumm: ['a'] } }),
    { message: `${pre}has unknown key "enumm" — allowed: type, optional, enum, min, max, format` },
  );
  assert.throws(
    () => validate({}, { status: { optional: true } }),
    { message: `${pre}is missing "type"` },
  );
  assert.throws(
    () => validate({}, { status: { type: 'strin' } }),
    { message: `${pre}has type "strin" — use one of string, number, boolean, array` },
  );
  assert.throws(
    () => validate({}, { status: { type: 'string', optional: 'yes' } }),
    { message: `${pre}has optional "yes" — use true or false` },
  );
  assert.throws(
    () => validate({}, { status: { type: 'string', enum: [] } }),
    { message: `${pre}has enum [] — use a non-empty array of string, number, or boolean values` },
  );
  assert.throws(
    () => validate({}, { status: { type: 'array', enum: ['a'] } }),
    { message: `${pre}has enum but type is array — enum needs string, number, or boolean` },
  );
  assert.throws(
    () => validate({}, { status: { type: 'string', min: 5, max: 1 } }),
    { message: `${pre}has min > max` },
  );
  assert.throws(
    () => validate({}, { status: { type: 'boolean', min: 1 } }),
    { message: `${pre}has min but type is boolean — bounds need type string or number` },
  );
  assert.throws(
    () => validate({}, { status: { type: 'string', min: 'one' } }),
    { message: `${pre}has min "one" — use a finite number` },
  );
  assert.throws(
    () => validate({}, { status: { type: 'number', format: 'email' } }),
    { message: `${pre}has format but type is number — format needs type string` },
  );
  assert.throws(
    () => validate({}, { status: { type: 'string', format: 'emails' } }),
    { message: `${pre}has format "emails" — use email or date` },
  );
});

test('validated(): object form wraps handlers and rejects before the handler runs', async () => {
  let ran = false;
  const wrapped = validated({ status: { type: 'string', enum: ['a', 'b'] } })(async (ctx) => {
    ran = true;
    return [201, { got: ctx.body.status }];
  });
  assert.deepEqual(
    await wrapped({ body: { status: 'c' } }),
    [400, { error: 'field "status" must be one of: a, b' }],
  );
  assert.equal(ran, false);
  assert.deepEqual(await wrapped({ body: { status: 'a' } }), [201, { got: 'a' }]);
  assert.equal(ran, true);
});

test('validate(): enum members are cross-checked against type, bounds, and format at import', () => {
  const pre = 'invalid validation schema: field "status" ';
  // A member the runtime filters could never accept made every request 400
  // blaming the client — the schema is broken, so it throws at import now.
  assert.throws(
    () => validate({}, { status: { type: 'string', enum: [1, 2] } }),
    { message: `${pre}has enum member 1 which is not a string` },
  );
  assert.throws(
    () => validate({}, { status: { type: 'number', enum: ['a', 'b'] } }),
    { message: `${pre}has enum member "a" which is not a number` },
  );
  assert.throws(
    () => validate({}, { status: { type: 'boolean', enum: [true, 1] } }),
    { message: `${pre}has enum member 1 which is not a boolean` },
  );
  assert.throws(
    () => validate({}, { status: { type: 'number', enum: [1, 5], min: 10 } }),
    { message: `${pre}has enum member 1 below min 10` },
  );
  assert.throws(
    () => validate({}, { status: { type: 'string', enum: ['a', 'ab'], min: 2 } }),
    { message: `${pre}has enum member "a" shorter than min 2` },
  );
  assert.throws(
    () => validate({}, { status: { type: 'number', enum: [1, 50], max: 10 } }),
    { message: `${pre}has enum member 50 above max 10` },
  );
  assert.throws(
    () => validate({}, { status: { type: 'string', enum: ['ab', 'abc'], max: 2 } }),
    { message: `${pre}has enum member "abc" longer than max 2` },
  );
  assert.throws(
    () => validate({}, { status: { type: 'string', enum: ['nope'], format: 'email' } }),
    { message: `${pre}has enum member "nope" which is not a valid email` },
  );
  assert.throws(
    () => validate({}, { status: { type: 'string', enum: ['2026-02-30'], format: 'date' } }),
    { message: `${pre}has enum member "2026-02-30" which is not a valid ISO 8601 date` },
  );
  // The bounds errors still render NaN as NaN, not JSON's null.
  assert.throws(
    () => validate({}, { status: { type: 'number', min: NaN } }),
    { message: 'invalid validation schema: field "status" has min NaN — use a finite number' },
  );
});

test('validate(): satisfiable enum+bounds schemas import and route as before', () => {
  const schema = { level: { type: 'number', enum: [1, 3], min: 0, max: 5 } };
  assert.equal(validate({ level: 3 }, schema), null);
  assert.deepEqual(
    validate({ level: 2 }, schema),
    [400, { error: 'field "level" must be one of: 1, 3' }],
  );
  assert.equal(validate({ word: 'ab' }, { word: { type: 'string', enum: ['ab', 'abc'], min: 2 } }), null);
  assert.equal(validate({ active: true }, { active: { type: 'boolean', enum: [true, false] } }), null);
});
