// The other end of a session, for testing `showtrak-desktop session` without
// ShowTrak Server: takes the stream connection, checks every message against
// docs/remote-desktop.md, saves the picture and can send input.
//
//   node server.js [--port 23450] [--out out] [--ack-delay 0]
//
// It prints the `start` line to give to the program. Type a JSON message to send it
// to the session (`{"type":"control","on":true}`), or one of the words in Words
// below. The picture is written to <out>/stream.h264; `ffmpeg -i stream.h264` reads
// it. One session at a time: a new one replaces the files.
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');
const readline = require('node:readline');
const { WebSocketServer } = require('ws');

const Argument = (Name, Fallback) => {
  const At = process.argv.indexOf(`--${Name}`);
  return At < 0 ? Fallback : process.argv[At + 1];
};
const Port = Number(Argument('port', 23450));
const Host = Argument('host', '10.0.40.31');
const Out = path.resolve(Argument('out', path.join(__dirname, 'out')));
let AckDelay = Number(Argument('ack-delay', 0));
let Acking = true;

fs.mkdirSync(Out, { recursive: true });
const KeyFile = path.join(Out, 'key.pem');
const CertificateFile = path.join(Out, 'certificate.pem');
if (!fs.existsSync(KeyFile)) {
  const Options = 'req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 36500';
  execFileSync(
    'openssl',
    [...Options.split(' '), '-subj', '/CN=Test', '-keyout', KeyFile, '-out', CertificateFile],
    { stdio: 'ignore' }
  );
}
const Certificate = fs.readFileSync(CertificateFile, 'utf8');
const Token = Argument('token', crypto.randomBytes(32).toString('hex'));

const Log = (...Parts) => console.log(new Date().toISOString().slice(11, 23), ...Parts);
const Problem = (Text) => Log('PROBLEM', Text);

let Session = null;

const Server = https.createServer({ cert: Certificate, key: fs.readFileSync(KeyFile) });
const Sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false });

Server.on('upgrade', (Request, Socket, Head) => {
  const Refuse = (Status) => Socket.end(`HTTP/1.1 ${Status} Refused\r\n\r\n`);
  if (Request.url !== '/remote-desktop/stream') return Refuse(404);
  if (Request.headers.authorization !== `Bearer ${Token}`) return Refuse(401);
  Sockets.handleUpgrade(Request, Socket, Head, Accept);
});

function Accept(Socket) {
  if (Session) Session.Socket.close();
  const Current = {
    Socket,
    File: fs.createWriteStream(path.join(Out, 'stream.h264')),
    Frames: fs.createWriteStream(path.join(Out, 'frames.csv')),
    Started: Date.now(),
    LastSeq: 0,
    Configured: false,
    Count: 0,
    Bytes: 0,
    OnFrame: null,
  };
  Session = Current;
  Log('session connected');
  Socket.on('message', (Data, Binary) => (Binary ? Frame(Current, Data) : Text(Data.toString())));
  Socket.on('pong', () => {});
  Socket.on('close', (Code) => {
    Log(`session closed (${Code}) after ${Current.LastSeq} frames`);
    clearInterval(Ping);
    Current.File.end();
    Current.Frames.end();
    if (Session === Current) Session = null;
  });
  const Ping = setInterval(() => Socket.ping(), 5000);
}

function Text(Message) {
  const Parsed = JSON.parse(Message);
  if (Parsed.type === 'config') Session.Configured = true;
  Log('<', Message);
}

function Frame(Current, Data) {
  const Seq = Data.readUInt32BE(4);
  const Key = (Data[1] & 1) === 1;
  if (Data[0] !== 1 || Data[1] > 1 || Data.readUInt16BE(2) !== 0) Problem('bad header');
  if (Seq !== Current.LastSeq + 1) Problem(`frame ${Seq} after ${Current.LastSeq}`);
  if (!Current.Configured) Problem('a frame before the first config');
  if (Current.LastSeq === 0 && !Key) Problem('the first frame is not a key frame');
  const Picture = Data.subarray(16);
  const Kinds = Units(Picture);
  const Complete = Kinds.includes(7) && Kinds.includes(8) && Kinds.includes(5);
  if (Key !== Complete) Problem(`frame ${Seq}: key ${Key}, units ${Kinds}`);
  Current.LastSeq = Seq;
  Current.Count += 1;
  Current.Bytes += Data.length;
  // Only means something when both clocks agree; differences between frames always do.
  const Captured = Number(Data.readBigUInt64BE(8)) / 1000;
  Current.Frames.write(`${Seq},${Key ? 1 : 0},${Picture.length},${Captured},${Date.now()}\n`);
  Current.File.write(Picture);
  Current.OnFrame?.();
  if (!Acking) return;
  setTimeout(() => Send({ type: 'ack', seq: Seq }), AckDelay);
}

