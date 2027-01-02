# showtrak-desktop

The part of Remote Desktop that Electron cannot be, as one small program:

- **Windows and macOS:** the whole picture source. It captures the screen, compresses it,
  sends it to ShowTrak Server and replays the mouse and keyboard that come back. On Windows
  an optional service does the same on UAC prompts and the lock screen.
- **Linux (X11):** only the mouse and keyboard. Electron does the picture. It also says when
  a still screen changes, so that the picture can rest.

On every system it takes the small pictures of the server's Multiview window as well.

It is also what the Files tab works with on every system: listing, copying, moving and
deleting files (`src/files`).

It is started for a session and ends with it. For small pictures it is started with the
first one, and ends a minute and a half after the last. Nothing of it runs in between, and
it never shows anything on the screen.

The crate has a second program, for Windows only: [`showtrak-reader`](#showtrak-reader),
which does run all the time.

The messages are described in `docs/remote-desktop.md` of ShowTrak-Protocol, those of
`files` below. This file is about the program itself.

## Commands

| Command                                                 | System         | What it does                                       |
| ------------------------------------------------------- | -------------- | -------------------------------------------------- |
| `input`                                                 | macOS, Linux   | Replays input from standard input                  |
| `watch`                                                 | Linux          | Says when something changes on a monitor           |
| `stills`                                                | all            | Takes small pictures, until its input ends         |
| `files`                                                 | all            | Lists and changes files, until its input ends      |
| `session`                                               | Windows, macOS | One session, as the signed-in user                 |
| `session --service`                                     | Windows        | The same, run by the desktop service               |
| `service status`                                        | Windows        | One JSON line. Needs no rights                     |
| `service install --certificate-file <pem> --user <sid>` | Windows        | Needs an administrator. Also updates an old one    |
| `service uninstall`                                     | Windows        | Needs an administrator, or the user it is for      |
| `release`                                               | Windows, macOS | Lets go of every key and button that is down       |
| `probe`                                                 | Windows        | Lists monitors, cards and encoders, and times them |
| `version`                                               | all            | Prints the version                                 |

`service run` and `service worker` are for the service itself.

`files` reads one JSON object a line, `{"id": 1, "op": "list", "path": "/show"}`, and
answers each with `{"id": 1, "ok": ...}` or `{"id": 1, "error": {"code", "message"}}`, in
whatever order they are done. `copy`, `move` and `delete` also say `progress` on the way.
`{"op": "cancel", "id": 1}` stops one. The operations are `drives`, `list`, `exists`,
`writable`, `reach`, `make`, `rename`, `copy`, `move`, `delete` and, on Windows, `bin`; `src/files/mod.rs` has
their fields. It has exactly the rights of whoever starts it.

Exit codes: 0 it did what it was asked (a session that failed says so in its `exit`
line), 1 it failed, 2 wrong arguments, 5 it needs an administrator. Standard error is
for the log. It never holds the token, keys, text or anything from the picture.

`service uninstall` without an administrator asks the service to remove itself, which it
does for the user it was installed for. `release` is what the Client runs when `session`
ended without its `exit` line: it was killed, so nothing let go of the keys.

Windows drops what is replayed while a program with more rights is in front, and that
includes letting go of a key: hold Ctrl and Shift, press Esc, and by the time they are let
go of Task Manager is there. So a release that did not arrive is made again as soon as it
does. When the session has ended by then, a `release` with those keys is left behind to do
it, for ten minutes at the most.

A `stop` line may carry the `reason` that the session then ends with, such as
`{"t":"stop","reason":"disabled"}`. Without one it is `closed`.

`service status` prints

```json
{
  "t": "service",
  "state": "installed",
  "version": "1.0.0",
  "programVersion": "1.0.0",
  "certificateSha256": "8ae4...",
  "user": "S-1-5-21-...",
  "running": false
}
```

or `"state": "not-installed"` with only `programVersion`. `version` is that of the
installed service, `programVersion` that of the program that was asked: when they
differ, install again. The same goes for another `certificateSha256` (of the DER bytes)
than that of the server's certificate. `running` is `null` when Windows does not say.

`session --service` goes on as an ordinary session when the service is missing, does
not answer or belongs to another server. It says so on standard error.

## showtrak-reader

Reads what the Client's monitors want to know about a Windows machine, in place of two
PowerShell processes. It is a program of its own (`src/reader`), so that what runs all day
has nothing in it that looks at the screen or presses keys.

It reads one JSON object a line, `{"id": 1, "op": "services"}`, and answers each with
`{"id": 1, "ok": "<text>"}` or `{"id": 1, "error": {"code": "refused", "message"}}`, in
whatever order they are done. The text is what the Client's PowerShell script for the same
question prints. It ends with its standard input.

| Operation                                    | Answers                                          |
| -------------------------------------------- | ------------------------------------------------ |
| `applications`                               | Those with a window, and which is in front       |
| `application-close`, `-end` (`name`)         | `ok` and the processes, or `error` and a number  |
| `application-open` (`path`, `folder`)        | The same                                         |
| `application-activate` (`app`)               | The same, for a Store app                        |
| `services`                                   | A line for each, with tabs                       |
| `audio`                                      | The devices in use, with their level             |
| `audio-level` (`device`, `volume`, `muted`)  | `ok`. What is left out stays as it is            |
| `drives`, `drive-letters`, `drive-health`    | The drives, just their letters, what is wrong    |
| `battery`, `temperatures` (`sources`), `usb` | As their name says                               |
| `monitors`, `screen-layout`                  | What each monitor is, and where on the desktop   |

## Building

```sh
cargo build --release --target <target>
cargo test
cargo clippy --all-targets -- -D warnings
```

Released targets are `x86_64-pc-windows-msvc`, `aarch64-apple-darwin`,
`x86_64-unknown-linux-gnu` and `aarch64-unknown-linux-gnu`. On Linux
`x86_64-pc-windows-gnu` builds a Windows program too (needs `gcc-mingw-w64-x86-64`),
and clippy for that target checks the Windows code. `cargo xwin build --release --target
x86_64-pc-windows-msvc` ([cargo-xwin](https://github.com/rust-cross/cargo-xwin), needs
`llvm`) builds the released kind on Linux.

`build.rs` gives the Windows programs their version resource, without which a UAC prompt
only shows a file name.

`../../scripts/build-native.js` builds the right ones while packaging, or takes them from
`prebuilt/<platform>-<arch>/`.

The colour conversion shaders are compiled ahead, so that Windows' shader compiler is
not needed on the client. After changing `src/win/shaders/convert.hlsl`, run
`compile.ps1` beside it on any Windows machine and keep the three `.cso` files.

## How a session works

Three threads: one reads standard input, one owns the connection and replays input, one
captures and compresses. Input never waits for the picture. That, the connection and the
pace are the same on Windows and macOS (`src/stream`). What differs is where a picture comes
from and what compresses it (`src/win`, `src/mac`).

- **Pace:** a frame is only sent while the operator keeps up, and a last sharp one is
  sent when the picture comes to rest. What is under way is counted in bytes too: no
  more than the connection has carried in 400 ms, so that a slow one does not fill up.

### On Windows

- **Capture** is Desktop Duplication, which waits quietly while nothing changes. Where
  Windows refuses that, it is GDI, which has to look 5 times a second at rest and 33
  times a second while something moves.
- **Conversion** to the preset's size and to BT.709 runs on the graphics card, or in
  memory where there is none. Only the parts that changed are converted there.
- **Compression** is H.264 through Media Foundation: the card's encoder first, then
  Microsoft's own on the processor. Media Foundation is only loaded for a session, so
  the program also starts on an N edition of Windows, which may lack it.
- **Priority** is below normal, for the graphics card too. The show goes first.

A plain session cannot see UAC prompts or the lock screen (`state` with
`visible: false`). While a program that runs as administrator is in front, Windows drops
all of its input, the mouse too, without saying so: `state` then has `elevated: true`.

Windows ignores a replayed Win+L, so the program locks the machine itself.

Notepad on Windows 11 loses keys that come faster than it draws, so text for it is put
in as a whole, over what is selected. Everywhere else text is typed.

### On macOS

- **Capture** is ScreenCaptureKit. It scales the picture to the preset's size itself, on the
  graphics card, and brings nothing while nothing is drawn.
- **Compression** is H.264 through VideoToolbox, in its mode for live pictures. That mode
  always uses the hardware, so there is nothing to ask it about that.
- Changing the size or the pace of an open capture always brings a picture, also of a screen
  on which nothing moves. So a new preset, and a window that is shown again, never wait.

macOS decides by app who may look at the screen and press keys. It counts what this program
does as done by ShowTrak Client, which started it. Started from a terminal, it is the
terminal that needs both permissions.

## How small pictures are taken

A wall of screens asks for a picture of every client many times a minute, and most of those
screens have not changed since. So `stills` keeps the monitor open, and the first thing it
does for each request is ask the system whether anything was drawn. When nothing was, it
says so and captures nothing. Moving the mouse does not count: it is not in the picture.

- **Windows:** Desktop Duplication knows. The picture is halved on the graphics card until
  it is nearly small enough, and only that is read back. Where there is no card it is read
  as it is. One frame is held between two requests, because Windows then does not copy
  every change for us meanwhile.
- **Linux:** the DAMAGE extension knows, and the picture comes through memory shared with
  the X server. Some drivers put a picture on the screen without telling the X server, so a
  still screen is looked at every 5 seconds all the same.
- **macOS:** a capture is kept open at the size that is asked for, as in a session, and
  brings a picture only when something was drawn. macOS looks about twice as often as
  somebody asks. Taking one picture at a time costs it about ten times as much. When the
  monitor is gone the program ends, and the Client starts it again for the next picture.

It is asked with
`{"t":"still","id":1,"bounds":{...},"width":832,"height":468,"quality":60,"since":null}`, where
`width` and `height` are the most it may measure, and `bounds` the monitor in pixels. The
answer is `{"t":"picture","id":1,"tag":"...","width":832,"height":468,"jpeg":"<base64>"}`. With
`since` the `tag` of an earlier one, `jpeg` is left out when it still looks the same. What
cannot be done is answered with `{"t":"failed","id":1,"error":"..."}`, and the Client has
Electron take the picture for the next 10 seconds (`src/Modules/RemoteDesktop/still-program.ts`).

## The desktop service

`ShowTrakDesktop`, started by the Client for a session. It stops by itself about three
seconds after the last one.

It runs as the system account, so what matters most is that no other program on the
machine can use it to gain rights:

- The program is a copy in `C:\Program Files\ShowTrak Remote Desktop`. Only
  administrators can write there, and that is also where the certificate and the record
  of the installation are. The path is quoted in the service's command line.
- Libraries are only looked for in System32, and the C runtime is built in.
- Only the user it was installed for can start it or open its pipe, and only from the
  machine itself. `install.json` has that user's name as well: to anybody else's
  ShowTrak Client the service counts as not installed. Anybody signed in may ask for its status. Only administrators can
  change, stop or remove it.
- Everything said on the pipe is checked value by value. It can name an address to
  call, a monitor and a preset, withdraw control, and ask the service to remove itself.
  There is no message for input, a program or a file.
- The service only talks to a server that proves over TLS to hold the certificate
  recorded at the installation, byte for byte. Mouse, keyboard and Ctrl+Alt+Del are
  taken from that connection alone.
- The pipe's user side checks that the other end is the service's own process before it
  sends the token.
- The service only holds the privileges it takes to start its worker. The worker is
  tied to it and ends when it does.

Installing sets the Windows policy that lets services press Ctrl+Alt+Del
(`SoftwareSASGeneration`). Uninstalling puts it back as it was, and removes everything
else, also while a session is open.

The user it was installed for can have it removed without a UAC prompt, so uninstalling
the Client leaves nothing behind. The service then deletes itself; its running program
is moved to `C:\Windows\Temp` first, where that user may delete that one file.

Whoever approves the installation trusts the program and the certificate file they were
given. Both come from folders the user can write to.

## Known limits

- Linux: if the program itself is killed, keys that were held down stay down until they are
  pressed again. Every other ending releases them. On Windows and macOS the Client runs
  `release` after that.
- The service shows the session at the machine's own screen. After switching to another
  user, a running session says that the screen is not visible.
- X11 only: under Wayland the input reaches XWayland programs at most.
- `Power`, `Sleep` and `WakeUp` are not replayed.

## Testing without ShowTrak Server

```sh
node test-server/server.js --host <this machine's address> --port 23450
```

It prints the `start` line and writes it to `test-server/out/start.json`. Give that line
to `showtrak-desktop session` and keep its standard input open. The server checks every
message against the contract and prints `PROBLEM` for what is wrong, saves the picture as
`out/stream.h264` for ffmpeg, and takes words on its standard input: `control on`,
`move 0.5 0.5`, `click 0.1 0.1`, `type hello`, `keys Control+Shift+Escape`, `sas`,
`preset low`, `delay 250`, `acks off`, `measure`, `latency 10`, `stop`.

To see where the time goes on Windows, build with `--features timing`. At the end of a
session of more than three seconds it prints a line that starts with `timing` on standard
error: what each stage of a frame took in microseconds, how long after a change its
picture was sent, the share of one processor core, memory and handles. The program that is
shipped has none of this.

`input` can be tried by hand:

```sh
printf '%s\n' '{"t":"init","bounds":{"x":0,"y":0,"width":1920,"height":1080}}' \
  '{"t":"input","events":[{"t":"m","x":0.5,"y":0.5}]}' | showtrak-desktop input
```

So can `watch`, which answers each such line with `{"t":"watching"}`, and with
`{"t":"changed"}` once something is drawn on that monitor or the mouse moves on it:

```sh
(echo '{"t":"watch","bounds":{"x":0,"y":0,"width":1920,"height":1080}}'; sleep 9) |
  showtrak-desktop watch
```

On a machine with a graphics card, `showtrak-desktop probe` shows which encoder a session
would use and how long a frame takes each way.
