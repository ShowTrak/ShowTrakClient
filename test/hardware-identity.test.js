const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const { loadWithMocks, createSilentLogger } = require('./test-helpers');

const fingerprintPath = path.join(
  __dirname,
  '..',
  'dist',
  'Modules',
  'HardwareIdentity',
  'fingerprint.js'
);
const probesPath = path.join(__dirname, '..', 'dist', 'Modules', 'HardwareIdentity', 'probes.js');

const {
  IsTrustworthyFirmwareId,
  NormalizeMac,
  SelectPhysicalMacs,
  DeriveUUID,
  MacWitness,
  ParseMacWitness,
  SelectVmMacs,
  LooksLikeVirtualMachine,
} = require(fingerprintPath);

// The server validates the handshake UUID against this exact pattern
// (ShowTrakServer/src/Modules/Validation/primitives.ts). Asserting it here
// guards the client/server contract without a cross-repo import.
const SERVER_IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

test('IsTrustworthyFirmwareId rejects known-bogus firmware ids', () => {
  const bogus = [
    '00000000-0000-0000-0000-000000000000',
    'FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF',
    '03000200-0400-0500-0006-000700080009',
    '03020100-0504-0706-0809-0a0b0c0d0e0f',
    '00020003-0004-0005-0006-000700080009',
    '12345678-1234-5678-1234-567812345678',
    'Not Settable',
    'Default string',
    'To Be Filled By O.E.M.',
    'System Serial Number',
    'Unknown',
    'None',
    'N/A',
    '0',
    '',
    '   ',
  ];

  for (const value of bogus) {
    assert.equal(
      IsTrustworthyFirmwareId(value),
      false,
      `expected reject: ${JSON.stringify(value)}`
    );
  }
});

test('IsTrustworthyFirmwareId rejects malformed and non-string values', () => {
  for (const value of [null, undefined, 42, {}, [], 'not-a-uuid', 'deadbeef']) {
    assert.equal(IsTrustworthyFirmwareId(value), false);
  }
});

test('IsTrustworthyFirmwareId rejects low-entropy placeholders', () => {
  assert.equal(IsTrustworthyFirmwareId('11111111-1111-1111-1111-111111111111'), false);
  assert.equal(IsTrustworthyFirmwareId('00000000-0000-0000-0000-000000000001'), false);
});

test('IsTrustworthyFirmwareId accepts real vendor firmware ids', () => {
  // Dell encodes the service tag as 4C4C4544-*; it is legitimate and must not
  // be rejected by a naive vendor-prefix blocklist.
  assert.equal(IsTrustworthyFirmwareId('4C4C4544-0037-5710-8036-B7C04F564432'), true);
  // A real macOS IOPlatformUUID.
  assert.equal(IsTrustworthyFirmwareId('0855C949-4843-5BCC-B2D2-5F993C960C6E'), true);
  assert.equal(IsTrustworthyFirmwareId('  0855c949-4843-5bcc-b2d2-5f993c960c6e  '), true);
});

test('NormalizeMac normalizes and rejects unusable values', () => {
  assert.equal(NormalizeMac('AA:BB:CC:DD:EE:FF'), 'aabbccddeeff');
  assert.equal(NormalizeMac('aa-bb-cc-dd-ee-ff'), 'aabbccddeeff');
  assert.equal(NormalizeMac('00:00:00:00:00:00'), null);
  assert.equal(NormalizeMac('aa:bb:cc'), null);
  assert.equal(NormalizeMac(''), null);
  assert.equal(NormalizeMac(null), null);
});

test('SelectPhysicalMacs keeps physical NICs and sorts deterministically', () => {
  const interfaces = {
    en0: [{ mac: 'b8:e8:56:11:22:33', internal: false }],
    eth0: [{ mac: '3c:97:0e:aa:bb:cc', internal: false }],
  };

  assert.deepEqual(SelectPhysicalMacs(interfaces), ['3c970eaabbcc', 'b8e856112233']);

  // Enumeration order must not affect the result, or the UUID would flap.
  const reordered = { eth0: interfaces.eth0, en0: interfaces.en0 };
  assert.deepEqual(SelectPhysicalMacs(reordered), SelectPhysicalMacs(interfaces));
});

