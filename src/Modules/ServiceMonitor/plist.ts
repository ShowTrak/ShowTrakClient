// The part of a property list the service monitor needs: an XML one as plain
// values. Read here rather than by plutil, because a Mac has some 900 of them
// and starting a program for each would take seconds.

export type PlistValue = string | number | boolean | PlistValue[] | { [Key: string]: PlistValue };

const TOKEN =
  /<(\/?)(dict|array|key|string|integer|real|date|data|true|false)\s*(\/?)>|([^<]+)|<!\[CDATA\[([\s\S]*?)\]\]>|<[^>]*>/g;

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function Decode(Text: string): string {
  return Text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(\w+));/gi, (All, Decimal, Hex, Named) => {
    if (Named) return ENTITIES[Named as string] ?? (All as string);
    const Code = Decimal ? Number(Decimal) : parseInt(Hex as string, 16);
    return Code <= 0x10ffff ? String.fromCodePoint(Code) : '';
  });
}

type Holder = { Dict: { [Key: string]: PlistValue }; Key: string | null } | { List: PlistValue[] };

/** The value an XML property list holds, or null when it is not one. */
export function ParsePlist(Text: string): PlistValue | null {
  if (!/<plist[\s>]/.test(Text)) return null;
  const Open: Holder[] = [];
  let Root: PlistValue | null = null;
  let Content = '';

  const Add = (Value: PlistValue): void => {
    const Into = Open[Open.length - 1];
    if (!Into) Root ??= Value;
    else if ('List' in Into) Into.List.push(Value);
    else if (Into.Key !== null) {
      Into.Dict[Into.Key] = Value;
      Into.Key = null;
    }
  };

  const Source = Text.replace(/<!--[\s\S]*?-->/g, '');
  for (const [, Closing, Tag, Empty, Plain, Literal] of Source.matchAll(TOKEN)) {
    if (Plain !== undefined || Literal !== undefined) {
      Content += Literal ?? Decode(Plain!);
      continue;
    }
    if (!Tag) continue;
    if (Tag === 'true' || Tag === 'false') {
      if (!Closing) Add(Tag === 'true');
    } else if (Tag === 'dict' || Tag === 'array') {
      if (!Closing) {
        const Value: PlistValue =
          Tag === 'dict' ? (Object.create(null) as { [Key: string]: PlistValue }) : [];
        Add(Value);
        if (!Empty) {
          Open.push(
            Tag === 'dict'
              ? { Dict: Value as { [Key: string]: PlistValue }, Key: null }
              : { List: Value as PlistValue[] }
          );
        }
      } else Open.pop();
    } else if (Closing || Empty) {
      const Into = Open[Open.length - 1];
      if (Tag === 'key') {
        if (Into && 'Dict' in Into) Into.Key = Content;
      } else Add(Tag === 'integer' || Tag === 'real' ? Number(Content) : Content);
    }
    Content = '';
  }
  return Root;
}
