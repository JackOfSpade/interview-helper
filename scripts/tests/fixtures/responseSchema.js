// A small JSON Schema check, so suites can prove that the schemas the app puts in its
// prompts accept and refuse the right replies. Keywords: type, enum, const, lengths,
// pattern, bounds, items, properties, required, additionalProperties, allOf, anyOf, oneOf.

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function joinPath(parent, segment) {
  if (typeof segment === 'number') return `${parent}[${segment}]`;
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(segment)
    ? `${parent}.${segment}`
    : `${parent}[${JSON.stringify(segment)}]`;
}

function sameJsonValue(left, right) {
  if (left === right) return true;
  if (Number.isNaN(left) || Number.isNaN(right)) return false;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left)) {
    return left.length === right.length && left.every((item, index) => sameJsonValue(item, right[index]));
  }
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length
    && leftKeys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && sameJsonValue(left[key], right[key]));
}

function matchesType(value, type) {
  switch (type) {
    case 'object': return isObject(value);
    case 'array': return Array.isArray(value);
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value);
    case 'boolean': return typeof value === 'boolean';
    case 'null': return value === null;
    default: return false;
  }
}

const compiledPatterns = new Map();
function compiledPattern(pattern) {
  let regex = compiledPatterns.get(pattern);
  if (!regex) {
    regex = new RegExp(pattern);
    compiledPatterns.set(pattern, regex);
  }
  return regex;
}

function validate(value, schema, path, errors) {
  if (!schema || typeof schema !== 'object') return;

  // These combinators are not currently used by aiSchemas.js, but supporting
  // them keeps this validator honest if a response contract gains a modest
  // union/composition before we adopt a declared full JSON-Schema package.
  if (Array.isArray(schema.allOf)) {
    for (const part of schema.allOf) validate(value, part, path, errors);
  }
  if (Array.isArray(schema.anyOf)) {
    const matches = schema.anyOf.some((part) => {
      const branchErrors = [];
      validate(value, part, path, branchErrors);
      return branchErrors.length === 0;
    });
    if (!matches) errors.push({ path, message: 'must match at least one allowed schema variant' });
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((part) => {
      const branchErrors = [];
      validate(value, part, path, branchErrors);
      return branchErrors.length === 0;
    }).length;
    if (matches !== 1) errors.push({ path, message: `must match exactly one allowed schema variant (matched ${matches})` });
  }

  if (schema.type !== undefined) {
    const accepted = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!accepted.some((type) => matchesType(value, type))) {
      errors.push({ path, message: `must be ${accepted.join(' or ')} (received ${Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value})` });
      return;
    }
  }

  if (schema.enum && !schema.enum.some((candidate) => sameJsonValue(value, candidate))) {
    errors.push({ path, message: `must be one of: ${schema.enum.map((candidate) => JSON.stringify(candidate)).join(', ')}` });
  }
  if (Object.prototype.hasOwnProperty.call(schema, 'const') && !sameJsonValue(value, schema.const)) {
    errors.push({ path, message: `must equal ${JSON.stringify(schema.const)}` });
  }

  if (typeof value === 'string') {
    // JSON Schema string lengths count characters (code points), not UTF-16 units.
    const length = schema.minLength !== undefined || schema.maxLength !== undefined ? [...value].length : 0;
    if (schema.minLength !== undefined && length < schema.minLength) {
      errors.push({ path, message: `must contain at least ${schema.minLength} character${schema.minLength === 1 ? '' : 's'}` });
    }
    if (schema.maxLength !== undefined && length > schema.maxLength) {
      errors.push({ path, message: `must contain at most ${schema.maxLength} character${schema.maxLength === 1 ? '' : 's'}` });
    }
    if (schema.pattern !== undefined && !compiledPattern(schema.pattern).test(value)) {
      errors.push({ path, message: `must match pattern ${JSON.stringify(schema.pattern)}` });
    }
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push({ path, message: `must be greater than or equal to ${schema.minimum}` });
    if (schema.maximum !== undefined && value > schema.maximum) errors.push({ path, message: `must be less than or equal to ${schema.maximum}` });
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) errors.push({ path, message: `must be greater than ${schema.exclusiveMinimum}` });
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) errors.push({ path, message: `must be less than ${schema.exclusiveMaximum}` });
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push({ path, message: `must contain at least ${schema.minItems} item${schema.minItems === 1 ? '' : 's'}` });
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push({ path, message: `must contain at most ${schema.maxItems} item${schema.maxItems === 1 ? '' : 's'}` });
    if (schema.items && typeof schema.items === 'object') {
      value.forEach((item, index) => validate(item, schema.items, joinPath(path, index), errors));
    }
  }

  if (isObject(value)) {
    for (const key of schema.required || []) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) {
        errors.push({ path, message: `is missing required property ${JSON.stringify(key)}` });
      }
    }
    const properties = schema.properties || {};
    for (const [key, child] of Object.entries(properties)) {
      if (Object.prototype.hasOwnProperty.call(value, key)) validate(value[key], child, joinPath(path, key), errors);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(properties, key)) {
          errors.push({ path: joinPath(path, key), message: 'is not an allowed property' });
        }
      }
    } else if (isObject(schema.additionalProperties)) {
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(properties, key)) {
          validate(value[key], schema.additionalProperties, joinPath(path, key), errors);
        }
      }
    }
  }
}

/**
 * Validate a JSON-compatible value against the response schema passed by the
 * caller. Returns every error so the thrown provider message identifies the
 * field(s) that need attention rather than looking like a generic JSON error.
 */
export function validateResponseSchema(value, schema) {
  const errors = [];
  validate(value, schema, '$', errors);
  return errors;
}

