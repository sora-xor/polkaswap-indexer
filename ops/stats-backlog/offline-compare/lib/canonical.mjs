// Canonical, key-order-independent comparison of decoded values.
//
// Two documents are logically equal when this canonical form is equal: object keys are sorted, and every scalar
// carries its type, so '1' and 1, null and undefined, or a bigint and a number never compare equal. A missing key
// and a key whose value is undefined stay distinct. Byte arrays compare by content.

const isBytes = (value) => value instanceof Uint8Array;

/** Deterministic text for any value msgpackr or the writer's normalization can produce. */
export function canonical(value) {
  if (value === null) return 'n';
  switch (typeof value) {
    case 'undefined': return 'u';
    case 'boolean': return value ? 't' : 'f';
    case 'number': return Object.is(value, -0) ? 'd-0' : `d${String(value)}`;
    case 'bigint': return `i${value.toString()}`;
    case 'string': return `s${JSON.stringify(value)}`;
    case 'object': {
      if (isBytes(value)) return `b${Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('hex')}`;
      if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
      if (value instanceof Date) return `D${value.toISOString()}`;
      if (value instanceof Map) {
        return `M{${[...value.entries()].map(([k, v]) => [canonical(k), canonical(v)]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
          .map(([k, v]) => `${k}:${v}`).join(',')}}`;
      }
      if (value instanceof Set) return `S{${[...value].map(canonical).sort().join(',')}}`;
      const keys = Object.keys(value).sort();
      return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
    }
    default:
      return `?${typeof value}`;
  }
}

export const canonicalEqual = (left, right) => canonical(left) === canonical(right);

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) && !isBytes(value) &&
  !(value instanceof Date) && !(value instanceof Map) && !(value instanceof Set);

/**
 * Leaf differences between two values as `{ path, private, reference }`, with `undefined` for a missing key.
 * Objects recurse by key and arrays by index while both lengths agree; anything else is one leaf.
 */
export function diffPaths(left, right, path = '', out = [], limit = 10_000, segments = []) {
  if (out.length >= limit) return out;
  if (canonical(left) === canonical(right)) return out;
  if (isPlainObject(left) && isPlainObject(right)) {
    const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
    for (const key of keys) {
      const leftHas = Object.hasOwn(left, key), rightHas = Object.hasOwn(right, key);
      const child = path ? `${path}.${key}` : key;
      if (!leftHas || !rightHas) out.push({ path: child, key: JSON.stringify([...segments, key]), private: leftHas ? left[key] : undefined,
        reference: rightHas ? right[key] : undefined, missing: leftHas ? 'reference' : 'private' });
      else diffPaths(left[key], right[key], child, out, limit, [...segments, key]);
      if (out.length >= limit) break;
    }
    return out;
  }
  if (Array.isArray(left) && Array.isArray(right) && left.length === right.length) {
    for (let index = 0; index < left.length && out.length < limit; index += 1) {
      diffPaths(left[index], right[index], `${path}[${index}]`, out, limit, [...segments, index]);
    }
    return out;
  }
  out.push({ path: path || '(root)', key: JSON.stringify(segments), private: left, reference: right });
  return out;
}

/** The structural key of a field path, as diffPaths reports it: decisions never parse dotted text. */
export const fieldKey = (...segments) => JSON.stringify(segments);

/** The value at a dotted path, or undefined. */
export function valueAt(value, path) {
  let current = value;
  for (const part of path.split('.')) {
    if (!isPlainObject(current) || !Object.hasOwn(current, part)) return undefined;
    current = current[part];
  }
  return current;
}

/** A JSON-safe, bounded rendering for receipts. */
export function preview(value, maxChars = 240) {
  let text;
  try {
    text = JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? `${item}n` : isBytes(item)
      ? `0x${Buffer.from(item.buffer, item.byteOffset, item.byteLength).toString('hex')}` : item === undefined ? '(undefined)' : item));
  } catch (error) {
    text = `(unrenderable: ${error instanceof Error ? error.message : String(error)})`;
  }
  if (text === undefined) text = '(undefined)';
  return text.length > maxChars ? `${text.slice(0, maxChars)}…(${text.length} chars)` : text;
}

/** Collapse array indices so field histograms group equivalent paths. */
export const pathPattern = (path) => path.replace(/\[\d+\]/g, '[]');
