import { describe, expect, it, vi } from 'vitest';
import { growth, proportional } from '../../__tests__/cost';
import type { XmlHandler } from '../xml';
import {
  decodeXmlEntities,
  detachString,
  parseXmlDateTime,
  parseXmlNumber,
  scanXml,
  tidyText,
  walkXml,
} from '../xml';

type Event =
  ['open', string, Record<string, string>, boolean] | ['close', string] | ['text', string];

/** Everything the scanner reports for `xml`, in order. */
function events(xml: string): Event[] {
  const out: Event[] = [];
  scanXml(xml, {
    open(name, attrs, selfClosing) {
      out.push(['open', name, { ...attrs }, selfClosing]);
    },
    close(name) {
      out.push(['close', name]);
    },
    text(text) {
      out.push(['text', text]);
    },
  });
  return out;
}

/** Only the element structure: what a parser that ignores text would see. */
function structure(xml: string): Event[] {
  return events(xml).filter((e) => e[0] !== 'text');
}

// The documents here run to megabytes: on a busy machine a test may take many times longer than
// usual. A hang still fails, only later.
vi.setConfig({ testTimeout: 120_000 });

describe('scanXml: elements and text', () => {
  it('reports start tags, text and end tags in document order', () => {
    expect(events('<a><b>hello</b><c>world</c></a>')).toEqual([
      ['open', 'a', {}, false],
      ['open', 'b', {}, false],
      ['text', 'hello'],
      ['close', 'b'],
      ['open', 'c', {}, false],
      ['text', 'world'],
      ['close', 'c'],
      ['close', 'a'],
    ]);
  });

  it('strips namespace prefixes from element names but keeps attribute names as written', () => {
    expect(
      events(
        '<gpxtpx:TrackPointExtension xmlns:gpxtpx="urn:x"><gpxtpx:hr>120</gpxtpx:hr>' +
          '<ns3:TPX xsi:type="t"/></gpxtpx:TrackPointExtension>',
      ),
    ).toEqual([
      ['open', 'TrackPointExtension', { 'xmlns:gpxtpx': 'urn:x' }, false],
      ['open', 'hr', {}, false],
      ['text', '120'],
      ['close', 'hr'],
      ['open', 'TPX', { 'xsi:type': 't' }, true],
      ['close', 'TrackPointExtension'],
    ]);
  });

  it('flags self-closing tags and emits no close event for them', () => {
    expect(events('<seg><pt lat="1" lon="2"/><pt lat="3" lon="4" /><empty/></seg>')).toEqual([
      ['open', 'seg', {}, false],
      ['open', 'pt', { lat: '1', lon: '2' }, true],
      ['open', 'pt', { lat: '3', lon: '4' }, true],
      ['open', 'empty', {}, true],
      ['close', 'seg'],
    ]);
  });

  it('does not report the whitespace between elements, but keeps whitespace inside text', () => {
    expect(events('<a>\n  <b> two  words </b>\r\n\t<c>\n</c>\n</a>\n')).toEqual([
      ['open', 'a', {}, false],
      ['open', 'b', {}, false],
      ['text', ' two  words '],
      ['close', 'b'],
      ['open', 'c', {}, false],
      ['close', 'c'],
      ['close', 'a'],
    ]);
  });

  it('tolerates whitespace inside end tags', () => {
    expect(events('<a><ns:b>x</ns:b  ></a\n>')).toEqual([
      ['open', 'a', {}, false],
      ['open', 'b', {}, false],
      ['text', 'x'],
      ['close', 'b'],
      ['close', 'a'],
    ]);
  });

  it('treats a "<" that cannot start a tag as text', () => {
    expect(events('<a>1 < 2 and 3 <4 <= 5</a>')).toEqual([
      ['open', 'a', {}, false],
      ['text', '1 < 2 and 3 <4 <= 5'],
      ['close', 'a'],
    ]);
  });

  it('accepts non-ASCII element names and text', () => {
    expect(events('<π:größe einheit="m">Zürich – 東京</π:größe>')).toEqual([
      ['open', 'größe', { einheit: 'm' }, false],
      ['text', 'Zürich – 東京'],
      ['close', 'größe'],
    ]);
  });
});

