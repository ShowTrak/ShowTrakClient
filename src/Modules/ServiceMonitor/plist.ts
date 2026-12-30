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

/**
 * The value a binary property list ("bplist00") holds, or null when it is not a
 * whole one. Its data and dates are left out: no job is described by them.
 */
export function ParseBinaryPlist(Data: Buffer): PlistValue | null {
  if (Data.length < 40 || Data.toString('latin1', 0, 8) !== 'bplist00') return null;
  const Trailer = Data.length - 32;
  const OffsetSize = Data[Trailer + 6]!;
  const RefSize = Data[Trailer + 7]!;
  const Table = Number(Data.readBigUInt64BE(Trailer + 24));
  const Uint = (At: number, Size: number): number =>
    Size === 8 ? Number(Data.readBigInt64BE(At)) : Data.readUIntBE(At, Size);

  const Read = (Index: number, Depth: number): PlistValue | null => {
    if (Depth > 32) throw new Error('nested too deeply');
    let At = Uint(Table + Index * OffsetSize, OffsetSize);
    const Marker = Data[At++]!;
    const Kind = Marker >> 4;
    let Count = Marker & 0xf;
    if (Kind === 0x0) return Count === 0x8 ? false : Count === 0x9 ? true : null;
    if (Kind === 0x1) return Count > 3 ? null : Uint(At, 1 << Count);
    if (Kind === 0x2) return Count === 2 ? Data.readFloatBE(At) : Data.readDoubleBE(At);
    if (Count === 0xf) {
      const Size = 1 << (Data[At]! & 0xf);
      Count = Uint(At + 1, Size);
      At += 1 + Size;
    }
    // Damaged: more than the file could hold.
    if (Count > Data.length) throw new Error('not a whole property list');
    const Ref = (Position: number) => Read(Uint(At + Position * RefSize, RefSize), Depth + 1);
    if (Kind === 0x5) return Data.toString('latin1', At, At + Count);
    if (Kind === 0x6)
      return Buffer.from(Data.subarray(At, At + Count * 2))
        .swap16()
        .toString('utf16le');
    if (Kind === 0xa) {
      return Array.from({ length: Count }, (_, I) => Ref(I)).filter((Value) => Value !== null);
    }
    if (Kind !== 0xd) return null;
    const Dict = Object.create(null) as { [Key: string]: PlistValue };
    for (let I = 0; I < Count; I++) {
      const Value = Ref(Count + I);
      if (Value !== null) Dict[String(Ref(I))] = Value;
    }
    return Dict;
  };
  try {
    return Read(Number(Data.readBigUInt64BE(Trailer + 16)), 0);
  } catch {
    return null;
  }
}
