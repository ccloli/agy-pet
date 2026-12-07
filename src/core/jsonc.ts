/**
 * Strips single-line (//), block (/* ... *\/) comments, and trailing commas
 * from JSONC input while preserving string literals intact.
 */
export function stripJsonc(input: string): string {
  let out = '';
  let i = 0;
  const len = input.length;
  let inString = false;
  let escaped = false;

  while (i < len) {
    const ch = input[i]!;
    const next = i + 1 < len ? input[i + 1] : '';

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    // Line comment
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && input[i] !== '\n' && input[i] !== '\r') {
        i += 1;
      }
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len) {
        if (input[i] === '*' && input[i + 1] === '/') {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }

  // Strip trailing commas before ] or } outside strings
  let cleaned = '';
  inString = false;
  escaped = false;
  for (let j = 0; j < out.length; j += 1) {
    const ch = out[j]!;
    if (inString) {
      cleaned += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }

    if (ch === ',') {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k]!)) {
        k += 1;
      }
      if (out[k] === '}' || out[k] === ']') {
        continue;
      }
    }

    cleaned += ch;
  }

  return cleaned;
}

export function parseJsonc<T = unknown>(input: string): T {
  const withoutBom = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  return JSON.parse(stripJsonc(withoutBom)) as T;
}