describe('scanXml: attributes', () => {
  it('reads double- and single-quoted values in any order', () => {
    expect(events(`<trkpt lon='-122.03' lat="37.33"></trkpt>`)[0]).toEqual([
      'open',
      'trkpt',
      { lon: '-122.03', lat: '37.33' },
      false,
    ]);
  });

  it('copes with newlines, tabs and spaces around names, "=" and values', () => {
    const xml = '<gpx\n   creator = "Garmin Connect"\r\n\tversion\n=\n"1.1"\n   xmlns="urn:gpx"\n>';
    expect(events(xml)).toEqual([
      ['open', 'gpx', { creator: 'Garmin Connect', version: '1.1', xmlns: 'urn:gpx' }, false],
    ]);
  });

  it('is not fooled by ">", "/>" and the other quote character inside a quoted value', () => {
    const xml = `<a expr="x > 1 && y />" note='say "hi" > bye'/><b/>`;
    expect(events(xml)).toEqual([
      ['open', 'a', { expr: 'x > 1 && y />', note: 'say "hi" > bye' }, true],
      ['open', 'b', {}, true],
    ]);
  });

  it('keeps line breaks that are inside a value', () => {
    expect(events('<a v="line1\nline2"/>')).toEqual([['open', 'a', { v: 'line1\nline2' }, true]]);
  });

  it('decodes entities in values', () => {
    expect(
      events('<a title="Tom &amp; Jerry &lt;3 &quot;x&quot; &#65;&#x42;" href="?a=1&b=2"/>'),
    ).toEqual([['open', 'a', { title: 'Tom & Jerry <3 "x" AB', href: '?a=1&b=2' }, true]]);
  });

  it('accepts unquoted and value-less attributes (not XML, but harmless)', () => {
    expect(events('<a b=c checked d=e/><f g=h>')).toEqual([
      ['open', 'a', { b: 'c', checked: '', d: 'e' }, true],
      ['open', 'f', { g: 'h' }, false],
    ]);
  });

  it('accepts an empty value and a tag with only whitespace after the name', () => {
    expect(events('<a b="" c=\'\' ></a ><d   />')).toEqual([
      ['open', 'a', { b: '', c: '' }, false],
      ['close', 'a'],
      ['open', 'd', {}, true],
    ]);
  });

  it('skips attribute parsing for elements the handler does not want', () => {
    const seen: [string, Record<string, string>, boolean][] = [];
    const asked: string[] = [];
    scanXml(
      `<HealthData locale="en_US"><Record type="HeartRate" device="&lt;x>, y" value='62'/>` +
        `<Workout workoutActivityType="HKWorkoutActivityTypeRunning" duration="31.5"><x/></Workout>` +
        `</HealthData>`,
      {
        wantsAttrs(name) {
          asked.push(name);
          return name === 'Workout';
        },
        open(name, attrs, selfClosing) {
          seen.push([name, { ...attrs }, selfClosing]);
        },
      },
    );
    expect(seen).toEqual([
      ['HealthData', {}, false],
      ['Record', {}, true],
      ['Workout', { workoutActivityType: 'HKWorkoutActivityTypeRunning', duration: '31.5' }, false],
      ['x', {}, true],
    ]);
    // Only asked for elements that have attributes at all.
    expect(asked).toEqual(['HealthData', 'Record', 'Workout']);
  });
});