test('SelectPhysicalMacs excludes virtual, internal and randomized adapters', () => {
  const interfaces = {
    lo0: [{ mac: '00:00:00:00:00:00', internal: true }],
    en0: [{ mac: 'b8:e8:56:11:22:33', internal: false }],
    docker0: [{ mac: '02:42:ac:11:00:01', internal: false }],
    'vEthernet (Default Switch)': [{ mac: '00:15:5d:01:02:03', internal: false }],
    vmnet1: [{ mac: '00:50:56:c0:00:01', internal: false }],
    vboxnet0: [{ mac: '08:00:27:aa:bb:cc', internal: false }],
    utun3: [{ mac: 'aa:bb:cc:dd:ee:ff', internal: false }],
    // Locally-administered bit set (randomized Wi-Fi / QEMU) on a plain name.
    eth9: [{ mac: '52:54:00:12:34:56', internal: false }],
  };

  assert.deepEqual(SelectPhysicalMacs(interfaces), ['b8e856112233']);
});

test('SelectPhysicalMacs dedupes and tolerates junk input', () => {
  const interfaces = {
    en0: [
      { mac: 'b8:e8:56:11:22:33', internal: false },
      { mac: 'B8:E8:56:11:22:33', internal: false },
    ],
    en1: [{ mac: 'b8:e8:56:11:22:33', internal: false }],
  };
  assert.deepEqual(SelectPhysicalMacs(interfaces), ['b8e856112233']);

  assert.deepEqual(SelectPhysicalMacs({}), []);
  assert.deepEqual(SelectPhysicalMacs(null), []);
  assert.deepEqual(SelectPhysicalMacs({ en0: null }), []);
  assert.deepEqual(SelectPhysicalMacs({ en0: [null, { internal: false }] }), []);
});

test('DeriveUUID is deterministic and server-compatible', () => {
  const a = DeriveUUID('firmware', 'witness-value');
  const b = DeriveUUID('firmware', 'witness-value');

  assert.equal(a, b, 'same evidence must always yield the same UUID');
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.match(a, SERVER_IDENTIFIER_PATTERN);
});

test('DeriveUUID separates sources so firmware and MAC evidence cannot collide', () => {
  assert.notEqual(DeriveUUID('firmware', 'same'), DeriveUUID('mac', 'same'));
  assert.notEqual(DeriveUUID('firmware', 'a'), DeriveUUID('firmware', 'b'));
});

test('MacWitness round-trips through ParseMacWitness', () => {
  const macs = ['3c970eaabbcc', 'b8e856112233'];
  assert.equal(MacWitness(macs), '3c970eaabbcc|b8e856112233');
  assert.deepEqual(ParseMacWitness(MacWitness(macs)), macs);
  assert.deepEqual(ParseMacWitness(''), []);
  assert.deepEqual(ParseMacWitness(null), []);
});

test('probes parse macOS ioreg output', () => {
  const { _internal } = require(probesPath);
  const stdout = [
    '+-o J316sAP  <class IOPlatformExpertDevice, id 0x100000253, registered>',
    '    {',
    '      "IOPlatformSerialNumber" = "LY6XG66DN2"',
    '      "IOPlatformUUID" = "0855C949-4843-5BCC-B2D2-5F993C960C6E"',
    '    }',
  ].join('\n');

  assert.equal(_internal.parseMacUUID(stdout), '0855C949-4843-5BCC-B2D2-5F993C960C6E');
  assert.equal(_internal.parseMacUUID('no match here'), null);
  assert.equal(_internal.parseMacUUID(null), null);
});

