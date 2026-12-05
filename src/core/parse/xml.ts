/**
 * A minimal, NON-validating XML tokenizer for the track formats we import (GPX, TCX, Apple Health's
 * export.xml), plus the small value helpers those formats share (date-times, numbers, text).
 *
 * Two levels: `scanXml` reports raw tags and text; `walkXml` sits on top of it and keeps track of
 * which element is inside which, which is what a format parser usually wants.
 *
 * Why not `DOMParser`: it does not exist in Web Workers or in Node, it refuses the slightly broken
 * files real devices and services write (a Strava export that starts with spaces, an unknown
 * `&entity;`, a recording that stops mid-file), and it builds a full tree for documents that can be
 * 100 MB. This scanner walks the string once, reports what it sees and never throws.
 *
 * What it deliberately does not do: check well-formedness, resolve namespaces (prefixes are simply
 * dropped), expand DTD-defined entities, or normalise whitespace inside attribute values.
 */

export interface XmlHandler {
  /**
   * A start tag. `name` is the LOCAL name: any namespace prefix is removed, because every producer
   * picks its own ("gpxtpx:hr", "ns3:hr") and some put one on the core elements too. Attribute
   * names are kept exactly as written (including a prefix such as "xsi:type"); values are
   * entity-decoded. For `<a/>`, `selfClosing` is true and NO `close` event follows.
   * `attrs` is read-only: elements without attributes (most of a track file) all receive the same
   * frozen empty object, which spares one allocation per element.
   */
  open?(name: string, attrs: Readonly<Record<string, string>>, selfClosing: boolean): void | false;
  /** An end tag (`</a>`), by local name. Not emitted for self-closing tags. */
  close?(name: string): void | false;
  /**
   * Character data, entity-decoded; CDATA sections arrive here verbatim. One run of text can come
   * in several calls (around a comment or CDATA section). Runs that are only whitespace, which is
   * what indentation between elements looks like, are not reported at all.
   */
  text?(text: string): void | false;
  /**
   * Optional speed-up for huge attribute-heavy files (Apple's export.xml has millions of
   * `<Record .../>` elements nobody reads): when given, attributes are only parsed for elements
   * for which this returns true; every other `open` receives an empty object.
   */
  wantsAttrs?(name: string): boolean;
}

/** Every code unit up to and including the space (tab, CR, LF, other controls) is whitespace. */
const MAX_WS = 32;
const BANG = 33; // !
const DQUOTE = 34; // "
const HASH = 35; // #
const SQUOTE = 39; // '
const DASH = 45; // -
const SLASH = 47; // /
const COLON = 58; // :
const SEMI = 59; // ;
const LT = 60; // <
const EQUALS = 61; // =
const GT = 62; // >
const QUESTION = 63; // ?
const LBRACKET = 91; // [
const RBRACKET = 93; // ]
const UNDERSCORE = 95; // _
const BOM = 0xfeff;

/** Shared by every element without (wanted) attributes; frozen so that sharing cannot leak. */
const NO_ATTRS: Readonly<Record<string, string>> = Object.freeze({});

/**
 * Walk `text` once and report start tags, end tags and text to `handler`. Any handler method may
 * return `false` to stop the scan early.
 *
 * Tolerated: a byte-order mark and whitespace before the XML declaration, processing instructions,
 * comments, CDATA, a DOCTYPE with an internal subset, attributes in either quote style spread over
 * several lines, `>` inside quoted values, unquoted or value-less attributes, a `<` that does not
 * start a tag, unknown entities (left as written) and input that ends in the middle of anything.
 *
 * Returns the index just past the last construct that was read completely: `text.length` for input
 * that ends cleanly, or the index of the `<` that opens a tag, comment, CDATA section or DOCTYPE
 * whose end is missing. Whole-document callers can ignore it. Callers that feed a huge file in
 * pieces keep `text.slice(result)` and put it in front of the next piece (text between tags may
 * then arrive split at a piece boundary).
 *
 * Speed matters here (50-100 MB inputs): everything is located with `indexOf`/`charCodeAt`, and
 * every search that can fail ends the scan, so the work stays linear in the input size.
 */