describe('scanXml: entities, CDATA, comments, declarations', () => {
  it('decodes the predefined and numeric entities in text and leaves unknown ones alone', () => {
    expect(
      events('<n>Caf&#233; &amp; bar &lt;1&gt; &quot;q&quot; &apos;a&apos; &#x1F3C3;&#10;x</n>')[1],
    ).toEqual(['text', 'Café & bar <1> "q" \'a\' \u{1F3C3}\nx']);
    expect(events('<n>a&nbsp;b &unknown; R&D &; &#; &#xZZ; &#99999999; &amp</n>')[1]).toEqual([
      'text',
      'a&nbsp;b &unknown; R&D &; &#; &#xZZ; &#99999999; &amp',
    ]);
  });

  it('delivers CDATA verbatim as text', () => {
    expect(events('<name><![CDATA[Tom & Jerry <loop> ]] &amp; ]]></name>')).toEqual([
      ['open', 'name', {}, false],
      ['text', 'Tom & Jerry <loop> ]] &amp; '],
      ['close', 'name'],
    ]);
    expect(events('<name>Morning <![CDATA[Run]]> #2</name>')).toEqual([
      ['open', 'name', {}, false],
      ['text', 'Morning '],
      ['text', 'Run'],
      ['text', ' #2'],
      ['close', 'name'],
    ]);
  });

  it('skips comments, even ones containing markup', () => {
    expect(events('<a><!-- <b attr="1"> -- > </b> --><c/><!----></a><!-- tail -->')).toEqual([
      ['open', 'a', {}, false],
      ['open', 'c', {}, true],
      ['close', 'a'],
    ]);
  });

  it('skips the XML declaration and other processing instructions', () => {
    expect(
      events(
        '<?xml version="1.0" encoding="UTF-8"?>\n<?xml-stylesheet href="a>b.xsl"?><a><?pi x?></a>',
      ),
    ).toEqual([
      ['open', 'a', {}, false],
      ['close', 'a'],
    ]);
  });

  it('tolerates a byte-order mark and whitespace before the declaration', () => {
    const expected: Event[] = [
      ['open', 'gpx', { version: '1.1' }, false],
      ['close', 'gpx'],
    ];
    const doc = '<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1"></gpx>';
    expect(events('\uFEFF' + doc)).toEqual(expected);
    expect(events('          ' + doc)).toEqual(expected);
    expect(events('\uFEFF\r\n\t  ' + doc)).toEqual(expected);
  });

  it('skips a simple DOCTYPE', () => {
    expect(
      structure(
        '<!DOCTYPE gpx PUBLIC "-//TOPOGRAFIX//DTD GPX 1.0//EN" "http://example.invalid/a>b.dtd">\n<gpx/>',
      ),
    ).toEqual([['open', 'gpx', {}, true]]);
  });

  it('skips a DOCTYPE with an internal subset like the one in Apple Health export.xml', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE HealthData [
<!-- HealthKit Export Version: 13 -- don't trip over ' or " or > or ]> in here -->
<!ELEMENT HealthData (ExportDate,Me,(Record|Correlation|Workout|ActivitySummary)*)>
<!ATTLIST HealthData
  locale CDATA #REQUIRED
>
<!ELEMENT ExportDate EMPTY>
<!ATTLIST ExportDate
  value CDATA #REQUIRED
>
<!ENTITY note "a quoted ]> that is not the end">
<!ATTLIST Workout
  workoutActivityType   CDATA #REQUIRED
  duration              CDATA #IMPLIED
  durationUnit          CDATA "min"
  sourceName            CDATA #REQUIRED
>
<?keep going?>
]>
<HealthData locale="en_US">
 <ExportDate value="2023-05-02 09:00:00 +0200"/>
</HealthData>`;
    expect(events(xml)).toEqual([
      ['open', 'HealthData', { locale: 'en_US' }, false],
      ['open', 'ExportDate', { value: '2023-05-02 09:00:00 +0200' }, true],
      ['close', 'HealthData'],
    ]);
  });
});

describe('scanXml: stopping, damage and partial input', () => {
  const doc = '<a x="1"><b>one</b><c>two</c></a>';

  it('stops when a handler returns false and reports how far it got', () => {
    const seen: string[] = [];
    const afterOpenB = scanXml(doc, {
      open(name) {
        seen.push(name);
        return name === 'b' ? false : undefined;
      },
    });
    expect(seen).toEqual(['a', 'b']);
    expect(doc.slice(afterOpenB)).toBe('one</b><c>two</c></a>');

    const texts: string[] = [];
    const afterText = scanXml(doc, {
      text(t) {
        texts.push(t);
        return false;
      },
    });
    expect(texts).toEqual(['one']);
    expect(doc.slice(afterText)).toBe('</b><c>two</c></a>');

    const closed: string[] = [];
    const afterClose = scanXml(doc, {
      close(name) {
        closed.push(name);
        return false;
      },
    });
    expect(closed).toEqual(['b']);
    expect(doc.slice(afterClose)).toBe('<c>two</c></a>');
  });

  it('works with a handler that listens to nothing or only to some events', () => {
    expect(scanXml(doc, {})).toBe(doc.length);
    let opens = 0;
    expect(scanXml(doc, { open: () => void opens++ })).toBe(doc.length);
    expect(opens).toBe(3);
  });

  it('stops quietly at an unterminated construct and returns where it begins', () => {
    const cases: [string, string][] = [
      ['<a><b>x</b><c lat="1" lon=', '<c lat="1" lon='],
      ['<a><b>x</b><c lat="1', '<c lat="1'],
      ['<a><b>x</b><c lat', '<c lat'],
      ['<a><b>x</b><c', '<c'],
      ['<a><b>x</b><', '<'],
      ['<a><b>x</b></a', '</a'],
      ['<a><b>x</b><!-- never closed <d/>', '<!-- never closed <d/>'],
      ['<a><b>x</b><![CDATA[ never closed ]]', '<![CDATA[ never closed ]]'],
      ['<a><b>x</b><?pi never closed >', '<?pi never closed >'],
      ['<a><b>x</b><!DOCTYPE x [ <!ELEMENT y EMPTY> ', '<!DOCTYPE x [ <!ELEMENT y EMPTY> '],
      ['<a><b>x</b><!DOCTYPE x "unbalanced>', '<!DOCTYPE x "unbalanced>'],
    ];
    for (const [xml, rest] of cases) {
      const seen: Event[] = [];
      const consumed = scanXml(xml, {
        open: (name) => void seen.push(['open', name, {}, false]),
        close: (name) => void seen.push(['close', name]),
        text: (t) => void seen.push(['text', t]),
      });
      expect(seen, xml).toEqual([
        ['open', 'a', {}, false],
        ['open', 'b', {}, false],
        ['text', 'x'],
        ['close', 'b'],
      ]);
      expect(xml.slice(consumed), xml).toBe(rest);
    }
  });

  it('delivers trailing text and returns the full length for input that just ends', () => {
    const seen: string[] = [];
    const xml = '<a>tail without end tag';
    expect(scanXml(xml, { text: (t) => void seen.push(t) })).toBe(xml.length);
    expect(seen).toEqual(['tail without end tag']);
    expect(scanXml('', {})).toBe(0);
    expect(scanXml('   \n', {})).toBe(4);
  });

  it('never throws on junk', () => {
    const junk = [
      '<',
      '>',
      '<>',
      '</>',
      '<<<<>>>>',
      '<a b=>',
      '<a =b>',
      '<a "b">',
      '<a b="c"d="e">',
      '<a/ b>',
      '<:>',
      '<a:>',
      '&&&&;;;;',
      '<!',
      '<!>',
      '<!->',
      '<?',
      '<?>',
      '<![CDATA[',
      '<!DOCTYPE',
      ']]>',
      '\uFEFF',
      '\u0000\u0001<\u0000a\u0000>',
      '{"type":"FeatureCollection"}',
      'PK\u0003\u0004\u0014\u0000',
    ];
    for (const s of junk) {
      expect(() => events(s), JSON.stringify(s)).not.toThrow();
    }
  });

  it('gives the same elements when a document is fed in two pieces at any split point', () => {
    const xml = `\uFEFF  <?xml version="1.0"?>
<!DOCTYPE d [ <!-- it's a "comment" > --> <!ELEMENT d (e)*> <!ENTITY q "]>"> ]>
<d xmlns:p='urn:p'><!-- c > --><p:e a="1 > 0" b='x"y'>t &amp; u < v</p:e ><e/><![CDATA[ <raw> ]]>
<e c = "d"
   f="g"/><?pi ?></d>`;
    const whole = structure(xml);
    expect(whole.length).toBe(6);

    for (let split = 0; split <= xml.length; split++) {
      const seen: Event[] = [];
      const handler: XmlHandler = {
        open: (name, attrs, selfClosing) =>
          void seen.push(['open', name, { ...attrs }, selfClosing]),
        close: (name) => void seen.push(['close', name]),
      };
      const first = xml.slice(0, split);
      const consumed = scanXml(first, handler);
      // What a streaming caller does: carry the unread tail over to the next piece.
      const second = first.slice(consumed) + xml.slice(split);
      expect(scanXml(second, handler), `split at ${split}`).toBe(second.length);
      expect(seen, `split at ${split}`).toEqual(whole);
    }
  });
});

describe('scanXml: speed', () => {
  /** A Strava-style track point is about 270 bytes; real files are 50-300 bytes per point. */
  function syntheticGpx(targetBytes: number): { xml: string; points: number } {
    const parts: string[] = [
      '<?xml version="1.0" encoding="UTF-8"?>\n<gpx creator="StravaGPX" version="1.1" ' +
        'xmlns="http://www.topografix.com/GPX/1/1" ' +
        'xmlns:gpxtpx="http://www.garmin.com/xmlschemas/TrackPointExtension/v1">\n' +
        ' <metadata>\n  <time>2023-05-01T14:01:02Z</time>\n </metadata>\n' +
        ' <trk>\n  <name>Synthetic &amp; long</name>\n  <type>running</type>\n  <trkseg>\n',
    ];
    let bytes = parts[0]!.length;
    let points = 0;
    const t0 = Date.UTC(2023, 4, 1, 14, 1, 2);
    while (bytes < targetBytes) {
      const lat = (38.652 + points * 1e-5).toFixed(7);
      const lon = (-121.2167 + Math.sin(points / 500) * 0.01).toFixed(7);
      const time = new Date(t0 + points * 1000).toISOString().replace('.000', '');
      const point =
        `   <trkpt lat="${lat}" lon="${lon}">\n    <ele>${(62 + (points % 50) / 10).toFixed(1)}</ele>\n` +
        `    <time>${time}</time>\n    <extensions>\n     <gpxtpx:TrackPointExtension>\n` +
        `      <gpxtpx:hr>${120 + (points % 40)}</gpxtpx:hr>\n      <gpxtpx:cad>${80 + (points % 9)}</gpxtpx:cad>\n` +
        `     </gpxtpx:TrackPointExtension>\n    </extensions>\n   </trkpt>\n`;
      parts.push(point);
      bytes += point.length;
      points++;
    }
    parts.push('  </trkseg>\n </trk>\n</gpx>\n');
    return { xml: parts.join(''), points };
  }

  it('tokenizes a 20 MB GPX completely, at a cost in proportion to its length', async () => {
    const { xml, points } = syntheticGpx(20 * 1024 * 1024);
    expect(xml.length).toBeGreaterThan(20 * 1024 * 1024);

    let opens = 0;
    let closes = 0;
    let trkpts = 0;
    let textChars = 0;
    let latSum = 0;
    const consumed = scanXml(xml, {
      open(name, attrs) {
        opens++;
        if (name === 'trkpt') {
          trkpts++;
          latSum += Number(attrs.lat);
        }
      },
      close() {
        closes++;
      },
      text(t) {
        textChars += t.length;
      },
    });

    expect(consumed).toBe(xml.length);
    expect(trkpts).toBe(points);
    // gpx, metadata, time, trk, name, type, trkseg + 7 elements per point; none self-closing.
    expect(opens).toBe(7 + points * 7);
    expect(closes).toBe(opens);
    expect(textChars).toBeGreaterThan(points * 20);
    expect(latSum).toBeGreaterThan(points * 38);

    // The work grows as the document does: 64 times the length must not cost 64 x 64 times more.
    let seen = 0;
    const count = { open: () => void seen++, close: () => void seen++, text: () => void seen++ };
    const cost = await growth(
      [xml.length / 64, xml.length],
      (length) => (length === xml.length ? xml : syntheticGpx(length).xml),
      (document) => scanXml(document, count),
      2,
    );
    expect(seen).toBeGreaterThan(opens);
    expect(cost.ratio).toBeLessThan(proportional(64));
  });

  it('stays linear on inputs built to provoke repeated long searches', async () => {
    const size = 2_000_000;
    const hostile: [label: string, build: (size: number) => string][] = [
      ['bare ampersands, no ";" anywhere', (n) => '<a>' + '&'.repeat(n)],
      ['bare ampersands, one ";" at the end', (n) => '<a>' + '&'.repeat(n) + ';'],
      ['"<" that never starts a tag', (n) => '<a>' + '< '.repeat(n / 2)],
      ['a tag that never ends', (n) => '<a ' + 'b '.repeat(n / 2)],
      ['quotes that pair up badly', (n) => '<a ' + "b=' ".repeat(n / 4)],
      ['each tag swallows the next one', (n) => '<a>' + '<b c="'.repeat(n / 6)],
      ['a long DOCTYPE', (n) => '<!DOCTYPE x [' + '<!ELEMENT y EMPTY>'.repeat(n / 18)],
      ['comments that never end', (n) => '<a>' + '<!-- x '.repeat(n / 7)],
      ['end tags without a name', (n) => '<a>' + '</'.repeat(n / 2)],
      ['a megabyte of spaces first', (n) => ' '.repeat(n) + '<a/>'],
    ];
    // What "linear" means: 64 times the input costs about 64 times as much. A search that starts
    // over at every character costs 64 x 64 times as much.
    for (const [label, build] of hostile) {
      expect(() => events(build(size / 64))).not.toThrow();
      const cost = await growth([size / 64, size], build, (xml) => events(xml), 2);
      expect(cost.ratio, label).toBeLessThan(proportional(64));
    }

    // walkXml: unclosed elements piling up, then end tags that match none of them.
    let entered = 0;
    let left = 0;
    const count = { enter: () => void entered++, leave: () => void left++ };
    const piledUp = (n: number): string =>
      '<a>'.repeat(n / 8) + '</b>'.repeat(n / 8) + '</a>'.repeat(n / 8);
    walkXml(piledUp(size), count);
    expect(entered).toBe(size / 8);
    // The stray tags may cost the later, matching end tags their effect, but never time.
    expect(left).toBeLessThanOrEqual(entered);
    // The other way round (deep nesting closed by one outer end tag) is exact.
    const nested = (n: number): string => '<r>' + '<pt>'.repeat(n / 8) + '</r>';
    entered = 0;
    left = 0;
    walkXml(nested(size), count);
    expect([entered, left]).toEqual([size / 8 + 1, size / 8 + 1]);
    for (const build of [piledUp, nested]) {
      const cost = await growth([size / 64, size], build, (xml) => walkXml(xml, count), 2);
      expect(cost.ratio).toBeLessThan(proportional(64));
    }
  });
});

describe('walkXml', () => {
  it('stops keeping track of elements nested a million deep, and still ends cleanly', () => {
    const depth = 1_000_000;
    let entered = 0;
    let left = 0;
    let deepest = 0;
    let open = 0;
    const count = {
      enter: () => {
        entered++;
        deepest = Math.max(deepest, ++open);
      },
      leave: () => {
        left++;
        open--;
      },
    };
    // Three million unclosed elements, then a sibling of the root's first child, then the end.
    walkXml('<r>' + '<x>'.repeat(3 * depth) + '</x>'.repeat(3 * depth) + '<y/></r>', count);
    expect(deepest).toBe(depth);
    // Everything that was reported as entered is also left, and the element after the pile is
    // seen at the depth it really has.
    expect(entered).toBe(depth + 1);
    expect(left).toBe(entered);
    expect(open).toBe(0);
  });

  /** "+name(parent)" for enter, "-name" for leave, quoted text. */
  function walk(xml: string): string[] {
    const out: string[] = [];
    walkXml(xml, {
      enter(name, attrs, parent) {
        const a = Object.entries(attrs)
          .map(([k, v]) => ` ${k}=${v}`)
          .join('');
        out.push(`+${name}(${parent ?? ''})${a}`);
      },
      leave(name) {
        out.push(`-${name}`);
      },
      text(text) {
        out.push(JSON.stringify(text));
      },
    });
    return out;
  }

  it('reports every element with its parent, and self-closing elements as enter + leave', () => {
    expect(
      walk('<gpx><trk><name>Run</name><trkseg><trkpt lat="1" lon="2"/></trkseg></trk></gpx>'),
    ).toEqual([
      '+gpx()',
      '+trk(gpx)',
      '+name(trk)',
      '"Run"',
      '-name',
      '+trkseg(trk)',
      '+trkpt(trkseg) lat=1 lon=2',
      '-trkpt',
      '-trkseg',
      '-trk',
      '-gpx',
    ]);
  });

  it('uses local names for the parent as well', () => {
    expect(walk('<x:a><y:b><z:c/></y:b></x:a>')).toEqual([
      '+a()',
      '+b(a)',
      '+c(b)',
      '-c',
      '-b',
      '-a',
    ]);
  });

  it('leaves unclosed elements, innermost first, when an enclosing element ends', () => {
    expect(walk('<a><b><c>text<d></b><e/></a>')).toEqual([
      '+a()',
      '+b(a)',
      '+c(b)',
      '"text"',
      '+d(c)',
      '-d',
      '-c',
      '-b',
      '+e(a)',
      '-e',
      '-a',
    ]);
  });

  it('closes the nearest open element of that name', () => {
    expect(walk('<p><p><p>x</p></p></p>')).toEqual([
      '+p()',
      '+p(p)',
      '+p(p)',
      '"x"',
      '-p',
      '-p',
      '-p',
    ]);
  });

  it('ignores end tags that match nothing open', () => {
    expect(walk('</zzz><a></b><c></c></a></a></c>')).toEqual(['+a()', '+c(a)', '-c', '-a']);
  });

  it('does not leave elements that are still open when the input ends', () => {
    expect(walk('<a><b><c>half a val')).toEqual(['+a()', '+b(a)', '+c(b)', '"half a val"']);
    expect(walk('<a><b><c lat="1" lon=')).toEqual(['+a()', '+b(a)']);
  });

  it('works without a text callback and on empty input', () => {
    const names: string[] = [];
    walkXml('<a>x<b/>y</a>', { enter: (name) => void names.push(name), leave: () => undefined });
    expect(names).toEqual(['a', 'b']);
    expect(walk('')).toEqual([]);
  });
});

describe('decodeXmlEntities', () => {
  it('returns the very same string when there is nothing to decode', () => {
    const s = 'plain text';
    expect(decodeXmlEntities(s)).toBe(s);
    expect(decodeXmlEntities('')).toBe('');
  });

  it('decodes named, decimal and hexadecimal references', () => {
    expect(decodeXmlEntities('&lt;a href=&quot;x&quot;&gt; &amp;&amp; &apos;')).toBe(
      `<a href="x"> && '`,
    );
    expect(decodeXmlEntities('&#10;&#x1F;&#X41;&#x1f600;&#128512;')).toBe(
      '\n\u001fA\u{1F600}\u{1F600}',
    );
  });

  it('decodes each entity once (no double decoding)', () => {
    expect(decodeXmlEntities('&amp;lt; &amp;amp; &amp;#65;')).toBe('&lt; &amp; &#65;');
  });

  it('leaves malformed and unknown references as written', () => {
    for (const s of [
      '&',
      '&&',
      'a & b',
      '&;',
      '&#;',
      '&#x;',
      '&#12a;',
      '&#x110000;',
      '&#0;',
      '&AMP;',
    ]) {
      expect(decodeXmlEntities(s)).toBe(s);
    }
    expect(decodeXmlEntities('&bogus;&amp;&nbsp;&lt;')).toBe('&bogus;&&nbsp;<');
  });
});

