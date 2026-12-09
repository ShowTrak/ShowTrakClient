const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Covers src/Modules/Elevation/wire.ts: how ShowTrak Client and its
// administrator helper write messages to each other, how each proves it holds
// the secret, and how a command line says "this copy is the helper".

const {
  CreateReader,
  Encode,
  HELPER_FLAG,
  IsHelperLaunch,
  IsRendezvous,
  NewNonce,
  NewSecret,
  ProofIsValid,
  Prove,
  RENDEZVOUS_FLAG,
  RendezvousPathFrom,
} = require(path.join(__dirname, '..', 'dist', 'Modules', 'Elevation', 'wire.js'));

// One end of a connection: what arrived, and what was said to be wrong with it.
function reading() {
  const Messages = [];
  const Broken = [];
  const Read = CreateReader(
    (Message) => Messages.push(Message),
    (Reason) => Broken.push(Reason)
  );
  return { Read, Messages, Broken, Feed: (Text) => Read(Buffer.from(Text, 'utf8')) };
}

const SECRET = 'ab'.repeat(32);
const NONCE = 'cd'.repeat(16);

// --- Framing ----------------------------------------------------------------

test('a message is written as one line of JSON', () => {
  const Message = { T: 'input', ID: 3, Data: 'echo "one"\necho two\r' };
  const Line = Encode(Message);
  assert.equal(Line.endsWith('\n'), true);
  // A line break inside the message never ends the line early.
  assert.equal(Line.indexOf('\n'), Line.length - 1);
  assert.deepEqual(JSON.parse(Line), Message);
});

test('what one end writes, the other reads back', () => {
  const Sent = [
    { T: 'challenge', Nonce: NONCE, Version: 1 },
    {
      T: 'spawn',
      ID: 1,
      Kind: 'pipe',
      File: '/bin/sh',
      Args: ['-c', 'echo "hi there"\n'],
      Cwd: null,
      Env: { PATH: '/usr/bin', EMPTY: '' },
    },
    { T: 'data', ID: 1, S: 'o', D: Buffer.from('hi there\n').toString('base64') },
    { T: 'close', ID: 1, Code: 0, Signal: null },
  ];
  const { Feed, Messages, Broken } = reading();
  for (const Message of Sent) Feed(Encode(Message));
  assert.deepEqual(Messages, Sent);
  assert.deepEqual(Broken, []);
});

test('a message split across chunks arrives once and whole, wherever the split falls', () => {
  // Accents, a symbol and an emoji: characters of two, three and four bytes,
  // so some of the splits fall in the middle of one.
  const Message = { T: 'data', ID: 7, S: 't', D: 'naïve ✓ 🎭 done' };
  const Bytes = Buffer.from(Encode(Message), 'utf8');
  for (let Split = 1; Split < Bytes.length; Split += 1) {
    const { Read, Messages, Broken } = reading();
    Read(Bytes.subarray(0, Split));
    assert.deepEqual(Messages, [], `nothing before the line ends (split at ${Split})`);
    Read(Bytes.subarray(Split));
    assert.deepEqual(Messages, [Message], `split at ${Split}`);
    assert.deepEqual(Broken, []);
  }
});

test('a message arriving a byte at a time still arrives', () => {
  const Message = { T: 'data', ID: 7, S: 't', D: 'größe 🎭' };
  const { Read, Messages, Broken } = reading();
  for (const Byte of Buffer.from(Encode(Message), 'utf8')) Read(Buffer.from([Byte]));
  assert.deepEqual(Messages, [Message]);
  assert.deepEqual(Broken, []);
});

test('several messages in one chunk all arrive, in order', () => {
  const { Feed, Messages, Broken } = reading();
  Feed(
    Encode({ T: 'started', ID: 1, Pid: 100 }) +
      Encode({ T: 'data', ID: 1, S: 'o', D: 'YQ==' }) +
      Encode({ T: 'exit', ID: 1, Code: 0, Signal: null }) +
      // The start of the next one, which ends in a later chunk.
      '{"T":"close","ID":1,'
  );
  assert.deepEqual(
    Messages.map((Message) => Message.T),
    ['started', 'data', 'exit']
  );
  Feed('"Code":0,"Signal":null}\n');
  assert.deepEqual(Messages.at(-1), { T: 'close', ID: 1, Code: 0, Signal: null });
  assert.equal(Messages.length, 4);
  assert.deepEqual(Broken, []);
});