export function scanXml(text: string, handler: XmlHandler): number {
  const n = text.length;
  let pos = n > 0 && text.charCodeAt(0) === BOM ? 1 : 0;

  while (pos < n) {
    // --- Character data up to the next thing that really is markup ---------------------------
    let lt = text.indexOf('<', pos);
    while (lt !== -1 && lt + 1 < n && !startsMarkup(text.charCodeAt(lt + 1))) {
      lt = text.indexOf('<', lt + 1); // "a < b": a literal '<', part of the text
    }
    const textEnd = lt === -1 ? n : lt;
    if (textEnd > pos && handler.text && !isBlank(text, pos, textEnd)) {
      if (handler.text(decodeXmlEntities(text.substring(pos, textEnd))) === false) return textEnd;
    }
    if (lt === -1) return n;
    if (lt + 1 >= n) return lt; // input ends with a lone '<'

    const c = text.charCodeAt(lt + 1);

    // --- End tag ---------------------------------------------------------------------------
    if (c === SLASH) {
      const gt = text.indexOf('>', lt + 2);
      if (gt === -1) return lt;
      if (handler.close) {
        let start = lt + 2;
        let end = start;
        while (end < gt) {
          const ch = text.charCodeAt(end);
          if (ch <= MAX_WS) break;
          if (ch === COLON) start = end + 1;
          end++;
        }
        if (handler.close(text.substring(start, end)) === false) return gt + 1;
      }
      pos = gt + 1;
      continue;
    }

    // --- Comment, CDATA, DOCTYPE -------------------------------------------------------------
    if (c === BANG) {
      if (text.charCodeAt(lt + 2) === DASH && text.charCodeAt(lt + 3) === DASH) {
        const end = text.indexOf('-->', lt + 4);
        if (end === -1) return lt;
        pos = end + 3;
      } else if (text.startsWith('[CDATA[', lt + 2)) {
        const end = text.indexOf(']]>', lt + 9);
        if (end === -1) return lt;
        if (end > lt + 9 && handler.text) {
          if (handler.text(text.substring(lt + 9, end)) === false) return end + 3;
        }
        pos = end + 3;
      } else {
        const end = skipDeclaration(text, lt + 2, n);
        if (end === -1) return lt;
        pos = end;
      }
      continue;
    }

    // --- Processing instruction, including the <?xml ...?> declaration -------------------------
    if (c === QUESTION) {
      const end = text.indexOf('?>', lt + 2);
      if (end === -1) return lt;
      pos = end + 2;
      continue;
    }

    // --- Start tag ---------------------------------------------------------------------------
    let i = lt + 1;
    let nameStart = i;
    let ch = 0;
    while (i < n) {
      ch = text.charCodeAt(i);
      if (ch === GT || ch === SLASH || ch <= MAX_WS) break;
      if (ch === COLON) nameStart = i + 1;
      i++;
    }
    if (i >= n) return lt;
    const name = text.substring(nameStart, i);

    let attrs: Record<string, string> | undefined;
    let selfClosing = false;
    if (ch === GT) {
      i++; // the common case in track files: <time>, <ele>, <trkseg> ... no attributes at all
    } else {
      /** Whether attributes are parsed or merely stepped over; decided at the first attribute. */
      let want: boolean | undefined;
      for (;;) {
        while (i < n && text.charCodeAt(i) <= MAX_WS) i++;
        if (i >= n) return lt;
        ch = text.charCodeAt(i);
        if (ch === GT) {
          i++;
          break;
        }
        if (ch === SLASH) {
          if (text.charCodeAt(i + 1) === GT) {
            selfClosing = true;
            i += 2;
            break;
          }
          i++;
          continue;
        }

        want ??=
          handler.open !== undefined &&
          (handler.wantsAttrs === undefined || handler.wantsAttrs(name) === true);

        // Attribute name, up to '=' (or whatever ends it in sloppy markup).
        const keyStart = i;
        while (i < n) {
          ch = text.charCodeAt(i);
          if (ch === EQUALS || ch === GT || ch === SLASH || ch <= MAX_WS) break;
          i++;
        }
        const keyEnd = i;
        while (i < n && text.charCodeAt(i) <= MAX_WS) i++;
        if (i >= n) return lt;
        if (text.charCodeAt(i) !== EQUALS) {
          // HTML-style attribute without a value.
          if (want && keyEnd > keyStart) (attrs ??= {})[text.substring(keyStart, keyEnd)] = '';
          continue;
        }
        i++;
        while (i < n && text.charCodeAt(i) <= MAX_WS) i++;
        if (i >= n) return lt;

        ch = text.charCodeAt(i);
        let valueStart: number;
        let valueEnd: number;
        if (ch === DQUOTE || ch === SQUOTE) {
          // Jump straight to the closing quote: this is what makes '>' inside a value harmless.
          valueStart = i + 1;
          valueEnd = text.indexOf(ch === DQUOTE ? '"' : "'", valueStart);
          if (valueEnd === -1) return lt;
          i = valueEnd + 1;
        } else {
          // Unquoted value (not XML, but seen): runs to the next whitespace or '>'.
          valueStart = i;
          while (i < n) {
            ch = text.charCodeAt(i);
            if (ch === GT || ch <= MAX_WS) break;
            i++;
          }
          if (i >= n) return lt;
          valueEnd = i;
          if (ch === GT && valueEnd > valueStart && text.charCodeAt(valueEnd - 1) === SLASH) {
            valueEnd--; // <a b=c/>
            selfClosing = true;
          }
        }
        if (want && keyEnd > keyStart) {
          (attrs ??= {})[text.substring(keyStart, keyEnd)] = decodeXmlEntities(
            text.substring(valueStart, valueEnd),
          );
        }
      }
    }
    if (handler.open && handler.open(name, attrs ?? NO_ATTRS, selfClosing) === false) return i;
    pos = i;
  }
  return n;
}