describe('parseXmlDateTime', () => {
  const utc = (...args: Parameters<typeof Date.UTC>) => Date.UTC(...args) / 1000;

  it('reads UTC times with "Z"', () => {
    expect(parseXmlDateTime('2023-05-01T14:01:02Z')).toBe(utc(2023, 4, 1, 14, 1, 2));
    expect(parseXmlDateTime('1970-01-01T00:00:00Z')).toBe(0);
    expect(parseXmlDateTime('2023-05-01t14:01:02z')).toBe(utc(2023, 4, 1, 14, 1, 2));
  });

  it('keeps fractional seconds', () => {
    expect(parseXmlDateTime('2023-05-01T14:01:02.000Z')).toBe(utc(2023, 4, 1, 14, 1, 2));
    expect(parseXmlDateTime('2023-05-01T14:01:02.5Z')).toBe(utc(2023, 4, 1, 14, 1, 2) + 0.5);
    expect(parseXmlDateTime('2023-05-01T14:01:02.123Z')).toBeCloseTo(
      utc(2023, 4, 1, 14, 1, 2) + 0.123,
      6,
    );
    expect(parseXmlDateTime('2023-05-01T14:01:02,25Z')).toBe(utc(2023, 4, 1, 14, 1, 2) + 0.25);
    expect(parseXmlDateTime('2023-05-01T14:01:02.123456789Z')).toBeCloseTo(
      utc(2023, 4, 1, 14, 1, 2) + 0.123456789,
      6,
    );
  });

  it('applies numeric offsets in every common spelling', () => {
    const noonUtc = utc(2023, 4, 1, 12, 0, 0);
    expect(parseXmlDateTime('2023-05-01T14:00:00+02:00')).toBe(noonUtc);
    expect(parseXmlDateTime('2023-05-01T14:00:00+0200')).toBe(noonUtc);
    expect(parseXmlDateTime('2023-05-01T14:00:00+02')).toBe(noonUtc);
    expect(parseXmlDateTime('2023-05-01T05:00:00-07:00')).toBe(noonUtc);
    expect(parseXmlDateTime('2023-05-01T17:30:00.000+05:30')).toBe(noonUtc);
    expect(parseXmlDateTime('2023-05-01T12:00:00+00:00')).toBe(noonUtc);
    expect(parseXmlDateTime('2023-05-01T12:00:00-00:00')).toBe(noonUtc);
    // The offset can move the instant to another day.
    expect(parseXmlDateTime('2023-05-02T01:00:00+13:00')).toBe(noonUtc);
  });

  it('reads a time without zone designator as UTC, not as local time', () => {
    expect(parseXmlDateTime('2023-05-01T14:01:02')).toBe(utc(2023, 4, 1, 14, 1, 2));
    expect(parseXmlDateTime('2023-05-01T14:01:02.250')).toBe(utc(2023, 4, 1, 14, 1, 2) + 0.25);
    // Daylight-saving transitions do not exist in UTC: 02:30 on a European switch-over day.
    expect(parseXmlDateTime('2023-03-26T02:30:00')).toBe(utc(2023, 2, 26, 2, 30, 0));
  });

  it('accepts a space separator, Apple-style zones, missing seconds, bare dates and padding', () => {
    expect(parseXmlDateTime('2023-05-01 14:01:02')).toBe(utc(2023, 4, 1, 14, 1, 2));
    expect(parseXmlDateTime('2023-05-01 07:02:11 +0200')).toBe(utc(2023, 4, 1, 5, 2, 11));
    expect(parseXmlDateTime('2023-05-01T14:01Z')).toBe(utc(2023, 4, 1, 14, 1, 0));
    expect(parseXmlDateTime('2023-05-01')).toBe(utc(2023, 4, 1));
    expect(parseXmlDateTime('\n   2023-05-01T14:01:02Z\n  ')).toBe(utc(2023, 4, 1, 14, 1, 2));
  });

  it('handles leap years, century rules, year ends and dates before 1970', () => {
    expect(parseXmlDateTime('2024-02-29T12:00:00Z')).toBe(utc(2024, 1, 29, 12));
    expect(parseXmlDateTime('2000-02-29T00:00:00Z')).toBe(utc(2000, 1, 29));
    expect(parseXmlDateTime('2100-03-01T00:00:00Z')).toBe(utc(2100, 2, 1));
    expect(parseXmlDateTime('1900-03-01T00:00:00Z')).toBe(utc(1900, 2, 1));
    expect(parseXmlDateTime('2023-12-31T23:59:59Z') + 1).toBe(
      parseXmlDateTime('2024-01-01T00:00:00Z'),
    );
    expect(parseXmlDateTime('1969-12-31T23:59:59Z')).toBe(-1);
    // GPS week-number rollover makes old watches report dates 19.6 years in the past.
    expect(parseXmlDateTime('1999-08-22T00:00:00Z')).toBe(utc(1999, 7, 22));
    // 24:00 and a leap second roll over instead of failing.
    expect(parseXmlDateTime('2016-12-31T23:59:60Z')).toBe(utc(2017, 0, 1));
    expect(parseXmlDateTime('2023-05-01T24:00:00Z')).toBe(utc(2023, 4, 2));
  });

  it('agrees with Date for every day of a 400-year cycle and for random instants', () => {
    const iso = (ms: number) => new Date(ms).toISOString();
    for (let day = 0, ms = Date.UTC(1890, 0, 1); day < 146097; day += 13, ms += 13 * 86_400_000) {
      expect(parseXmlDateTime(iso(ms)), iso(ms)).toBe(ms / 1000);
    }
    let seed = 12345;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    for (let i = 0; i < 500; i++) {
      const ms = Math.floor(random() * 4e12) - 1e12; // 1938 .. 2065
      expect(parseXmlDateTime(iso(ms)), iso(ms)).toBeCloseTo(ms / 1000, 5);
    }
  });

  it('returns NaN for anything that is not a date-time', () => {
    const bad = [
      '',
      '   ',
      'yesterday',
      '1682949662',
      '2023-5-1T1:2:3Z',
      '2023-13-01T00:00:00Z',
      '2023-00-10T00:00:00Z',
      '2023-01-32T00:00:00Z',
      '2023-01-00T00:00:00Z',
      '2023-05-01T25:00:00Z',
      '2023-05-01T14:60:00Z',
      '2023-05-01T14:01:61Z',
      '2023-05-01T14:01:02Zjunk',
      '2023-05-01T14:01:02+2',
      '2023/05/01 14:01:02',
      '01.05.2023 14:01:02',
      '2023-05-01T14:01:02Z 2023-05-01T14:01:03Z',
    ];
    for (const s of bad) expect(parseXmlDateTime(s), JSON.stringify(s)).toBeNaN();
    expect(parseXmlDateTime(undefined)).toBeNaN();
  });

  it('rejects oversized input without reading through it again and again', async () => {
    const oversized: ((length: number) => string)[] = [
      (length) => '2023-05-01T14:01:02' + ' '.repeat(length) + 'x',
      (length) => '2023-05-01T14:01:02.' + '9'.repeat(length),
    ];
    for (const build of oversized) {
      expect(parseXmlDateTime(build(1_000_000))).toBeNaN();
      // A pattern that backs up over the long run at every position would take 64 x 64 times
      // longer for 64 times the length.
      const cost = await growth([15_625, 1_000_000], build, (text) => parseXmlDateTime(text));
      expect(cost.ratio).toBeLessThan(proportional(64));
    }
  });
});