test('probes parse Windows PowerShell output including trailing CRLF', () => {
  const { _internal } = require(probesPath);

  assert.equal(
    _internal.parseWindowsUUID('4C4C4544-0037-5710-8036-B7C04F564432\r\n'),
    '4C4C4544-0037-5710-8036-B7C04F564432'
  );
  assert.equal(_internal.parseWindowsUUID('   \r\n'), null);
  assert.equal(_internal.parseWindowsUUID(null), null);
});

test('probes tell a machine that has no id from one that gave no answer', async () => {
  const { _internal } = require(probesPath);
  const NoAnswer = { Id: null, Answered: false };
  const NoId = { Id: null, Answered: true };

  for (const Probe of [_internal.getMacFirmwareId, _internal.getWindowsFirmwareId]) {
    assert.deepEqual(await Probe(async () => null), NoAnswer, 'timed out or failed');
    assert.deepEqual(await Probe(async () => ''), NoId, 'ran, and had nothing to say');
  }
  assert.deepEqual(
    await _internal.getWindowsFirmwareId(async () => '4C4C4544-0037-5710-8036-B7C04F564432\r\n'),
    { Id: '4C4C4544-0037-5710-8036-B7C04F564432', Answered: true }
  );
});

test('probes are run with the time they are given', async () => {
  const { _internal } = require(probesPath);
  for (const Probe of [_internal.getMacFirmwareId, _internal.getWindowsFirmwareId]) {
    const Given = [];
    const Exec = async (_command, _args, { timeout }) => {
      Given.push(timeout);
      return '';
    };
    await Probe(Exec);
    await Probe(Exec, 60_000);
    assert.deepEqual(Given, [5000, 60_000]);
  }
});

test('a probe command that is slow or fails gives no answer; one that is not there does', async () => {
  const { runCommand } = require(probesPath)._internal;
  const Node = (Script, Options) => runCommand(process.execPath, ['-e', Script], Options);

  assert.equal(await Node('console.log("id")'), 'id\n');
  assert.equal(await Node('setTimeout(() => {}, 60000)', { timeout: 250 }), null);
  assert.equal(await Node('console.log("half an id"); process.exit(1)'), null);
  assert.equal(await runCommand('showtrak-there-is-no-such-command', []), '');
});

test('Linux probe walks DMI paths and degrades when unreadable', () => {
  const { _internal } = require(probesPath);

  const readable = (p) => {
    if (p === '/sys/class/dmi/id/product_uuid') return 'dmi-uuid\n';
    throw new Error('ENOENT');
  };
  assert.equal(_internal.getLinuxFirmwareId(readable), 'dmi-uuid');

  // product_uuid is root-only; an unprivileged client falls through.
  const fallsThrough = (p) => {
    if (p === '/sys/class/dmi/id/board_serial') return 'board-serial\n';
    throw new Error('EACCES');
  };
  assert.equal(_internal.getLinuxFirmwareId(fallsThrough), 'board-serial');

  const allDenied = () => {
    throw new Error('EACCES');
  };
  assert.equal(_internal.getLinuxFirmwareId(allDenied), null);
});

const FIRMWARE_ID = '4C4C4544-0037-5710-8036-B7C04F564432';
const HasId = (Id) => ({ Id, Answered: true });
const HasNoId = { Id: null, Answered: true };
const NoAnswer = { Id: null, Answered: false };

function loadResolver(mocks) {
  return loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'HardwareIdentity', 'index.js'),
    {
      '../Logger': {
        CreateLogger: () => createSilentLogger(),
      },
      ...mocks,
    }
  );
}

test('resolver prefers firmware when it is trustworthy', async () => {
  const { Manager } = loadResolver({
    './probes': { GetFirmwareId: async () => HasId(FIRMWARE_ID) },
  });

  const identity = await Manager.Resolve();
  assert.equal(identity.Source, 'firmware');
  assert.equal(identity.Witness, '4c4c4544-0037-5710-8036-b7c04f564432');
  assert.equal(identity.UUID, DeriveUUID('firmware', '4c4c4544-0037-5710-8036-b7c04f564432'));
});