export interface XmlElementHandler {
  /**
   * An element starts. `parent` is the local name of the element it sits directly in (undefined
   * for the root). Element names repeat with different meanings in these formats (`<name>` of a
   * track, of a waypoint, of an author), so the parent is what tells them apart.
   */
  enter(name: string, attrs: Readonly<Record<string, string>>, parent: string | undefined): void;
  /**
   * The element ends: by its end tag, by `/>`, or because the end tag of an enclosing element
   * arrived first (then every element still open inside it is left, innermost first).
   * NOT called for elements that are still open when the input runs out, so that a parser can tell
   * a complete element from one the file was cut off in.
   */
  leave(name: string): void;
  /** Same as `XmlHandler.text`. */
  text?(text: string): void;
}

/** walkXml: how many elements may be open inside one another before deeper ones are passed over. */
const MAX_DEPTH = 1_000_000;

/**
 * `scanXml` plus bookkeeping of the open elements: every element gets one `enter` and (unless the
 * input ends inside it) one `leave`, properly nested, whatever the markup looks like.
 * An end tag that matches nothing open (a typo, a leftover) is ignored. Elements nested more than
 * MAX_DEPTH deep are passed over without a word.
 */
export function walkXml(text: string, handler: XmlElementHandler): void {
  /** Local names of the elements we are inside of, outermost first. */
  const stack: string[] = [];
  /**
   * Elements opened beyond MAX_DEPTH and not yet closed. They are not reported and not kept. The
   * formats read here nest a dozen levels at most; the limit is as generous as it is because a
   * sloppily written file may leave every point unclosed, which reads as nesting. What it stops is
   * a file of tens of millions of unclosed elements having every one remembered until the end.
   */
  let tooDeep = 0;
  // Looking for the element a mismatched end tag belongs to walks the stack, and finding nothing
  // walks all of it. This allowance for such fruitless searches keeps a file made of thousands of
  // unclosed elements followed by thousands of stray end tags from taking quadratic time; real
  // files do not come anywhere near it.
  let fruitlessSearchBudget = 4 * text.length + 1024;
  const scanHandler: XmlHandler = {
    open(name, attrs, selfClosing) {
      if (stack.length >= MAX_DEPTH) {
        if (!selfClosing) tooDeep++;
        return;
      }
      handler.enter(name, attrs, stack[stack.length - 1]);
      if (selfClosing) handler.leave(name);
      else stack.push(name);
    },
    close(name) {
      // Whatever closes while unreported elements are open is taken to close one of those.
      if (tooDeep > 0) {
        tooDeep--;
        return;
      }
      // Normally the innermost element; otherwise the nearest open element of that name, and
      // everything opened inside it and never closed ends with it.
      let index = stack.length - 1;
      if (stack[index] !== name) {
        if (fruitlessSearchBudget <= 0) return;
        index = stack.lastIndexOf(name);
        if (index === -1) {
          fruitlessSearchBudget -= stack.length;
          return;
        }
      }
      while (stack.length > index) handler.leave(stack.pop() as string);
    },
  };
  // Without a text callback the scanner does not even cut the text out of the document.
  if (handler.text) scanHandler.text = (chunk) => void handler.text?.(chunk);
  scanXml(text, scanHandler);
}