test('empty lines between messages are passed over', () => {
  const { Feed, Messages, Broken } = reading();
  Feed('\n\n{"T":"pause","ID":1}\n\n{"T":"resume","ID":1}\n\n');
  assert.deepEqual(Messages, [
    { T: 'pause', ID: 1 },
    { T: 'resume', ID: 1 },
  ]);
  assert.deepEqual(Broken, []);
});

test('a megabyte of output in one message still arrives whole', () => {
  const Message = { T: 'data', ID: 1, S: 'o', D: 'A'.repeat(1024 * 1024) };
  const Bytes = Buffer.from(Encode(Message), 'utf8');
  const { Read, Messages, Broken } = reading();
  for (let Start = 0; Start < Bytes.length; Start += 65536) {
    Read(Bytes.subarray(Start, Start + 65536));
  }
  assert.equal(Messages.length, 1);
  assert.equal(Messages[0].D.length, Message.D.length);
  assert.deepEqual(Broken, []);
});

test('a line that is not JSON is reported once, and nothing is read after it', () => {
  const { Feed, Messages, Broken } = reading();
  Feed('{"T":"pause","ID":1}\nthis is not json\n{"T":"resume","ID":1}\n');
  // What came before it was good and is kept; what came after is not trusted.
  assert.deepEqual(Messages, [{ T: 'pause', ID: 1 }]);
  assert.equal(Broken.length, 1);
  assert.match(Broken[0], /not JSON/);

  Feed('{"T":"resume","ID":1}\n');
  Feed('more that is not json\n');
  assert.deepEqual(Messages, [{ T: 'pause', ID: 1 }]);
  assert.equal(Broken.length, 1, 'said once, however much more arrives');
});

test('JSON that is not a message is refused the same way', () => {
  for (const Line of ['null', '42', '"text"', 'true', '[1,2]', '{}', '{"T":7}', '{"t":"pause"}']) {
    const { Feed, Messages, Broken } = reading();
    Feed(`${Line}\n{"T":"pause","ID":1}\n`);
    assert.deepEqual(Messages, [], Line);
    assert.equal(Broken.length, 1, Line);
    assert.match(Broken[0], /not a message/, Line);
    Feed('{"T":"pause","ID":1}\n');
    assert.deepEqual(Messages, [], Line);
    assert.equal(Broken.length, 1, Line);
  }
});

test('a line that never ends is given up on, once', () => {
  const { Read, Feed, Messages, Broken } = reading();
  const Megabyte = Buffer.alloc(1024 * 1024, 'a');
  // A megabyte with no end yet is still a line on its way.
  Read(Megabyte);
  assert.deepEqual(Broken, []);
  // Well before it has taken sixteen: no message is anywhere near that.
  for (let Count = 1; Count < 16 && Broken.length === 0; Count += 1) Read(Megabyte);
  assert.equal(Broken.length, 1);
  assert.match(Broken[0], /no end/);

  Feed('\n{"T":"pause","ID":1}\n');
  Read(Megabyte);
  assert.deepEqual(Messages, []);
  assert.equal(Broken.length, 1, 'said once, however much more arrives');
});

// --- Proofs -----------------------------------------------------------------

test('a proof is a fixed-length hash, the same every time for the same question', () => {
  const Proof = Prove(SECRET, 'helper', NONCE);
  assert.match(Proof, /^[0-9a-f]{64}$/);
  assert.equal(Prove(SECRET, 'helper', NONCE), Proof);
});

test('the proof for the right secret, role and nonce is accepted', () => {
  for (const Role of ['helper', 'client']) {
    assert.equal(ProofIsValid(SECRET, Role, NONCE, Prove(SECRET, Role, NONCE)), true, Role);
  }
  // With the secret and the nonce this module makes itself.
  const Secret = NewSecret();
  const Nonce = NewNonce();
  assert.equal(ProofIsValid(Secret, 'client', Nonce, Prove(Secret, 'client', Nonce)), true);
});

