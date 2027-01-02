# Developing ShowTrak Client

The technical reference for building and working on ShowTrak Client. For what it does and how to get it, see the [README](README.md) or [showtrak.co.uk](https://showtrak.co.uk).

## Requirements

- Node.js 24+ (CI uses Node 24)
- npm
- macOS, Windows, or Linux
- Rust, only to package the app (see [Remote Desktop](#remote-desktop))

## Local Development

```bash
git clone --recurse-submodules https://github.com/ShowTrak/ShowTrakClient.git
npm ci
npm run start
```

`shared/` is a git submodule ([ShowTrak-Protocol](https://github.com/ShowTrak/ShowTrak-Protocol)).
In an existing checkout, `git submodule update --init --recursive` fetches it.

### Useful Scripts

```bash
# Build, then run the app
npm run start

# Build distributables for the current platform
npm run make

# Build the native programs for this machine (needs Rust)
npm run build:native

# Run the test suite (builds first). On macOS and Linux, a throwaway HOME keeps
# anything a test writes out of your real profile. A test that never finishes
# fails after 60 seconds, and a run that has not ended after ten minutes is
# stopped with the names of the test files still running (scripts/run-tests.js).
HOME=$(mktemp -d) npm test

# Run one test file
npm test -- test/script-catalog-generations.test.js

# Run tests with coverage report
npm run test:coverage

# Lint, format, typecheck
npm run lint
npm run format
npm run format:check
npm run typecheck

# Cut a release (dispatches the Build workflow; see scripts/publish-release.js)
npm run publish
```

## TypeScript

Everything under `src/` is TypeScript; the tests and build scripts are JavaScript.
`npm run typecheck` checks each surface against its own environment:

- `tsconfig.json` - the main process and the preloads (compiled to `dist/` by `tsc`)
- `tsconfig.renderer.json` - the config window, the two overlay pages and the capture page, with the DOM
  (bundled by esbuild, `scripts/build-renderer.js`)
- `tsconfig.tooling.json` - `forge.config.ts` and `eslint.config.ts`, which Forge and
  ESLint load through jiti

`tsconfig.renderer.test.json` compiles the renderer a second time, as CommonJS in
`dist-test/`, so the tests can load it. It runs before the tests, not in `typecheck`.

`eslint.config.ts` lints the TypeScript with type information, and allows no `any`:
neither written (`no-explicit-any`) nor arriving untyped from `JSON.parse`, an IPC
payload or a library (the `no-unsafe-*` rules). Narrow such a value from `unknown`;
`IsRecord` and `IsArray` (`@showtrak/protocol/common`) and `Unverified<T>` (in
`src/Modules/Utils`) help.

### Where the Types Live

Every type that crosses a process or network boundary comes from the shared protocol
in `shared/`. Its two type entry points are imported with `import type`:

- `@showtrak/protocol` - the Socket.IO wire to ShowTrak Server, shared with it,
  including the script catalog as every supported Server sends it
  (`ScriptCatalogWireEntry`).
- `@showtrak/protocol/client` - this app's own boundaries: the preload bridges and IPC
  channels (`ClientPreloadAPI`, `InvokeMap`, `PushMap`), the overlay windows' query
  strings, and the files it keeps in its profile directory (`ClientProfile`,
  `ManualServer` and the state files beside them).

The rest is real code shared with ShowTrak Server and Timers, built by
`npm run build:shared`: `@showtrak/protocol/runtime` (logging, checksums, the update
channel, the process guards), `@showtrak/protocol/common` (type guards, script
argument parsing) and `@showtrak/protocol/electron-main` (the window guards). The
release, renderer-bundle and locale-trim scripts come from `shared/scripts/`, through
this app's `scripts/` wrappers.

`src/types/` holds only what stays inside the main process: the Broadcast bus, the
managers' results, the typed Socket.IO socket and declarations for untyped packages.
A change to a shared type is made in ShowTrak-Protocol and picked up by moving the
submodule. The wire must stay readable by older and newer Servers alike.

## Corners

Rounded corners are drawn as squircles, and the build does it: write plain
`border-radius` in the sources, with the radius a round corner would need.
The copy into `dist/` (`scripts/copy-assets.js`)
adds `corner-shape: squircle` and makes the radius larger by `--squircle-scale`,
so corners look as round as before and nested ones still fit. Circles, pills and
radii up to 3px stay as they are. A shape that must stay round, such as a thin
bar, says `corner-shape: round` in the same rule.
The overlays carry their styles inline and are copied as they are.

## App Icon

A version with a pre-release part (`3.39.0-beta01`) is a beta and has its own
icon. Nothing has to be switched: the files in `src/beta/` take the place of the
ones of the same name in `src/` when the app is built and packaged
(`shared/scripts/lib/beta-art.js`). They are the app icon and the logo in the footer of the window.

The icons are made from the square artwork with
`python3 shared/scripts/make-app-icons.py <artwork folder> <folder with the app repositories>`,
which rounds them and leaves the corners transparent.

## Remote Desktop

Lets ShowTrak Server see a monitor of this machine and, if its owner allows it, control it.
The contract with the server is `docs/remote-desktop.md` in ShowTrak-Protocol.

- `src/Modules/RemoteDesktop/` decides what is allowed and runs the one session there can be.
  It is loaded at start, so it stays light: anything a session needs is loaded when one opens.
  `test/remote-desktop-idle.test.js` fails when that slips.
- The pictures come from a process of their own, which connects to the server by itself and
  ends with the session. On Windows and macOS that is the native program. On Linux (X11) it is
  this same app started with `--remote-desktop-host` (`src/remote-desktop-host-main.ts`,
  `src/Modules/RemoteDesktop/host/`), and so it is on a Mac without the native program.
- `native/remote-desktop/` is that program, `showtrak-desktop`, written in Rust. It replays
  mouse and keyboard on every system. On Windows and macOS it captures the screen as well. On
  Windows it can be installed as a service to reach the lock screen and administrator prompts.
  On Linux it also says when a still screen changes, so the capture can rest until then
  (`src/UI/js/app/lib/remote-desktop-rest.ts`); without it the capture just never rests.
- The small pictures of the server's Multiview window come from `showtrak-desktop stills`
  (`still-program.ts`), which captures nothing while nothing on the screen has changed.
  Wherever the program is missing or cannot, Electron takes them (`still.ts`).
- It starts switched off on macOS and Windows (`DEFAULT_MODES` in `availability.ts`), where
  somebody has to approve something at the machine first. The config window leads them through
  that, one step at a time (`src/UI/js/app/remote-desktop-setup.ts`). macOS can have the app
  restart in the middle of it, so `setup-note.ts` keeps where it was for ten minutes.

`npm ci`, `npm run build` and `npm test` do not need Rust. Packaging does:
`scripts/build-native.js` builds the program (on Windows `showtrak-reader` as well, see below)
with cargo and puts it in the app's resources folder. Without cargo it takes the binary from `native/remote-desktop/prebuilt/<platform>-<arch>/`,
or from the folder named by `SHOWTRAK_NATIVE_PREBUILT`, and it stops the build when there is
none. Run from source, the app looks in that `prebuilt` folder too (`npm run build:native`
fills it); without it a session is view only on macOS and Linux, and not available on Windows.

## Readings on Windows

What the monitors want to know about a Windows machine (applications, services, sound,
drives, battery, temperatures, USB devices, monitors) is read by `showtrak-reader`, a small
native program that runs for as long as they ask (`native/remote-desktop/src/reader`, a
program of its own beside `showtrak-desktop`). Every one of these questions also has a
PowerShell script, and the reader prints exactly what that script prints, so
the samplers have one parser for both. `RunPowerShell` in `src/Modules/PowerShell/` asks the
reader first when a request names a `Native` question, and PowerShell when the reader is missing,
blocked, keeps ending or cannot answer (`reader.ts`). Change one of the two and the other has
to follow: compare them on a real Windows machine.

`SHOWTRAK_READER=0` in the environment leaves everything to PowerShell. So does running from
source without `npm run build:native`.

## File Transfers

Files and folders streamed to or from ShowTrak Server, on a connection of their own. The
contract, the rules a receiver holds to and how to use it for something new are in
`docs/file-transfer.md` in ShowTrak-Protocol, which also has the code that does the work.
`src/Modules/FileTransfer/` decides which purposes this client takes part in (`purposes.ts`)
and what is done with files that arrived (`when-done.ts`). There are two: files dropped on
this machine's screen in Remote Desktop, and those sent and fetched in the Files tab. Above
them all is File Management in the config window (`preference.ts`): switched off, nothing is
taken for any purpose.

## Files

The Files tab of ShowTrak Server: looking through the drives of this machine, and copying,
moving, renaming and deleting there (`docs/file-browser.md` in ShowTrak-Protocol).
`src/Modules/Files/` answers what the server asks. The work itself is done by
`showtrak-desktop files` (`native/remote-desktop`), which runs only while it is asked
something: as this user, and through the administrator helper where this user may not
(`reach.ts`).

## Repository Layout

- `src/main.ts`, `src/main/` - Electron main process: lifecycle, IPC handlers, tray,
  updater, recovery
- `src/Modules/` - the managers: server connection, adoption, monitors, scripts, profile
- `src/preload.ts`, `src/identify-preload.ts`, `src/launch-countdown-preload.ts` -
  preload bridges and their channel allowlists
- `src/UI/` - the config window, the overlay pages and the Remote Desktop capture page
- `native/remote-desktop/` - the native programs (Rust): Remote Desktop's, and the one that
  reads for the monitors on Windows
- `shared/` - `@showtrak/protocol` (git submodule)
- `test/` - Node test runner suite
- `scripts/` - build, packaging and release helpers
- `forge.config.ts` - Electron Forge packaging/maker/signing configuration