test('resolver falls back to MAC when firmware is bogus', async () => {
  const { Manager } = loadResolver({
    './probes': { GetFirmwareId: async () => HasId('03000200-0400-0500-0006-000700080009') },
    './fingerprint': {
      ...require(fingerprintPath),
      GetPhysicalMacs: () => ['b8e856112233'],
    },
  });

  const identity = await Manager.Resolve();
  assert.equal(identity.Source, 'mac');
  assert.equal(identity.Witness, 'b8e856112233');
  assert.equal(identity.UUID, DeriveUUID('mac', 'b8e856112233'));
});

test('resolver falls back to random only when there is no firmware and no NIC', async () => {
  const { Manager } = loadResolver({
    './probes': { GetFirmwareId: async () => HasNoId, GetVirtualMachineEvidence: () => null },
    './fingerprint': {
      ...require(fingerprintPath),
      GetPhysicalMacs: () => [],
      GetVmMacs: () => [],
    },
  });

  const identity = await Manager.Resolve();
  assert.equal(identity.Source, 'random');
  assert.equal(identity.Witness, null);
  assert.match(identity.UUID, SERVER_IDENTIFIER_PATTERN);
});

test('resolver memoizes so repeated GetProfile calls do not respawn probes', async () => {
  let probeCalls = 0;
  const { Manager } = loadResolver({
    './probes': {
      GetFirmwareId: async () => {
        probeCalls += 1;
        return HasId(FIRMWARE_ID);
      },
    },
  });

  const first = await Manager.Resolve();
  const second = await Manager.Resolve();

  assert.equal(probeCalls, 1);
  assert.equal(first.UUID, second.UUID);
});

test('resolver settles even when a probe hangs forever', async () => {
  const { _internal } = loadResolver({
    './probes': { GetFirmwareId: () => new Promise(() => {}) },
    './fingerprint': {
      ...require(fingerprintPath),
      GetPhysicalMacs: () => ['b8e856112233'],
    },
  });

  // A wedged probe must never wedge boot: the cap fires and we derive from MAC.
  const { Identity, Answered } = await _internal.ResolveGuarded({
    ProbeMs: 10,
    ResolveMs: 20,
    Tries: 1,
  });
  assert.equal(Identity.Source, 'mac');
  assert.equal(Identity.UUID, DeriveUUID('mac', 'b8e856112233'));
  assert.equal(Answered, false);
});

test('resolver timeout cap is bounded and fires without an active event loop', () => {
  const { _internal } = loadResolver({
    './probes': { GetFirmwareId: async () => HasNoId },
  });
  const { FOR_CHECKING, FOR_A_NEW_IDENTITY } = _internal;
  assert.ok(FOR_CHECKING.ResolveMs > 0 && FOR_CHECKING.ResolveMs <= 6000);
  // The outer cap is for a child that will not die: it never comes first.
  for (const Limits of [FOR_CHECKING, FOR_A_NEW_IDENTITY]) {
    assert.ok(Limits.ResolveMs > Limits.ProbeMs);
  }
});

// ---------------------------------------------------------------------------
// A slow machine: the firmware does answer, but not within five seconds
// ---------------------------------------------------------------------------

// A resolver whose firmware is asked through `Ask(timeout, how many times before)`.
function slowResolver(Ask) {
  const Asked = [];
  const Pauses = [];
  const { Manager } = loadResolver({
    'node:timers/promises': {
      setTimeout: async (Ms) => {
        Pauses.push(Ms);
      },
    },
    './probes': {
      GetFirmwareId: async (timeout) => {
        Asked.push(timeout);
        return Ask(timeout, Asked.length - 1);
      },
      GetVirtualMachineEvidence: () => null,
    },
    './fingerprint': {
      ...require(fingerprintPath),
      GetPhysicalMacs: () => ['b8e856112233'],
    },
  });
  return { Manager, Asked, Pauses };
}
const AnswersIn = (Ms) => (timeout) => (timeout >= Ms ? HasId(FIRMWARE_ID) : NoAnswer);
const FIRMWARE_UUID = DeriveUUID('firmware', FIRMWARE_ID.toLowerCase());
const MAC_UUID = DeriveUUID('mac', 'b8e856112233');