test("one end's answer cannot be played back as the other's", () => {
  const FromHelper = Prove(SECRET, 'helper', NONCE);
  assert.notEqual(FromHelper, Prove(SECRET, 'client', NONCE));
  assert.equal(ProofIsValid(SECRET, 'client', NONCE, FromHelper), false);
  assert.equal(ProofIsValid(SECRET, 'helper', NONCE, Prove(SECRET, 'client', NONCE)), false);
});

test('an answer to another nonce is refused', () => {
  const Other = 'ef'.repeat(16);
  assert.equal(ProofIsValid(SECRET, 'helper', NONCE, Prove(SECRET, 'helper', Other)), false);
  assert.equal(ProofIsValid(SECRET, 'helper', Other, Prove(SECRET, 'helper', NONCE)), false);
});

test('an answer made with another secret is refused', () => {
  const Other = '12'.repeat(32);
  assert.equal(ProofIsValid(SECRET, 'helper', NONCE, Prove(Other, 'helper', NONCE)), false);
  assert.equal(ProofIsValid(Other, 'helper', NONCE, Prove(SECRET, 'helper', NONCE)), false);
});

test('a proof that is not text is refused without throwing', () => {
  const Valid = Prove(SECRET, 'helper', NONCE);
  for (const Proof of [
    undefined,
    null,
    42,
    true,
    {},
    [],
    [Valid],
    Buffer.from(Valid, 'hex'),
    { toString: () => Valid },
  ]) {
    assert.equal(ProofIsValid(SECRET, 'helper', NONCE, Proof), false, String(Proof));
  }
});

test('a proof of the wrong length is refused without throwing', () => {
  const Valid = Prove(SECRET, 'helper', NONCE);
  for (const Proof of [
    '',
    'ab',
    Valid.slice(0, 62),
    Valid.slice(2),
    // A whole byte too many.
    `${Valid}ab`,
    Valid + Valid,
    // Nothing in it is hex at all.
    'zz'.repeat(32),
    'not a proof',
  ]) {
    assert.equal(ProofIsValid(SECRET, 'helper', NONCE, Proof), false, JSON.stringify(Proof));
  }
});

test('a proof with one digit changed is refused', () => {
  const Valid = Prove(SECRET, 'helper', NONCE);
  for (const Index of [0, 31, 63]) {
    const Digit = Valid[Index] === '0' ? '1' : '0';
    const Changed = Valid.slice(0, Index) + Digit + Valid.slice(Index + 1);
    assert.equal(ProofIsValid(SECRET, 'helper', NONCE, Changed), false, `digit ${Index}`);
  }
});

test('a proof with anything after it, or written another way, is refused', () => {
  // Read as hex without a look at it first, what follows the digits would be
  // dropped and the rest taken as a match.
  const Valid = Prove(SECRET, 'helper', NONCE);
  for (const Proof of [`${Valid}zz`, `${Valid}a`, `${Valid} `, `${Valid}\n`, ` ${Valid}`]) {
    assert.equal(ProofIsValid(SECRET, 'helper', NONCE, Proof), false, JSON.stringify(Proof));
  }
  // Prove writes lower case: that is the one way a proof is written.
  assert.notEqual(Valid.toUpperCase(), Valid);
  assert.equal(ProofIsValid(SECRET, 'helper', NONCE, Valid.toUpperCase()), false);
  assert.equal(ProofIsValid(SECRET, 'helper', NONCE, Valid), true);
});

// --- Secrets and nonces -----------------------------------------------------

test('a secret is 32 random bytes as hex, and never the same twice', () => {
  const Secrets = Array.from({ length: 200 }, () => NewSecret());
  for (const Secret of Secrets) assert.match(Secret, /^[0-9a-f]{64}$/);
  assert.equal(new Set(Secrets).size, Secrets.length);
});

test('a nonce is 16 random bytes as hex, and never the same twice', () => {
  const Nonces = Array.from({ length: 200 }, () => NewNonce());
  for (const Nonce of Nonces) assert.match(Nonce, /^[0-9a-f]{32}$/);
  assert.equal(new Set(Nonces).size, Nonces.length);
});

// --- The rendezvous ---------------------------------------------------------