/** Can the character after a '<' begin a tag, comment, declaration or processing instruction? */
function startsMarkup(c: number): boolean {
  return (
    (c >= 97 && c <= 122) || // a-z
    (c >= 65 && c <= 90) || // A-Z
    c === SLASH ||
    c === BANG ||
    c === QUESTION ||
    c === UNDERSCORE ||
    c === COLON ||
    c >= 128 // non-ASCII letters are legal in names
  );
}

function isBlank(text: string, from: number, to: number): boolean {
  for (let i = from; i < to; i++) {
    if (text.charCodeAt(i) > MAX_WS) return false;
  }
  return true;
}

/**
 * Skip a `<!DOCTYPE ...>` (or any other `<!...>` declaration) starting just after the "<!".
 * Returns the index after its closing '>' or -1 when the input ends first.
 *
 * The first '>' is NOT the end when there is an internal subset: Apple Health's export.xml opens
 * with `<!DOCTYPE HealthData [ <!ELEMENT ...> <!ATTLIST ...> ... ]>`, a few hundred lines of
 * nested declarations, comments and quoted strings. So nesting is tracked across '<', '[' and
 * their closers, and quoted strings and comments (which may contain any of those) are jumped.
 *
 * The two kinds of nesting are counted separately, so that one slip inside the internal subset
 * does not cost the whole file: a declaration that lost its '>' (`<!ELEMENT a EMPTY` followed
 * directly by the next `<!ELEMENT ...>`; generated DTDs have shipped with such defects) leaves
 * one '<' open for good. With a single shared counter the final "]>" then no longer brings the
 * count back to zero, the DOCTYPE never ends, and every element of the document is skipped as
 * if it were part of it. The ']' that closes the subset therefore also ends whatever was left
 * open inside it; and a '>' too many inside the subset is ignored rather than counted as closing
 * the bracket.
 */
function skipDeclaration(text: string, from: number, n: number): number {
  let angles = 0; // '<' not yet closed by a '>'
  let brackets = 0; // '[' not yet closed by a ']'
  let i = from;
  while (i < n) {
    const ch = text.charCodeAt(i);
    if (ch === DQUOTE || ch === SQUOTE) {
      const end = text.indexOf(ch === DQUOTE ? '"' : "'", i + 1);
      if (end === -1) return -1;
      i = end + 1;
      continue;
    }
    if (ch === LT) {
      if (text.startsWith('!--', i + 1)) {
        const end = text.indexOf('-->', i + 4);
        if (end === -1) return -1;
        i = end + 3;
        continue;
      }
      if (text.charCodeAt(i + 1) === QUESTION) {
        const end = text.indexOf('?>', i + 2);
        if (end === -1) return -1;
        i = end + 2;
        continue;
      }
      angles++;
    } else if (ch === LBRACKET) {
      brackets++;
    } else if (ch === RBRACKET) {
      if (brackets > 0 && --brackets === 0) angles = 0;
    } else if (ch === GT) {
      if (angles > 0) angles--;
      else if (brackets === 0) return i + 1;
    }
    i++;
  }
  return -1;
}

