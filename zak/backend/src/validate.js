// Small input validators. Each reads obj[key], returns a clean value (or null when optional
// and missing), and throws a 400 HttpError naming the field when the value is invalid.
import { bad, notFound } from './errors.js';

const missing = (v) => v === undefined || v === null || v === '';

export function str(o, k, { required = false, min = 1, max = 500, pattern, lower = false, upper = false } = {}) {
  const v = o?.[k];
  if (missing(v)) {
    if (required) throw bad(`${k} is required`);
    return null;
  }
  if (typeof v !== 'string') throw bad(`${k} must be text`);
  let s = v.trim();
  if (lower) s = s.toLowerCase();
  if (upper) s = s.toUpperCase();
  if (s.length < min || s.length > max) throw bad(`${k} must be ${min}–${max} characters`);
  if (pattern && !pattern.test(s)) throw bad(`${k} has an invalid format`);
  return s;
}

export function int(o, k, { required = false, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER, def = null } = {}) {
  const v = o?.[k];
  if (missing(v)) {
    if (required) throw bad(`${k} is required`);
    return def;
  }
  if (!Number.isInteger(v)) throw bad(`${k} must be a whole number`);
  if (v < min || v > max) throw bad(`${k} must be between ${min} and ${max}`);
  return v;
}

export function num(o, k, { required = false, min = -Infinity, max = Infinity } = {}) {
  const v = o?.[k];
  if (missing(v)) {
    if (required) throw bad(`${k} is required`);
    return null;
  }
  if (typeof v !== 'number' || !Number.isFinite(v)) throw bad(`${k} must be a number`);
  if (v < min || v > max) throw bad(`${k} must be between ${min} and ${max}`);
  return v;
}

export function oneOf(o, k, values, { required = false, def = null } = {}) {
  const v = o?.[k];
  if (missing(v)) {
    if (required) throw bad(`${k} is required`);
    return def;
  }
  if (!values.includes(v)) throw bad(`${k} must be one of: ${values.join(', ')}`);
  return v;
}

export function bool(o, k, { def = null } = {}) {
  const v = o?.[k];
  if (v === undefined || v === null) return def;
  if (typeof v !== 'boolean') throw bad(`${k} must be true or false`);
  return v;
}

export function phone(o, k, { required = false } = {}) {
  const s = str(o, k, { required, max: 30 });
  if (s === null) return null;
  const n = s.replace(/[\s().-]/g, '');
  if (!/^\+?[0-9]{6,16}$/.test(n)) throw bad(`${k} is not a valid mobile number`);
  return n;
}

export function email(o, k, { required = false } = {}) {
  return str(o, k, { required, max: 254, lower: true, pattern: /^[^@\s]+@[^@\s]+\.[^@\s]+$/ });
}

/** Both coordinates or neither. */
export function coords(o, { required = false, latKey = 'latitude', lngKey = 'longitude' } = {}) {
  const lat = o?.[latKey];
  const lng = o?.[lngKey];
  if (missing(lat) && missing(lng)) {
    if (required) throw bad(`${latKey} and ${lngKey} are required (use the device GPS)`);
    return { lat: null, lng: null };
  }
  if (typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng)
      || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw bad('Invalid location');
  }
  return { lat, lng };
}

export function date(o, k, { required = false } = {}) {
  const s = str(o, k, { required, max: 10, pattern: /^\d{4}-\d{2}-\d{2}$/ });
  if (s === null) return null;
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) throw bad(`${k} is not a real date`);
  return s;
}

export function id(o, k, { required = false } = {}) {
  return int(o, k, { required, min: 1 });
}

export function idList(o, k, { required = true, max = 100 } = {}) {
  const v = o?.[k];
  if (!Array.isArray(v) || (required && v.length === 0)) throw bad(`${k} must be a non-empty list`);
  if (v.length > max) throw bad(`${k} can have at most ${max} entries`);
  for (const x of v) if (!Number.isInteger(x) || x < 1) throw bad(`${k} must contain ids`);
  return [...new Set(v)];
}

/** Route params: anything that is not a positive integer is simply "not found". */
export function paramId(v) {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 1) throw notFound();
  return n;
}
