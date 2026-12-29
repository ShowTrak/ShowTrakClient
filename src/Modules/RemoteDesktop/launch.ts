// How the copy of this app that captures the screen for a Remote Desktop session
// is told apart from the client (see src/entry.ts and ./host). Its own file, with
// nothing in it, because src/entry.ts reads it before anything else is loaded.

/** On the command line of the copy of this app that is the capture host. */
export const HOST_FLAG = '--remote-desktop-host';

export function IsHostLaunch(Argv: readonly string[]): boolean {
  return Argv.includes(HOST_FLAG);
}
