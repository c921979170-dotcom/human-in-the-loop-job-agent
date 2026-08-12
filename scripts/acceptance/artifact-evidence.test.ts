import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readVerifiedArtifact } from './artifact-evidence.js';

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;

function crc32(contents: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of contents) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeMinimalPe(): Buffer {
  const contents = Buffer.alloc(1024);
  contents.write('MZ', 0, 'ascii');
  contents.writeUInt32LE(0x80, 0x3c);
  contents.writeUInt32LE(0x00004550, 0x80);
  contents.writeUInt16LE(0x8664, 0x84);
  contents.writeUInt16LE(1, 0x86);
  contents.writeUInt16LE(0x00f0, 0x94);
  contents.writeUInt16LE(0x0022, 0x96);
  contents.writeUInt16LE(0x020b, 0x98);
  contents.writeUInt32LE(0x1000, 0xb8);
  contents.writeUInt32LE(0x0200, 0xbc);
  contents.writeUInt32LE(0x2000, 0xd0);
  contents.writeUInt32LE(0x0200, 0xd4);
  contents.write('.text\0\0\0', 0x188, 'binary');
  contents.writeUInt32LE(1, 0x190);
  contents.writeUInt32LE(0x1000, 0x194);
  contents.writeUInt32LE(0x0200, 0x198);
  contents.writeUInt32LE(0x0200, 0x19c);
  contents.writeUInt32LE(0x60000020, 0x1ac);
  contents[0x200] = 0xc3;
  return contents;
}

function makeMinimalPe32(): Buffer {
  const contents = makeMinimalPe();
  const section = Buffer.from(contents.subarray(0x188, 0x1b0));
  contents.fill(0, 0x178, 0x1b0);
  section.copy(contents, 0x178);
  contents.writeUInt16LE(0x014c, 0x84);
  contents.writeUInt16LE(0x00e0, 0x94);
  contents.writeUInt16LE(0x010b, 0x98);
  return contents;
}

type ZipEntry = { name: string; contents: string };

function makeStoredZip(entries: ReadonlyArray<ZipEntry>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let localOffset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const contents = Buffer.from(entry.contents, 'utf8');
    const checksum = crc32(contents);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(contents.byteLength, 18);
    local.writeUInt32LE(contents.byteLength, 22);
    local.writeUInt16LE(name.byteLength, 26);
    locals.push(local, name, contents);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(contents.byteLength, 20);
    central.writeUInt32LE(contents.byteLength, 24);
    central.writeUInt16LE(name.byteLength, 28);
    central.writeUInt32LE(localOffset, 42);
    centrals.push(central, name);
    localOffset += local.byteLength + name.byteLength + contents.byteLength;
  }
  const centralDirectory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.byteLength, 12);
  end.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...locals, centralDirectory, end]);
}

const manifest = (version = '1.0.0', name = 'fixture') => ({
  name: 'manifest.json',
  contents: JSON.stringify({ manifest_version: 3, name, version }),
});

function centralOffset(zip: Buffer): number {
  return zip.readUInt32LE(zip.byteLength - 22 + 16);
}

function centralRecords(zip: Buffer): number[] {
  const records: number[] = [];
  let cursor = centralOffset(zip);
  const end = zip.byteLength - 22;
  while (cursor < end) {
    records.push(cursor);
    cursor += 46 + zip.readUInt16LE(cursor + 28) +
      zip.readUInt16LE(cursor + 30) + zip.readUInt16LE(cursor + 32);
  }
  return records;
}