test('a new identity waits for a slow firmware; checking one does not', async () => {
  const First = slowResolver(AnswersIn(30_000));
  const Identity = await First.Manager.Resolve({ ForNewIdentity: true });
  assert.equal(Identity.Source, 'firmware');
  assert.equal(Identity.UUID, FIRMWARE_UUID);
  assert.deepEqual(First.Asked, [60_000]);

  const Later = slowResolver(AnswersIn(30_000));
  assert.equal((await Later.Manager.Resolve()).UUID, MAC_UUID);
  assert.deepEqual(Later.Asked, [5000], 'asked once, with the short limit');
});

test('a new identity asks again after a quick look that got no answer', async () => {
  const { Manager, Asked } = slowResolver(AnswersIn(30_000));
  assert.equal((await Manager.Resolve()).UUID, MAC_UUID);
  assert.equal((await Manager.Resolve({ ForNewIdentity: true })).UUID, FIRMWARE_UUID);
  assert.deepEqual(Asked, [5000, 60_000]);

  // What it found is the answer for everybody from then on.
  assert.equal((await Manager.Resolve()).UUID, FIRMWARE_UUID);
  assert.equal((await Manager.Resolve({ ForNewIdentity: true })).UUID, FIRMWARE_UUID);
  assert.equal(Asked.length, 2);
});

test('callers that come while a new identity is waited for share the one wait', async () => {
  const { Manager, Asked } = slowResolver(AnswersIn(30_000));
  const Found = await Promise.all([
    Manager.Resolve({ ForNewIdentity: true }),
    Manager.Resolve(),
    Manager.Resolve({ ForNewIdentity: true }),
  ]);
  assert.deepEqual(
    Found.map((Identity) => Identity.UUID),
    [FIRMWARE_UUID, FIRMWARE_UUID, FIRMWARE_UUID]
  );
  assert.deepEqual(Asked, [60_000]);
});

test('a machine that has no firmware id is asked once and never waited for', async () => {
  for (const Answer of [HasNoId, HasId('03000200-0400-0500-0006-000700080009')]) {
    const { Manager, Asked, Pauses } = slowResolver(() => Answer);
    assert.equal((await Manager.Resolve()).UUID, MAC_UUID);
    assert.equal((await Manager.Resolve({ ForNewIdentity: true })).UUID, MAC_UUID);
    assert.equal(Asked.length, 1);
    assert.deepEqual(Pauses, []);
  }
});

test('a question that fails at once is asked again for a new identity, three times at most', async () => {
  const Second = slowResolver((_timeout, Before) => (Before < 2 ? NoAnswer : HasId(FIRMWARE_ID)));
  assert.equal((await Second.Manager.Resolve({ ForNewIdentity: true })).UUID, FIRMWARE_UUID);
  assert.deepEqual(Second.Pauses, [2000, 2000]);

  const Never = slowResolver(() => NoAnswer);
  assert.equal((await Never.Manager.Resolve({ ForNewIdentity: true })).UUID, MAC_UUID);
  assert.equal(Never.Asked.length, 3);
  // It is not asked a fourth time in the same run of the app.
  assert.equal((await Never.Manager.Resolve({ ForNewIdentity: true })).UUID, MAC_UUID);
  assert.equal(Never.Asked.length, 3);
});

