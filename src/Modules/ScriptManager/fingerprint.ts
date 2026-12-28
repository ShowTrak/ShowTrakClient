// What a script catalog is known by: one hash over everything in it that a
// deployment brings. Kept here with the last one applied, and sent to the server.
import crypto from 'crypto';

import type { ScriptCatalogWireEntry, ScriptFileEntry } from '@showtrak/protocol';

interface NormalizedFileEntry {
  Path: string;
  Type: string;
  Checksum: string | null;
}

function NormalizeFileEntryForFingerprint(
  File: ScriptFileEntry | null | undefined
): NormalizedFileEntry | null {
  if (!File || typeof File !== 'object') return null;
  return {
    Path: String(File.Path || ''),
    Type: String(File.Type || ''),
    Checksum: File.Checksum ? String(File.Checksum) : null,
  };
}

// The fingerprint goes to the server in every heartbeat (ScriptsFingerprint)
// and is compared with the server's own, so what is hashed here only changes
// deliberately: test/script-catalog-generations.test.js pins it. (Servers from
// 3.9.0 also hash each script's Icon, which this does not, so for a non-empty
// catalog the two have not matched since.)
export function BuildDeploymentFingerprint(
  Scripts: ScriptCatalogWireEntry[] | null | undefined
): string {
  const Normalized = (Array.isArray(Scripts) ? Scripts : [])
    .map((Script) => {
      if (!Script || typeof Script !== 'object') return null;
      const Files = (Array.isArray(Script.Files) ? Script.Files : [])
        .map((File) => NormalizeFileEntryForFingerprint(File))
        .filter((File): File is NormalizedFileEntry => File !== null)
        .sort((A, B) => {
          if (A.Path === B.Path) return A.Type.localeCompare(B.Type);
          return A.Path.localeCompare(B.Path);
        });

      return {
        ID: String(Script.ID || ''),
        Name: String(Script.Name || ''),
        Description: String(Script.Description || ''),
        Colour: typeof Script.Colour === 'number' ? Script.Colour : 6,
        Weight: typeof Script.Weight === 'number' ? Script.Weight : 0,
        Confirmation: !!Script.Confirmation,
        Timeout: typeof Script.Timeout === 'number' ? Script.Timeout : 15000,
        Enabled: !!Script.isEnabled,
        Platforms: Script.Platforms || {},
        Arguments: Script.Arguments || {},
        ConsoleFilter:
          Script.ConsoleFilter && typeof Script.ConsoleFilter === 'object'
            ? {
                Mode: String(Script.ConsoleFilter.Mode || 'none'),
                Pattern: String(Script.ConsoleFilter.Pattern || ''),
                Strip: Script.ConsoleFilter.Strip === true,
              }
            : { Mode: 'none', Pattern: '', Strip: false },
        isValid: Script.isValid !== false,
        ParseError: Script.ParseError ? String(Script.ParseError) : '',
        Files,
      };
    })
    .filter((Script): Script is NonNullable<typeof Script> => Script !== null)
    .sort((A, B) => A.ID.localeCompare(B.ID));

  return crypto.createHash('sha256').update(JSON.stringify(Normalized)).digest('hex');
}