test('a socket and a fresh secret make a rendezvous', () => {
  assert.equal(IsRendezvous({ Socket: '/tmp/showtrak-1000/helper.sock', Secret: SECRET }), true);
  assert.equal(
    IsRendezvous({ Socket: '\\\\.\\pipe\\showtrak-client-helper-1a2b', Secret: NewSecret() }),
    true
  );
  // As the helper gets it: written out and read back.
  const Written = JSON.stringify({ Socket: '/tmp/helper.sock', Secret: NewSecret() });
  assert.equal(IsRendezvous(JSON.parse(Written)), true);
});

test('anything that is not a socket and a secret is refused', () => {
  const Socket = '/tmp/helper.sock';
  for (const Value of [
    null,
    undefined,
    'a string',
    42,
    [],
    {},
    { Socket },
    { Secret: SECRET },
    { Socket: '', Secret: SECRET },
    { Socket: 42, Secret: SECRET },
    { Socket: null, Secret: SECRET },
    { Socket: ['/tmp/helper.sock'], Secret: SECRET },
    { Socket: `/tmp/${'x'.repeat(4096)}`, Secret: SECRET },
    { Socket, Secret: '' },
    { Socket, Secret: null },
    { Socket, Secret: 42 },
    { Socket, Secret: SECRET.slice(2) },
    { Socket, Secret: `${SECRET}ab` },
    { Socket, Secret: SECRET.toUpperCase() },
    { Socket, Secret: 'zz'.repeat(32) },
    { Socket, Secret: `${SECRET.slice(0, 63)}\n` },
    { Socket, Secret: `${SECRET}\n` },
    { socket: Socket, secret: SECRET },
  ]) {
    assert.equal(IsRendezvous(Value), false, JSON.stringify(Value));
  }
});

// --- The command line -------------------------------------------------------

test('the flags are the ones an installed rule or task already names', () => {
  // Changing either leaves every installed helper unable to start until it is
  // installed again: the sudo rule and the scheduled task spell them out.
  assert.equal(HELPER_FLAG, '--administrator-helper');
  assert.equal(RENDEZVOUS_FLAG, '--rendezvous=');
});

test('a command line with the flag is the helper, wherever the flag comes', () => {
  assert.equal(IsHelperLaunch(['/opt/ShowTrak/showtrak-client', HELPER_FLAG]), true);
  assert.equal(
    IsHelperLaunch(['electron', '--no-sandbox', '/src/ShowTrakClient', HELPER_FLAG]),
    true
  );
  assert.equal(IsHelperLaunch([HELPER_FLAG, '--rendezvous=C:\\note.json']), true);
});

test('a command line without exactly that flag is the ordinary app', () => {
  for (const Argv of [
    [],
    ['/opt/ShowTrak/showtrak-client'],
    ['/opt/ShowTrak/showtrak-client', '--hidden'],
    ['app', `${HELPER_FLAG}=1`],
    ['app', `${HELPER_FLAG}s`],
    ['app', HELPER_FLAG.toUpperCase()],
    ['app', HELPER_FLAG.slice(2)],
    ['app', `x${HELPER_FLAG}`],
    ['app', ` ${HELPER_FLAG}`],
  ]) {
    assert.equal(IsHelperLaunch(Argv), false, JSON.stringify(Argv));
  }
});

test('the rendezvous file is read from its flag, spaces and all', () => {
  const File = 'C:\\Users\\Jo Bloggs\\AppData\\Roaming\\ShowTrakClient\\Profile\\Helper.json';
  assert.equal(
    RendezvousPathFrom(['ShowTrakClient.exe', HELPER_FLAG, `${RENDEZVOUS_FLAG}${File}`]),
    File
  );
  // Only the flag's own "=" is taken off.
  assert.equal(RendezvousPathFrom([`${RENDEZVOUS_FLAG}C:\\a=b\\note.json`]), 'C:\\a=b\\note.json');
});

test('a command line that names no rendezvous file answers null', () => {
  for (const Argv of [
    [],
    ['ShowTrakClient.exe', HELPER_FLAG],
    ['ShowTrakClient.exe', RENDEZVOUS_FLAG],
    ['ShowTrakClient.exe', '--rendezvous', 'C:\\note.json'],
    ['ShowTrakClient.exe', 'x--rendezvous=C:\\note.json'],
    ['ShowTrakClient.exe', '--Rendezvous=C:\\note.json'],
  ]) {
    assert.equal(RendezvousPathFrom(Argv), null, JSON.stringify(Argv));
  }
});