test('all the tries together get the one limit', async () => {
  const { _internal } = loadResolver({
    './probes': {
      GetFirmwareId: async (timeout) => {
        await new Promise((resolve) => setTimeout(resolve, timeout));
        return NoAnswer;
      },
    },
  });
  const Started = performance.now();
  const Answer = await _internal.AskFirmware({ ProbeMs: 120, ResolveMs: 1000, Tries: 3 });
  assert.equal(Answer.Answered, false);
  assert.ok(performance.now() - Started < 1500, 'the time was used up, so it was not asked again');
});

// ---------------------------------------------------------------------------
// Virtual machines
// ---------------------------------------------------------------------------

test('SelectPhysicalMacs still ignores every hypervisor NIC', () => {
  // The VM tier must not leak into the physical one: a physical identity derived
  // from these would change for every existing bare-metal client.
  const interfaces = {
    Ethernet0: [{ mac: '00:50:56:aa:bb:cc', internal: false }],
    Ethernet: [{ mac: '00:15:5d:01:02:03', internal: false }],
    ens18: [{ mac: '52:54:00:12:34:56', internal: false }],
    enp0s3: [{ mac: '08:00:27:aa:bb:cc', internal: false }],
  };
  assert.deepEqual(SelectPhysicalMacs(interfaces), []);
});

test('SelectVmMacs takes hypervisor-assigned NICs and sorts them', () => {
  const interfaces = {
    Ethernet0: [{ mac: '00:50:56:AA:BB:CC', internal: false }], // VMware
    Ethernet: [{ mac: '00-15-5D-01-02-03', internal: false }], // Hyper-V
    ens18: [{ mac: '52:54:00:12:34:56', internal: false }], // QEMU/KVM
    lo: [{ mac: '00:00:00:00:00:00', internal: true }],
    docker0: [{ mac: '00:50:56:99:99:99', internal: false }], // name-filtered
  };
  assert.deepEqual(SelectVmMacs(interfaces), ['00155d010203', '005056aabbcc', '525400123456']);
});

test('SelectVmMacs only takes other locally administered NICs on evidence of a VM', () => {
  // Proxmox before 8.1 gave VMs random locally administered addresses.
  const interfaces = { ens18: [{ mac: 'ba:66:9c:11:22:33', internal: false }] };
  assert.deepEqual(SelectVmMacs(interfaces), []);
  assert.deepEqual(SelectVmMacs(interfaces, { AllowLocallyAdministered: true }), ['ba669c112233']);
});

test('SelectVmMacs prefers hypervisor prefixes over other local addresses', () => {
  const interfaces = {
    ens18: [{ mac: '52:54:00:12:34:56', internal: false }],
    cni0: [{ mac: 'ba:66:9c:11:22:33', internal: false }], // a k8s bridge, say
  };
  assert.deepEqual(SelectVmMacs(interfaces, { AllowLocallyAdministered: true }), ['525400123456']);
});

test('SelectVmMacs rejects multicast, 02:00:00 and junk', () => {
  const interfaces = {
    a: [{ mac: '01:00:5e:00:00:01', internal: false }],
    b: [{ mac: '02:00:00:00:00:01', internal: false }],
    c: [{ mac: 'nonsense', internal: false }],
    d: null,
  };
  assert.deepEqual(SelectVmMacs(interfaces), []);
  assert.deepEqual(SelectVmMacs(null), []);
  // 02:00:00 is locally administered, so only a detected VM may use it.
  assert.deepEqual(SelectVmMacs(interfaces, { AllowLocallyAdministered: true }), ['020000000001']);
});

test('LooksLikeVirtualMachine recognises common hypervisors', () => {
  const vms = [
    { SysVendor: 'QEMU\n', ProductName: 'Standard PC (Q35 + ICH9, 2009)\n' }, // Proxmox
    { SysVendor: 'VMware, Inc.', ProductName: 'VMware Virtual Platform' },
    { SysVendor: 'innotek GmbH', ProductName: 'VirtualBox' },
    { SysVendor: 'Microsoft Corporation', ProductName: 'Virtual Machine' }, // Hyper-V
    { SysVendor: 'Xen', ProductName: 'HVM domU' },
    { HypervisorType: 'xen\n' },
    { CpuInfo: 'processor\t: 0\nflags\t\t: fpu vme sse2 hypervisor lahf_lm\n' },
  ];
  for (const evidence of vms) {
    assert.equal(LooksLikeVirtualMachine(evidence), true, JSON.stringify(evidence));
  }
});