describe('parseXmlNumber', () => {
  it('parses plain decimals, signs, exponents and surrounding whitespace', () => {
    expect(parseXmlNumber('52.51627')).toBe(52.51627);
    expect(parseXmlNumber('-121.2166990')).toBe(-121.216699);
    expect(parseXmlNumber('+7')).toBe(7);
    expect(parseXmlNumber('0')).toBe(0);
    expect(parseXmlNumber('-0.0')).toBe(-0);
    expect(parseXmlNumber('.5')).toBe(0.5);
    expect(parseXmlNumber('5.')).toBe(5);
    expect(parseXmlNumber('1.5e2')).toBe(150);
    expect(parseXmlNumber('8.93E-5')).toBeCloseTo(0.0000893, 12);
    expect(parseXmlNumber('  \n 13.3777 \t')).toBe(13.3777);
  });

  it('returns NaN for everything Number() would guess at', () => {
    const bad = [
      '',
      ' ',
      '.',
      '-',
      'abc',
      '52,5',
      '52.5.1',
      '0x10',
      'Infinity',
      '-Infinity',
      'NaN',
      '1e',
      '1e999',
      '12 34',
      '52.5N',
      '52°30′',
    ];
    for (const s of bad) expect(parseXmlNumber(s), JSON.stringify(s)).toBeNaN();
    expect(parseXmlNumber(undefined)).toBeNaN();
    // Oversized input is rejected unread. The limit used to be 40 characters, which also threw
    // away honest coordinates (see "accepts the long decimals Java tools write" in
    // xml.hostile.test.ts); it is 256 now.
    expect(parseXmlNumber('1'.repeat(257))).toBeNaN();
  });
});

describe('tidyText and detachString', () => {
  it('collapses whitespace runs and trims', () => {
    expect(tidyText('  Lunch\n   Run\t ')).toBe('Lunch Run');
    expect(tidyText('\n\t ')).toBe('');
    expect(tidyText('plain')).toBe('plain');
  });

  it('copies a string without changing it', () => {
    for (const s of ['', 'a', 'Morning Run', 'Zürich – 東京 \u{1F3C3}', 'x'.repeat(500)]) {
      expect(detachString(s)).toBe(s);
    }
  });
});