/** Longest entity body we recognise is "#x10FFFF" / "#1114111" (8 characters). */
const MAX_ENTITY_BODY = 10;

/**
 * Replace the five predefined XML entities and numeric character references (`&#10;`, `&#x1F;`).
 * Anything else that looks like an entity (`&nbsp;`, a bare `&` in "Tom & Jerry") is left exactly
 * as written: track files in the wild contain both, and failing on them would lose the activity.
 */
export function decodeXmlEntities(s: string): string {
  let amp = s.indexOf('&');
  if (amp === -1) return s;
  const n = s.length;
  let out = '';
  let copied = 0;
  while (amp !== -1) {
    // Look for the ';' only a few characters ahead: an unbounded search per '&' would make text
    // full of bare ampersands quadratic.
    let semi = -1;
    const limit = Math.min(n, amp + 2 + MAX_ENTITY_BODY);
    for (let k = amp + 1; k < limit; k++) {
      if (s.charCodeAt(k) === SEMI) {
        semi = k;
        break;
      }
    }
    const replacement = semi === -1 ? undefined : entityValue(s, amp + 1, semi);
    if (replacement === undefined) {
      amp = s.indexOf('&', amp + 1);
    } else {
      out += s.substring(copied, amp) + replacement;
      copied = semi + 1;
      amp = s.indexOf('&', copied);
    }
  }
  return copied === 0 ? s : out + s.substring(copied);
}

function entityValue(s: string, from: number, to: number): string | undefined {
  if (s.charCodeAt(from) === HASH) {
    const second = s.charCodeAt(from + 1);
    const hex = second === 120 /* x */ || second === 88; /* X */
    const digitsFrom = hex ? from + 2 : from + 1;
    if (digitsFrom >= to) return undefined;
    let code = 0;
    for (let i = digitsFrom; i < to; i++) {
      const ch = s.charCodeAt(i);
      let digit: number;
      if (ch >= 48 && ch <= 57) digit = ch - 48;
      else if (hex && ch >= 97 && ch <= 102) digit = ch - 87;
      else if (hex && ch >= 65 && ch <= 70) digit = ch - 55;
      else return undefined;
      code = code * (hex ? 16 : 10) + digit;
    }
    // Outside Unicode, or NUL: not a character. Leave the reference as written.
    if (code === 0 || code > 0x10ffff) return undefined;
    return String.fromCodePoint(code);
  }
  switch (s.substring(from, to)) {
    case 'amp':
      return '&';
    case 'lt':
      return '<';
    case 'gt':
      return '>';
    case 'quot':
      return '"';
    case 'apos':
      return "'";
    default:
      return undefined;
  }
}

/**
 * yyyy-mm-dd, optionally followed by a time (seconds and fraction optional) and a zone.
 * Trimmed input only, with no unbounded whitespace runs in the pattern, so it cannot backtrack
 * badly whatever a file puts in a <time> element.
 */
const DATE_TIME =
  /^(\d{4})-(\d\d)-(\d\d)(?:[Tt ](\d\d):(\d\d)(?::(\d\d)(?:[.,](\d+))?)?(?: ?([Zz]|[+-]\d\d(?::?\d\d)?))?)?$/;

/**
 * Parse an XML Schema `dateTime` (ISO 8601) as written by GPS devices and fitness services into
 * epoch SECONDS (fractional when the source has sub-second precision). Returns NaN when the text
 * is not a date-time.
 *
 * Accepted: "2023-05-01T14:01:02Z", fractional seconds, numeric offsets ("+02:00", "+0200",
 * "+02"), a space instead of the "T", Apple's "2023-05-01 07:02:11 +0200", a bare date, and a
 * time with NO zone designator, which is read as UTC.
 *
 * Why not `Date.parse`: it reads a zone-less date-time as LOCAL time, so the same file would give
 * different timestamps depending on the time zone of the computer doing the import (GPS devices
 * that omit the "Z" still mean UTC), and what it accepts beyond the strict format differs between
 * browsers. The arithmetic below has no such surprises and allocates no Date objects.
 */
