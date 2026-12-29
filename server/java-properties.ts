/**
 * Java `.properties` parsing with the same semantics as
 * java.util.Properties (the parser Minecraft itself uses).
 *
 * Security round5: several call sites used to read keys with a plain
 * text split on the first `=`/`:`/whitespace. That is a parser
 * differential — `online\u002dmode=false`, `rcon\.password=x` and a
 * key split over a continuation line (`online-\` + `mode=false`) all
 * name the dangerous key to Java while looking innocuous to a text
 * scan, so modpack/snap/recipe protections could be bypassed by
 * encoding the key. Every properties read/strip/replace now goes
 * through this one parser: logical lines (odd-trailing-backslash
 * continuations), comments, `=`/`:`/whitespace separators, escape
 * decoding (including `\uXXXX` with multiple `u`s), and
 * last-duplicate-wins lookup.
 */

export interface JavaPropertyLine {
  /** Physical lines of this logical line, joined with '\n'. */
  raw: string;
  /** Decoded key, or null for blank/comment lines. */
  key: string | null;
  /** Decoded value ('' when the line has no value), null for blank/comment. */
  value: string | null;
}

const WS = new Set([' ', '\t', '\f']);

/** Decode properties escapes: \uXXXX (any number of u), \t \n \r \f,
 *  and \x -> x for everything else (\\. \\= \\: \\  \\# \\! \\\\ …).
 *  A malformed \u is left as a literal 'u' — Java would refuse the
 *  whole file, so it can never name a real key on the server. */
export function decodeJavaPropertyEscapes(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== '\\' || i + 1 >= raw.length) {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    if (next === 'u') {
      let j = i + 1;
      while (raw[j] === 'u') j++;
      const hex = raw.slice(j, j + 4);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        out += String.fromCharCode(Number.parseInt(hex, 16));
        i = j + 3;
      } else {
        out += 'u';
        i = j - 1;
      }
      continue;
    }
    out += next === 't' ? '\t'
      : next === 'n' ? '\n'
        : next === 'r' ? '\r'
          : next === 'f' ? '\f'
            : next;
    i++;
  }
  return out;
}

function endsWithOddBackslashes(line: string): boolean {
  let count = 0;
  for (let i = line.length - 1; i >= 0 && line[i] === '\\'; i--) count++;
  return count % 2 === 1;
}

/** Split into logical lines exactly like Properties.load: a physical
 *  line ending in an odd number of backslashes continues onto the
 *  next, whose leading whitespace is stripped. */
export function parseJavaProperties(text: string): JavaPropertyLine[] {
  const physical = text.split(/\r\n|\r|\n/);
  const logical: string[] = [];
  for (const line of physical) {
    const prev = logical[logical.length - 1];
    if (prev !== undefined && endsWithOddBackslashes(prevRaw(prev))) {
      logical[logical.length - 1] = `${prev}\n${line}`;
    } else {
      logical.push(line);
    }
  }
  return logical.map((raw) => {
    const parts = raw.split('\n');
    const joined = parts.map((part, idx) => {
      /* Continuation: drop the single trailing backslash that joins
         this part to the next, and strip the next part's leading
         whitespace — exactly Properties.load's logical-line rule. */
      const body = idx < parts.length - 1 ? part.slice(0, -1) : part;
      return idx === 0 ? body : body.replace(/^[ \t\f]+/, '');
    }).join('');
    return { raw, ...parseLogicalLine(joined) };
  });
}

/* The continuation test must look at the last physical line only. */
function prevRaw(logicalRaw: string): string {
  const idx = logicalRaw.lastIndexOf('\n');
  return idx === -1 ? logicalRaw : logicalRaw.slice(idx + 1);
}

function parseLogicalLine(line: string): { key: string | null; value: string | null } {
  let i = 0;
  while (i < line.length && WS.has(line[i])) i++;
  if (i >= line.length || line[i] === '#' || line[i] === '!') {
    return { key: null, value: null };
  }
  /* Key scan decodes escapes on the fly: `\u003d` / `\u0020` become
     a real separator in Java (unicode conversion happens while the
     logical line is read), while `\=` / `\ ` stay part of the key.
     A plain raw scan misreads `motd\u003dold` as key `motd=`. */
  let key = '';
  while (i < line.length) {
    const ch = line[i];
    if (ch === '\\' && i + 1 < line.length) {
      if (line[i + 1] === 'u') {
        let j = i + 1;
        while (line[j] === 'u') j++;
        const hex = line.slice(j, j + 4);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          const decoded = String.fromCharCode(Number.parseInt(hex, 16));
          if (WS.has(decoded) || decoded === '=' || decoded === ':') {
            i = j + 4;
            return finishValue(line, i, key, decoded);
          }
          key += decoded;
          i = j + 4;
          continue;
        }
      }
      key += decodeJavaPropertyEscapes(line.slice(i, i + 2));
      i += 2;
      continue;
    }
    if (WS.has(ch) || ch === '=' || ch === ':') break;
    key += ch;
    i++;
  }
  return finishValue(line, i, key, null);
}

function finishValue(
  line: string, start: number, key: string, unicodeSeparator: string | null,
): { key: string; value: string } {
  let i = start;
  if (unicodeSeparator !== null && unicodeSeparator !== '=' && unicodeSeparator !== ':') {
    /* Whitespace separator: an optional = or : may still follow. */
    while (i < line.length && WS.has(line[i])) i++;
    if (line[i] === '=' || line[i] === ':') i++;
  } else if (unicodeSeparator === null) {
    while (i < line.length && WS.has(line[i])) i++;
    if (line[i] === '=' || line[i] === ':') i++;
  }
  while (i < line.length && WS.has(line[i])) i++;
  return { key, value: decodeJavaPropertyEscapes(line.slice(i)) };
}

/** Last duplicate wins, like Properties.load into a Hashtable. */
export function javaPropertyValue(text: string, wantedKey: string): string | null {
  let value: string | null = null;
  for (const line of parseJavaProperties(text)) {
    if (line.key !== null && line.key.toLowerCase() === wantedKey.toLowerCase()) {
      value = line.value;
    }
  }
  return value;
}

/** Remove every logical line whose decoded key matches the predicate
 *  (predicate receives the lowercased decoded key). Unrelated lines,
 *  comments and blanks keep their original physical text. */
export function stripJavaPropertyKeys(
  text: string,
  shouldStrip: (lowerKey: string) => boolean,
): string {
  return parseJavaProperties(text)
    .filter((line) => line.key === null || !shouldStrip(line.key.toLowerCase()))
    .map((line) => line.raw)
    .join('\n');
}
