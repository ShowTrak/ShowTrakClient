// The Windows desktop service, as far as it can be known without starting
// anything: its folder in Program Files says which version was installed and for
// which server. Everybody can read that, and only an administrator can write it
// (native/remote-desktop/src/win/service). This only decides what is said about the
// service and whether to ask for it; the service checks for itself.
//
// The service is what reaches UAC prompts and the lock screen. It connects only
// to the server whose certificate was recorded when it was installed.
import fs from 'fs';
import path from 'path';

import type { RemoteDesktopSecureDesktop } from '@showtrak/protocol';
import { CertificateBytes } from '../ServerTrust/pinned-tls';
import { BundledVersion } from './program';

export interface ServiceRecord {
  version: string;
  /** The certificate of the one server it connects to, PEM. */
  certificate: string;
}

export function RecordFolder(Env: NodeJS.ProcessEnv = process.env): string {
  return path.join(
    Env.ProgramW6432 || Env.ProgramFiles || 'C:\\Program Files',
    'ShowTrak Remote Desktop'
  );
}

/** Whether an account, as `DOMAIN\\name`, is somebody else's than the one this runs as. */
function IsAnother(Account: unknown, Env: NodeJS.ProcessEnv): boolean {
  if (typeof Account !== 'string' || !Account || !Env.USERDOMAIN || !Env.USERNAME) return false;
  return Account.toLowerCase() !== `${Env.USERDOMAIN}\\${Env.USERNAME}`.toLowerCase();
}

/**
 * What is installed, or null when nothing is. One that was installed for another
 * account of this machine is nothing too: it does not listen to anybody else.
 */
export function ReadRecord(Folder = RecordFolder(), Env = process.env): ServiceRecord | null {
  try {
    const { version, account } = JSON.parse(
      fs.readFileSync(path.join(Folder, 'install.json'), 'utf8')
    ) as { version?: unknown; account?: unknown };
    if (typeof version !== 'string' || IsAnother(account, Env)) return null;
    const certificate = fs.readFileSync(path.join(Folder, 'certificate.pem'), 'utf8');
    return { version, certificate };
  } catch {
    return null;
  }
}

function SameCertificate(A: string, B: string | null): boolean {
  const [Left, Right] = [CertificateBytes(A), CertificateBytes(B)];
  return !!Left && !!Right && Left.equals(Right);
}

/** What has to stay the same for an older service to go on working: the first number. */
const Major = (Version: string): string => Version.split('.')[0]!;

/**
 * Whether a session can go through the service now: it talks to the server this
 * client is connected to, in the words this client uses. One from an earlier
 * version still can, as long as those have not changed.
 */
export function IsUsable(
  Record: ServiceRecord | null,
  Bundled: string | null,
  Certificate: string | null
): boolean {
  return (
    !!Record &&
    !!Bundled &&
    Major(Record.version) === Major(Bundled) &&
    SameCertificate(Record.certificate, Certificate)
  );
}

export function DecideState(
  Record: ServiceRecord | null,
  Bundled: string | null,
  Certificate: string | null
): RemoteDesktopSecureDesktop {
  if (!Record) return 'not-installed';
  return IsUsable(Record, Bundled, Certificate) && Record.version === Bundled
    ? 'available'
    : 'update-needed';
}

/** How the service on this machine stands towards the server pinned now. */
export function ServiceState(Certificate: string | null): RemoteDesktopSecureDesktop {
  const Record = ReadRecord();
  return Record ? DecideState(Record, BundledVersion(), Certificate) : 'not-installed';
}

/** Whether to run the next session through it. */
export function ServiceIsUsable(Certificate: string | null): boolean {
  const Record = ReadRecord();
  return !!Record && IsUsable(Record, BundledVersion(), Certificate);
}