test('LooksLikeVirtualMachine is false for bare metal and missing evidence', () => {
  const metal = [
    { SysVendor: 'Dell Inc.', ProductName: 'OptiPlex 7090', CpuInfo: 'flags\t\t: fpu vme sse2\n' },
    { SysVendor: 'Microsoft Corporation', ProductName: 'Surface Pro 9' },
    { SysVendor: null, ProductName: null, HypervisorType: '', CpuInfo: null },
    {},
  ];
  for (const evidence of metal) {
    assert.equal(LooksLikeVirtualMachine(evidence), false, JSON.stringify(evidence));
  }
  assert.equal(LooksLikeVirtualMachine(null), false);
});

test('Linux VM evidence probe reads what it can and tolerates the rest', () => {
  const { _internal } = require(probesPath);
  const files = {
    '/sys/class/dmi/id/sys_vendor': 'QEMU\n',
    '/proc/cpuinfo': 'flags\t\t: hypervisor\n',
  };
  const evidence = _internal.getLinuxVmEvidence((file) => {
    if (file in files) return files[file];
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  });
  assert.equal(evidence.SysVendor, 'QEMU\n');
  assert.equal(evidence.ProductName, null);
  assert.equal(evidence.HypervisorType, null);
  assert.equal(LooksLikeVirtualMachine(evidence), true);
});

test('DeriveUUID keeps VM NIC and physical MAC identities apart', () => {
  assert.notEqual(DeriveUUID('vmmac', '525400123456'), DeriveUUID('mac', '525400123456'));
  assert.match(DeriveUUID('vmmac', '525400123456'), SERVER_IDENTIFIER_PATTERN);
});

test('resolver uses VM NICs only when there is no firmware id and no physical NIC', async () => {
  let evidenceAsked = 0;
  const { Manager } = loadResolver({
    './probes': {
      GetFirmwareId: async () => HasNoId,
      GetVirtualMachineEvidence: () => {
        evidenceAsked += 1;
        return { SysVendor: 'QEMU' };
      },
    },
    './fingerprint': {
      ...require(fingerprintPath),
      GetPhysicalMacs: () => [],
      GetVmMacs: (evidence) => (evidence && evidence.SysVendor === 'QEMU' ? ['525400123456'] : []),
    },
  });

  const identity = await Manager.Resolve();
  assert.equal(evidenceAsked, 1);
  assert.equal(identity.Source, 'vmmac');
  assert.equal(identity.Witness, '525400123456');
  assert.equal(identity.UUID, DeriveUUID('vmmac', '525400123456'));
});

test('resolver never reaches the VM tier when a physical NIC or firmware id exists', async () => {
  const vmTier = () => {
    throw new Error('VM tier must not run');
  };
  const physical = loadResolver({
    './probes': { GetFirmwareId: async () => HasNoId, GetVirtualMachineEvidence: vmTier },
    './fingerprint': {
      ...require(fingerprintPath),
      GetPhysicalMacs: () => ['b8e856112233'],
      GetVmMacs: vmTier,
    },
  });
  assert.equal((await physical.Manager.Resolve()).UUID, DeriveUUID('mac', 'b8e856112233'));

  const firmware = loadResolver({
    './probes': {
      GetFirmwareId: async () => HasId(FIRMWARE_ID),
      GetVirtualMachineEvidence: vmTier,
    },
    './fingerprint': { ...require(fingerprintPath), GetVmMacs: vmTier },
  });
  assert.equal((await firmware.Manager.Resolve()).Source, 'firmware');
});