function Units(Picture) {
  const Kinds = [];
  for (let At = 0; (At = Picture.indexOf('000001', At, 'hex')) >= 0; At += 3) {
    Kinds.push(Picture[At + 3] & 0x1f);
  }
  return Kinds;
}

function Send(Message) {
  if (Session) Session.Socket.send(JSON.stringify(Message));
}

const Input = (...Events) => Send({ type: 'input', events: Events });
const Tap = (Code) => Input({ t: 'k', c: Code, d: true }, { t: 'k', c: Code, d: false });

const Words = {
  // Ctrl+Alt+Del takes `sas`; every other combination: keys Control+Shift+Escape.
  keys: (Combination) => {
    const Codes = Combination.split('+');
    Input(...Codes.map((Code) => ({ t: 'k', c: Code, d: true })));
    Input(...Codes.reverse().map((Code) => ({ t: 'k', c: Code, d: false })));
  },
  tap: Tap,
  type: (...Text) => Input({ t: 'x', s: Text.join(' ') }),
  move: (X, Y) => Input({ t: 'm', x: Number(X), y: Number(Y) }),
  click: (X, Y, Button = 0) => {
    const Where = { t: 'b', b: Number(Button), x: Number(X), y: Number(Y) };
    Input({ ...Where, d: true }, { ...Where, d: false });
  },
  wheel: (Notches) => Input({ t: 'w', dx: 0, dy: Number(Notches) }),
  control: (On = 'on') => Send({ type: 'control', on: On === 'on' }),
  preset: (Name) => Send({ type: 'preset', preset: Name }),
  key: () => Send({ type: 'keyframe' }),
  sas: () => Send({ type: 'sas' }),
  stop: () => Send({ type: 'stop' }),
  delay: (Milliseconds) => (AckDelay = Number(Milliseconds)),
  acks: (On) => {
    Acking = On === 'on';
    if (Acking && Session) Send({ type: 'ack', seq: Session.LastSeq });
  },
  // What came in since this was last asked.
  measure: () => {
    if (!Session) return Log('no session');
    const Seconds = (Date.now() - Session.Started) / 1000;
    const Kilobits = (Session.Bytes * 8) / 1000 / Seconds;
    const Rate = (Session.Count / Seconds).toFixed(1);
    Log(
      `${Session.Count} frames in ${Seconds.toFixed(1)} s, ${Rate}/s, ${Kilobits.toFixed(0)} kbit/s`
    );
    Object.assign(Session, { Started: Date.now(), Count: 0, Bytes: 0 });
  },
  // Moves the pointer on a still screen and times the frame that shows it: network,
  // input, capture, compression and network again.
  latency: async (Rounds = 20) => {
    const Times = [];
    for (let Round = 0; Session && Round < Number(Rounds); Round++) {
      await new Promise((Resolve) => setTimeout(Resolve, 1300));
      const Sent = performance.now();
      const Arrived = new Promise((Resolve) => (Session.OnFrame = Resolve));
      Words.move(0.3 + Math.random() * 0.4, 0.5);
      await Arrived;
      Times.push(performance.now() - Sent);
    }
    Times.sort((A, B) => A - B);
    const At = (Share) => Times[Math.floor((Times.length - 1) * Share)]?.toFixed(0);
    Log(`latency: median ${At(0.5)} ms, best ${At(0)}, worst ${At(1)}`);
  },
  quit: () => process.exit(0),
};

readline.createInterface({ input: process.stdin }).on('line', (Line) => {
  const [Word, ...Rest] = Line.trim().split(' ');
  if (Word.startsWith('{')) Send(JSON.parse(Line));
  else if (Object.hasOwn(Words, Word)) Words[Word](...Rest);
  else if (Word) Log(`unknown: ${Word}`);
});

Server.listen(Port, Host, () => {
  const Start = {
    t: 'start',
    url: `wss://${Host}:${Port}/remote-desktop/stream`,
    token: Token,
    certificate: Certificate,
    bounds: { x: 0, y: 0, width: 1280, height: 800 },
    preset: 'balanced',
    allowControl: true,
  };
  fs.writeFileSync(path.join(Out, 'start.json'), `${JSON.stringify(Start)}\n`);
  Log(`listening on ${Host}:${Port}; the start line is in ${path.join(Out, 'start.json')}`);
});