export function parseXmlDateTime(value: string | undefined): number {
  if (value === undefined) return NaN;
  const s = value.trim();
  if (s.length < 10 || s.length > 48) return NaN;
  const m = DATE_TIME.exec(s);
  if (!m) return NaN;

  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = m[4] === undefined ? 0 : Number(m[4]);
  const minute = m[5] === undefined ? 0 : Number(m[5]);
  const second = m[6] === undefined ? 0 : Number(m[6]);
  // 24:00 and second 60 are legal ISO 8601 (end of day, leap second); they simply roll over.
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 24 || minute > 59 || second > 60) {
    return NaN;
  }
  const fraction = m[7] === undefined ? 0 : Number(`0.${m[7]}`);

  let offsetS = 0;
  const zone = m[8];
  if (zone !== undefined && zone !== 'Z' && zone !== 'z') {
    const digits = zone.replace(':', '');
    const hours = Number(digits.substring(1, 3));
    const minutes = digits.length >= 5 ? Number(digits.substring(3, 5)) : 0;
    offsetS = (zone.charCodeAt(0) === DASH ? -1 : 1) * (hours * 3600 + minutes * 60);
  }

  return (
    daysFromCivil(year, month, day) * 86400 +
    hour * 3600 +
    minute * 60 +
    second +
    fraction -
    offsetS // "14:00+02:00" is 12:00 UTC
  );
}

/**
 * Days from 1970-01-01 to the given proleptic-Gregorian date (negative before 1970). This is the
 * well-known "days from civil" algorithm: shifting the year to start in March puts the leap day
 * last, which turns month lengths into the simple formula (153·m + 2) / 5.
 */
function daysFromCivil(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yearOfEra = y - era * 400;
  const dayOfYear = Math.floor((153 * (month > 2 ? month - 3 : month + 9) + 2) / 5) + day - 1;
  const dayOfEra =
    yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146097 + dayOfEra - 719468;
}

const DECIMAL = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * Longest number text that is still looked at. Honest numbers get surprisingly long: the GPX schema
 * types coordinates as `decimal`, so Java tools hold them in a BigDecimal, and one made straight
 * from a double prints every binary digit:
 * lat="52.5162700000000015177192835835739970207214355468750" (51 characters; more for values close
 * to zero). A lower limit would silently drop every point of such a file. The limit itself only
 * keeps megabytes of digits from being matched for nothing.
 */
const MAX_NUMBER_LENGTH = 256;

/**
 * Parse an XML Schema `decimal`/`double` ("52.51627", "-0.5", "1.2e-3"); NaN for anything else.
 * Stricter than `Number()` on purpose: that turns "" into 0 (a point on the equator), accepts
 * "0x10" and "Infinity", and we do not want to guess what "52,5" was meant to be.
 */
export function parseXmlNumber(value: string | undefined): number {
  if (value === undefined) return NaN;
  const s = value.trim();
  if (s.length === 0 || s.length > MAX_NUMBER_LENGTH || !DECIMAL.test(s)) return NaN;
  const v = Number(s);
  return Number.isFinite(v) ? v : NaN;
}

/** Collapse runs of whitespace (titles are sometimes wrapped over several lines) and trim. */
export function tidyText(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/**
 * Copy a string that will be kept after parsing. JavaScript engines implement `substring` as a
 * view onto the original string, so an activity name cut out of a 50 MB document would keep all
 * 50 MB in memory for as long as the name is alive. Splitting and re-joining forces a fresh, small
 * string. Only for short strings.
 */
export function detachString(s: string): string {
  return s.split('').join('');
}