describe('acceptance artifact structural validation', () => {
  let root: string;
  let installerPath: string;
  let extensionPath: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'boss-artifact-'));
    installerPath = join(root, 'BossAutoApply-Setup.exe');
    extensionPath = join(root, 'boss-auto-extension.zip');
    writeFileSync(installerPath, makeMinimalPe());
    writeFileSync(extensionPath, makeStoredZip([manifest()]));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('rejects a hidden local ZIP entry omitted from the central directory', () => {
    const zip = makeStoredZip([manifest(), { name: 'hidden.js', contents: 'hidden' }]);
    const central = centralOffset(zip);
    const firstCentralSize = 46 + Buffer.byteLength('manifest.json');
    const centralSize = zip.readUInt32LE(zip.byteLength - 22 + 12);
    const hiddenCentralSize = centralSize - firstCentralSize;
    const hidden = Buffer.concat([
      zip.subarray(0, central + firstCentralSize),
      zip.subarray(central + firstCentralSize + hiddenCentralSize),
    ]);
    const end = hidden.byteLength - 22;
    hidden.writeUInt16LE(1, end + 8);
    hidden.writeUInt16LE(1, end + 10);
    hidden.writeUInt32LE(firstCentralSize, end + 12);
    writeFileSync(extensionPath, hidden);

    expect(() => readVerifiedArtifact(extensionPath, 'EDGE_EXTENSION'))
      .toThrow(/ZIP|local|central|coverage/iu);
  });

  it('rejects an arbitrary gap between local data and the central directory', () => {
    const zip = makeStoredZip([manifest()]);
    const central = centralOffset(zip);
    const gap = Buffer.concat([zip.subarray(0, central), Buffer.from([0]), zip.subarray(central)]);
    gap.writeUInt32LE(central + 1, gap.byteLength - 22 + 16);
    writeFileSync(extensionPath, gap);

    expect(() => readVerifiedArtifact(extensionPath, 'EDGE_EXTENSION'))
      .toThrow(/ZIP|gap|coverage|boundary/iu);
  });

  it('rejects overlapping local entry ranges even when every central entry is readable', () => {
    const zip = makeStoredZip([
      { name: 'carrier.bin', contents: 'x' },
      manifest(),
    ]);
    const central = centralOffset(zip);
    const records = centralRecords(zip);
    const carrierData = 30 + Buffer.byteLength('carrier.bin');
    const overlappingSize = central - carrierData;
    const checksum = crc32(zip.subarray(carrierData, central));
    zip.writeUInt32LE(checksum, 14);
    zip.writeUInt32LE(overlappingSize, 18);
    zip.writeUInt32LE(overlappingSize, 22);
    zip.writeUInt32LE(checksum, records[0]! + 16);
    zip.writeUInt32LE(overlappingSize, records[0]! + 20);
    zip.writeUInt32LE(overlappingSize, records[0]! + 24);
    writeFileSync(extensionPath, zip);

    expect(() => readVerifiedArtifact(extensionPath, 'EDGE_EXTENSION'))
      .toThrow(/ZIP|overlap|coverage|boundary/iu);
  });

  it('rejects a central entry that claims a nonzero starting disk in a single-disk ZIP', () => {
    const zip = makeStoredZip([manifest()]);
    zip.writeUInt16LE(1, centralOffset(zip) + 34);
    writeFileSync(extensionPath, zip);

    expect(() => readVerifiedArtifact(extensionPath, 'EDGE_EXTENSION'))
      .toThrow(/ZIP|disk|central/iu);
  });

  it.each([
    ['case-insensitive duplicate', [manifest(), { name: 'MANIFEST.JSON', contents: '{}' }]],
    ['generic case-insensitive duplicate', [manifest(), { name: 'A.js', contents: 'a' }, { name: 'a.JS', contents: 'b' }]],
    ['trailing dot', [manifest(), { name: 'worker.js.', contents: 'x' }]],
    ['trailing space', [manifest(), { name: 'worker.js ', contents: 'x' }]],
    ['alternate data stream', [manifest(), { name: 'worker.js:payload', contents: 'x' }]],
    ['control character', [manifest(), { name: 'worker\u0001.js', contents: 'x' }]],
    ['empty segment', [manifest(), { name: 'dir//worker.js', contents: 'x' }]],
    ['dot segment', [manifest(), { name: 'dir/./worker.js', contents: 'x' }]],
    ['DOS device with extension', [manifest(), { name: 'CON.txt', contents: 'x' }]],
    ['numbered DOS device', [manifest(), { name: 'dir/LPT9.js', contents: 'x' }]],
  ] as const)('rejects Windows-unsafe ZIP path: %s', (_name, entries) => {
    writeFileSync(extensionPath, makeStoredZip(entries));

    expect(() => readVerifiedArtifact(extensionPath, 'EDGE_EXTENSION'))
      .toThrow(/ZIP|path|duplicate|unsafe/iu);
  });

  it.each([
    '',
    '1.2.3.4.5',
    '1.a',
    '65536',
    '01',
    '1.-1',
  ])('rejects an invalid Edge manifest version: %j', (version) => {
    writeFileSync(extensionPath, makeStoredZip([manifest(version)]));

    expect(() => readVerifiedArtifact(extensionPath, 'EDGE_EXTENSION'))
      .toThrow(/manifest|version|metadata/iu);
  });

  it('rejects an overlong manifest name', () => {
    writeFileSync(extensionPath, makeStoredZip([manifest('1', 'x'.repeat(76))]));

    expect(() => readVerifiedArtifact(extensionPath, 'EDGE_EXTENSION'))
      .toThrow(/manifest|name|metadata/iu);
  });

  it.each(['0', '65535.65535.65535.65535'])(
    'accepts a boundary-valid Edge manifest version: %s',
    (version) => {
      writeFileSync(extensionPath, makeStoredZip([manifest(version)]));

      expect(readVerifiedArtifact(extensionPath, 'EDGE_EXTENSION').sizeBytes).toBeGreaterThan(0);
    },
  );

  it.each([
    ['undersized PE32+ optional header', (pe: Buffer) => pe.writeUInt16LE(0x0060, 0x94)],
    ['non-power-of-two FileAlignment', (pe: Buffer) => pe.writeUInt32LE(0x0300, 0xbc)],
    ['SectionAlignment below FileAlignment', (pe: Buffer) => pe.writeUInt32LE(0x0100, 0xb8)],
    ['section table beyond SizeOfHeaders', (pe: Buffer) => pe.writeUInt32LE(0x0190, 0xd4)],
    ['misaligned SizeOfHeaders', (pe: Buffer) => pe.writeUInt32LE(0x0201, 0xd4)],
    ['section beyond SizeOfImage', (pe: Buffer) => pe.writeUInt32LE(0x1000, 0xd0)],
    ['virtual-address overflow', (pe: Buffer) => {
      pe.writeUInt32LE(0xffffffff, 0xd0);
      pe.writeUInt32LE(0x00000100, 0x190);
      pe.writeUInt32LE(0xfffffff0, 0x194);
    }],
  ] as const)('rejects invalid PE layout: %s', (_name, mutate) => {
    const pe = makeMinimalPe();
    mutate(pe);
    writeFileSync(installerPath, pe);

    expect(() => readVerifiedArtifact(installerPath, 'WINDOWS_INSTALLER'))
      .toThrow(/PE|alignment|header|image|section/iu);
  });

  it('accepts a minimally valid PE32 image with a 0xE0 optional header', () => {
    const pe = makeMinimalPe32();
    writeFileSync(installerPath, pe);

    expect(readVerifiedArtifact(installerPath, 'WINDOWS_INSTALLER').sha256)
      .toBe(createHash('sha256').update(pe).digest('hex'));
  });

  it('rejects overlapping aligned PE virtual ranges when raw ranges do not overlap', () => {
    const pe = Buffer.alloc(0x0600);
    makeMinimalPe().copy(pe);
    pe.writeUInt16LE(2, 0x86);
    pe.writeUInt32LE(0x3000, 0xd0);
    pe.write('.data\0\0\0', 0x1b0, 'binary');
    pe.writeUInt32LE(0x0100, 0x1b8);
    pe.writeUInt32LE(0x1000, 0x1bc);
    pe.writeUInt32LE(0x0200, 0x1c0);
    pe.writeUInt32LE(0x0400, 0x1c4);
    pe.writeUInt32LE(0xc0000040, 0x1d4);
    writeFileSync(installerPath, pe);

    expect(() => readVerifiedArtifact(installerPath, 'WINDOWS_INSTALLER'))
      .toThrow(/PE|virtual|overlap|section/iu);
  });

  it('rejects a PE section whose virtual range overlaps the mapped headers', () => {
    const pe = makeMinimalPe();
    pe.writeUInt32LE(0, 0x194);
    writeFileSync(installerPath, pe);

    expect(() => readVerifiedArtifact(installerPath, 'WINDOWS_INSTALLER'))
      .toThrow(/PE|virtual|header|section/iu);
  });

  it('rejects disjoint PE virtual ranges listed in descending RVA order', () => {
    const pe = Buffer.alloc(0x0600);
    makeMinimalPe().copy(pe);
    pe.writeUInt16LE(2, 0x86);
    pe.writeUInt32LE(0x3000, 0xd0);
    pe.writeUInt32LE(0x2000, 0x194);
    pe.write('.data\0\0\0', 0x1b0, 'binary');
    pe.writeUInt32LE(0x0100, 0x1b8);
    pe.writeUInt32LE(0x1000, 0x1bc);
    pe.writeUInt32LE(0x0200, 0x1c0);
    pe.writeUInt32LE(0x0400, 0x1c4);
    pe.writeUInt32LE(0xc0000040, 0x1d4);
    writeFileSync(installerPath, pe);

    expect(() => readVerifiedArtifact(installerPath, 'WINDOWS_INSTALLER'))
      .toThrow(/PE|virtual|order|RVA|section/iu);
  });

  it('rejects an empty PE section whose RVA descends into the header range', () => {
    const pe = makeMinimalPe();
    pe.writeUInt16LE(2, 0x86);
    pe.write('.empty\0\0', 0x1b0, 'binary');
    pe.writeUInt32LE(0, 0x1b8);
    pe.writeUInt32LE(0, 0x1bc);
    pe.writeUInt32LE(0, 0x1c0);
    pe.writeUInt32LE(0, 0x1c4);
    writeFileSync(installerPath, pe);

    expect(() => readVerifiedArtifact(installerPath, 'WINDOWS_INSTALLER'))
      .toThrow(/PE|virtual|header|order|RVA|section/iu);
  });

  it('rejects a PE32 image with an optional header smaller than 0xE0', () => {
    const pe = makeMinimalPe32();
    pe.writeUInt16LE(0x00d0, 0x94);
    writeFileSync(installerPath, pe);

    expect(() => readVerifiedArtifact(installerPath, 'WINDOWS_INSTALLER'))
      .toThrow(/PE|optional|header/iu);
  });

  it('rejects an oversized installer from stat before opening or reading it', () => {
    let opens = 0;
    let reads = 0;

    expect(() => readVerifiedArtifact(installerPath, 'WINDOWS_INSTALLER', {
      statSize: () => 512 * 1024 * 1024 + 1,
      openFile: () => { opens += 1; return 1; },
      readInto: () => { reads += 1; return 0; },
    })).toThrow(/size|limit|large/iu);
    expect(opens).toBe(0);
    expect(reads).toBe(0);
  });

  it('rejects an oversized extension from stat before whole-file reading', () => {
    let wholeFileReads = 0;

    expect(() => readVerifiedArtifact(extensionPath, 'EDGE_EXTENSION', {
      statSize: () => 64 * 1024 * 1024 + 1,
      readWholeFile: () => { wholeFileReads += 1; return Buffer.alloc(0); },
    })).toThrow(/size|limit|large/iu);
    expect(wholeFileReads).toBe(0);
  });

  it('hashes an installer with fixed-size chunks and never uses whole-file reading', () => {
    const pe = Buffer.alloc(2 * 1024 * 1024 + 123);
    makeMinimalPe().copy(pe);
    writeFileSync(installerPath, pe);
    const reads: Array<{ position: number; length: number }> = [];
    let closes = 0;

    const result = readVerifiedArtifact(installerPath, 'WINDOWS_INSTALLER', {
      statSize: () => pe.byteLength,
      openFile: () => 7,
      readInto: (_fd, target, position) => {
        reads.push({ position, length: target.byteLength });
        if (position >= pe.byteLength) return 0;
        return pe.copy(target, 0, position, Math.min(position + target.byteLength, pe.byteLength));
      },
      closeFile: () => { closes += 1; },
      readWholeFile: () => { throw new Error('installer must not use whole-file reads'); },
    });

    expect(result).toEqual({
      sha256: createHash('sha256').update(pe).digest('hex'),
      sizeBytes: pe.byteLength,
    });
    expect(reads.some((read) => read.position === 1024 * 1024)).toBe(true);
    expect(reads.some((read) => read.position === 2 * 1024 * 1024)).toBe(true);
    expect(Math.max(...reads.map((read) => read.length))).toBeLessThanOrEqual(1024 * 1024);
    expect(closes).toBe(1);
  });
});
