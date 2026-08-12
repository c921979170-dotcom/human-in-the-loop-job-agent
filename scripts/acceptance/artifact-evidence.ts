import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { inflateRawSync } from 'node:zlib';

export type AcceptanceArtifactKind = 'WINDOWS_INSTALLER' | 'EDGE_EXTENSION';

type ArtifactDependencies = {
  statSize?: (path: string) => number;
  openFile?: (path: string) => number;
  readInto?: (descriptor: number, target: Buffer, position: number) => number;
  closeFile?: (descriptor: number) => void;
  readWholeFile?: (path: string) => Buffer;
};

type PeReader = (position: number, length: number) => Buffer;

type ZipEntry = {
  flags: number;
  method: number;
  expectedCrc: number;
  compressedSize: number;
  size: number;
  nameBytes: Buffer;
  name: string;
  localOffset: number;
};

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const DATA_DESCRIPTOR = 0x08074b50;
const INSTALLER_LIMIT = 512 * 1024 * 1024;
const EXTENSION_LIMIT = 64 * 1024 * 1024;
const HASH_CHUNK_SIZE = 1024 * 1024;
const MAX_PE_SECTIONS = 96;

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function isPowerOfTwo(value: number): boolean {
  return Number.isInteger(value) && value > 0 && Number.isInteger(Math.log2(value));
}

function addU32(left: number, right: number, label: string): number {
  const result = left + right;
  if (!Number.isSafeInteger(result) || result > 0xffffffff) {
    throw new Error(`${label} overflows the PE address range`);
  }
  return result;
}

function assertPe(fileSize: number, read: PeReader): void {
  if (fileSize < 64) throw new Error('invalid Windows PE artifact');
  const dos = read(0, 64);
  if (dos.toString('ascii', 0, 2) !== 'MZ') throw new Error('invalid Windows PE artifact');
  const peOffset = dos.readUInt32LE(0x3c);
  if (peOffset < 0x40 || peOffset + 24 > fileSize) throw new Error('invalid PE header');

  const signatureAndCoff = read(peOffset, 24);
  if (signatureAndCoff.readUInt32LE(0) !== 0x00004550) throw new Error('invalid PE header');
  const machine = signatureAndCoff.readUInt16LE(4);
  const sectionCount = signatureAndCoff.readUInt16LE(6);
  const optionalSize = signatureAndCoff.readUInt16LE(20);
  const characteristics = signatureAndCoff.readUInt16LE(22);
  if (sectionCount === 0 || sectionCount > MAX_PE_SECTIONS || (characteristics & 2) === 0) {
    throw new Error('invalid PE layout');
  }
  const sectionBytes = sectionCount * 40;
  const sectionTableEnd = peOffset + 24 + optionalSize + sectionBytes;
  if (!Number.isSafeInteger(sectionTableEnd) || sectionTableEnd > fileSize) {
    throw new Error('PE section table is out of range');
  }

  const optionalAndSections = read(peOffset + 24, optionalSize + sectionBytes);
  if (optionalSize < 2) throw new Error('PE optional header is too small');
  const optional = optionalAndSections.subarray(0, optionalSize);
  const magic = optional.readUInt16LE(0);
  const pe32 = magic === 0x010b;
  const pe32Plus = magic === 0x020b;
  if ((!pe32 && !pe32Plus) || (machine === 0x014c) !== pe32 ||
    ((machine === 0x8664 || machine === 0xaa64) !== pe32Plus) ||
    ![0x014c, 0x8664, 0xaa64].includes(machine)) {
    throw new Error('PE machine/optional magic mismatch');
  }
  const minimumOptionalSize = pe32 ? 0x00e0 : 0x00f0;
  if (optionalSize < minimumOptionalSize) throw new Error('PE optional header is too small');

  const sectionAlignment = optional.readUInt32LE(32);
  const fileAlignment = optional.readUInt32LE(36);
  const sizeOfImage = optional.readUInt32LE(56);
  const sizeOfHeaders = optional.readUInt32LE(60);
  if (!isPowerOfTwo(fileAlignment) || fileAlignment < 0x0200 || fileAlignment > 0x10000 ||
    !isPowerOfTwo(sectionAlignment) || sectionAlignment < fileAlignment ||
    (sectionAlignment < 0x1000 && sectionAlignment !== fileAlignment)) {
    throw new Error('PE section/file alignment is invalid');
  }
  if (sizeOfHeaders < sectionTableEnd || sizeOfHeaders > fileSize ||
    sizeOfHeaders % fileAlignment !== 0) {
    throw new Error('PE headers are out of range or misaligned');
  }
  if (sizeOfImage < sizeOfHeaders || sizeOfImage % sectionAlignment !== 0) {
    throw new Error('PE image size is invalid');
  }

  const rawRanges: Array<{ start: number; end: number }> = [];
  const virtualRanges: Array<{ start: number; end: number }> = [];
  let previousVirtualAddress: number | null = null;
  for (let index = 0; index < sectionCount; index += 1) {
    const section = optionalSize + index * 40;
    const virtualSize = optionalAndSections.readUInt32LE(section + 8);
    const virtualAddress = optionalAndSections.readUInt32LE(section + 12);
    const rawSize = optionalAndSections.readUInt32LE(section + 16);
    const rawOffset = optionalAndSections.readUInt32LE(section + 20);
    if (rawSize > 0) {
      const rawEnd = addU32(rawOffset, rawSize, 'PE section raw range');
      if (rawOffset < sizeOfHeaders || rawOffset % fileAlignment !== 0 ||
        rawSize % fileAlignment !== 0 || rawEnd > fileSize) {
        throw new Error('PE section raw range is invalid');
      }
      rawRanges.push({ start: rawOffset, end: rawEnd });
    }
    const mappedSize = Math.max(virtualSize, rawSize);
    if (virtualAddress < sizeOfHeaders || virtualAddress % sectionAlignment !== 0 ||
      virtualAddress >= sizeOfImage) {
      throw new Error('PE section virtual address is invalid');
    }
    if (previousVirtualAddress !== null && virtualAddress <= previousVirtualAddress) {
      throw new Error('PE section virtual addresses are not strictly increasing');
    }
    previousVirtualAddress = virtualAddress;
    if (mappedSize > 0) {
      const virtualEnd = addU32(virtualAddress, mappedSize, 'PE section virtual range');
      if (virtualEnd > sizeOfImage) {
        throw new Error('PE section virtual range is invalid');
      }
      virtualRanges.push({ start: virtualAddress, end: virtualEnd });
    }
  }
  rawRanges.sort((left, right) => left.start - right.start);
  for (let index = 1; index < rawRanges.length; index += 1) {
    if (rawRanges[index]!.start < rawRanges[index - 1]!.end) {
      throw new Error('PE section raw ranges overlap');
    }
  }
  virtualRanges.sort((left, right) => left.start - right.start);
  for (let index = 1; index < virtualRanges.length; index += 1) {
    if (virtualRanges[index]!.start < virtualRanges[index - 1]!.end) {
      throw new Error('PE section virtual ranges overlap');
    }
  }
}

function findEnd(data: Buffer): number {
  for (let at = data.length - 22; at >= Math.max(0, data.length - 65_557); at -= 1) {
    if (data.readUInt32LE(at) === END && at + 22 + data.readUInt16LE(at + 20) === data.length) {
      return at;
    }
  }
  throw new Error('ZIP central directory is unreadable');
}

function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const codePoint = character.codePointAt(0)!;
    return codePoint <= 0x1f || codePoint === 0x7f;
  });
}

function normalizedWindowsPath(nameBytes: Buffer): { name: string; key: string } {
  const name = nameBytes.toString('utf8');
  if (!Buffer.from(name, 'utf8').equals(nameBytes) || name === '' || name.startsWith('/') ||
    name.includes('\\') || name.includes(':') || hasControlCharacter(name)) {
    throw new Error('unsafe ZIP path');
  }
  const segments = name.split('/');
  const dosDevice = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu;
  for (const segment of segments) {
    const base = segment.split('.', 1)[0]!;
    if (segment === '' || segment === '.' || segment === '..' || /[. ]$/u.test(segment) ||
      dosDevice.test(base)) {
      throw new Error('unsafe ZIP path');
    }
  }
  return { name, key: name.normalize('NFC').toLowerCase() };
}

function inflateEntry(data: Buffer, entry: ZipEntry, boundary: number): Buffer {
  const local = entry.localOffset;
  if (local < 0 || local + 30 > boundary || data.readUInt32LE(local) !== LOCAL) {
    throw new Error('invalid ZIP local entry');
  }
  const nameLength = data.readUInt16LE(local + 26);
  const extraLength = data.readUInt16LE(local + 28);
  const nameEnd = local + 30 + nameLength;
  const start = nameEnd + extraLength;
  if (nameEnd > boundary || start > boundary) throw new Error('ZIP local entry bounds invalid');
  const localName = data.subarray(local + 30, nameEnd);
  const descriptor = (entry.flags & 8) !== 0;
  if (!localName.equals(entry.nameBytes) || data.readUInt16LE(local + 6) !== entry.flags ||
    data.readUInt16LE(local + 8) !== entry.method ||
    (!descriptor && (data.readUInt32LE(local + 14) !== entry.expectedCrc ||
      data.readUInt32LE(local + 18) !== entry.compressedSize ||
      data.readUInt32LE(local + 22) !== entry.size)) ||
    (descriptor && (data.readUInt32LE(local + 14) !== 0 ||
      data.readUInt32LE(local + 18) !== 0 || data.readUInt32LE(local + 22) !== 0))) {
    throw new Error('ZIP central/local metadata mismatch');
  }
  const compressedEnd = start + entry.compressedSize;
  if (!Number.isSafeInteger(compressedEnd) || compressedEnd > boundary) {
    throw new Error('ZIP entry bounds invalid');
  }
  let entryEnd = compressedEnd;
  if (descriptor) {
    const hasSignature = compressedEnd + 4 <= boundary &&
      data.readUInt32LE(compressedEnd) === DATA_DESCRIPTOR;
    const descriptorAt = compressedEnd + (hasSignature ? 4 : 0);
    entryEnd = descriptorAt + 12;
    if (entryEnd > boundary || data.readUInt32LE(descriptorAt) !== entry.expectedCrc ||
      data.readUInt32LE(descriptorAt + 4) !== entry.compressedSize ||
      data.readUInt32LE(descriptorAt + 8) !== entry.size) {
      throw new Error('ZIP data descriptor mismatch');
    }
  }
  if (entryEnd !== boundary) throw new Error('ZIP local-entry coverage has a gap or overlap');

  const compressed = data.subarray(start, compressedEnd);
  let output: Buffer;
  try {
    if (entry.method === 0) output = compressed;
    else if (entry.method === 8) {
      output = inflateRawSync(compressed, { maxOutputLength: EXTENSION_LIMIT });
    } else throw new Error('unsupported method');
  } catch {
    throw new Error('ZIP entry cannot be safely decompressed');
  }
  if (output.length !== entry.size || crc32(output) !== entry.expectedCrc) {
    throw new Error('ZIP entry CRC or size mismatch');
  }
  return output;
}

function validManifestVersion(value: string): boolean {
  const segments = value.split('.');
  return segments.length >= 1 && segments.length <= 4 && segments.every(
    (segment) => /^(?:0|[1-9][0-9]*)$/u.test(segment) && Number(segment) <= 65535,
  );
}

function assertManifest(manifest: Buffer): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifest.toString('utf8')) as unknown;
  } catch {
    throw new Error('manifest.json is invalid');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed) ||
    !('manifest_version' in parsed) || parsed.manifest_version !== 3 ||
    !('name' in parsed) || typeof parsed.name !== 'string' ||
    parsed.name.trim() === '' || parsed.name.length > 75 ||
    hasControlCharacter(parsed.name) ||
    !('version' in parsed) || typeof parsed.version !== 'string' ||
    !validManifestVersion(parsed.version)) {
    throw new Error('manifest.json metadata is invalid');
  }
}

function assertZip(data: Buffer): void {
  if (data.length < 22 || data.readUInt32LE(0) !== LOCAL) throw new Error('invalid ZIP artifact');
  const end = findEnd(data);
  const entryCount = data.readUInt16LE(end + 10);
  const centralSize = data.readUInt32LE(end + 12);
  const centralOffset = data.readUInt32LE(end + 16);
  if (data.readUInt16LE(end + 4) !== 0 || data.readUInt16LE(end + 6) !== 0 ||
    data.readUInt16LE(end + 8) !== entryCount || entryCount === 0 || entryCount > 4096 ||
    centralOffset + centralSize !== end) {
    throw new Error('invalid ZIP central directory');
  }

  const names = new Set<string>();
  const localOffsets = new Set<number>();
  const entries: ZipEntry[] = [];
  let expanded = 0;
  let cursor = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > end || data.readUInt32LE(cursor) !== CENTRAL) {
      throw new Error('invalid ZIP central entry');
    }
    const flags = data.readUInt16LE(cursor + 8);
    const method = data.readUInt16LE(cursor + 10);
    const expectedCrc = data.readUInt32LE(cursor + 16);
    const compressedSize = data.readUInt32LE(cursor + 20);
    const size = data.readUInt32LE(cursor + 24);
    const nameLength = data.readUInt16LE(cursor + 28);
    const extraLength = data.readUInt16LE(cursor + 30);
    const commentLength = data.readUInt16LE(cursor + 32);
    const diskNumberStart = data.readUInt16LE(cursor + 34);
    const external = data.readUInt32LE(cursor + 38);
    const localOffset = data.readUInt32LE(cursor + 42);
    const recordEnd = cursor + 46 + nameLength + extraLength + commentLength;
    if (recordEnd > end || diskNumberStart !== 0 ||
      (flags & ~0x0808) !== 0 || (method !== 0 && method !== 8)) {
      throw new Error('invalid ZIP central entry');
    }
    const nameBytes = data.subarray(cursor + 46, cursor + 46 + nameLength);
    const { name, key } = normalizedWindowsPath(nameBytes);
    if (names.has(key) || localOffsets.has(localOffset) ||
      ((data.readUInt16LE(cursor + 4) >>> 8) === 3 &&
        ((external >>> 16) & 0xf000) === 0xa000)) {
      throw new Error('unsafe or duplicate ZIP path/local entry');
    }
    names.add(key);
    localOffsets.add(localOffset);
    expanded += size;
    if (expanded > EXTENSION_LIMIT) throw new Error('ZIP expanded size limit exceeded');
    entries.push({
      flags, method, expectedCrc, compressedSize, size, nameBytes, name, localOffset,
    });
    cursor = recordEnd;
  }
  if (cursor !== end) throw new Error('invalid ZIP central directory coverage');

  const localOrder = [...entries].sort((left, right) => left.localOffset - right.localOffset);
  if (localOrder[0]?.localOffset !== 0) throw new Error('ZIP local entries do not start at zero');
  let manifest: Buffer | null = null;
  for (let index = 0; index < localOrder.length; index += 1) {
    const entry = localOrder[index]!;
    const boundary = localOrder[index + 1]?.localOffset ?? centralOffset;
    if (entry.localOffset >= boundary || boundary > centralOffset) {
      throw new Error('ZIP local entry ranges overlap');
    }
    const output = inflateEntry(data, entry, boundary);
    if (entry.name === 'manifest.json') {
      if (manifest !== null) throw new Error('duplicate manifest.json');
      manifest = output;
    }
  }
  if (manifest === null) throw new Error('ZIP requires one root manifest.json');
  assertManifest(manifest);
}

function fillExact(
  descriptor: number,
  target: Buffer,
  position: number,
  readInto: NonNullable<ArtifactDependencies['readInto']>,
): void {
  let filled = 0;
  while (filled < target.byteLength) {
    const count = readInto(descriptor, target.subarray(filled), position + filled);
    if (!Number.isInteger(count) || count <= 0 || count > target.byteLength - filled) {
      throw new Error('artifact changed while reading');
    }
    filled += count;
  }
}

function inspectAndHashInstaller(
  path: string,
  size: number,
  dependencies: ArtifactDependencies,
): string {
  const openFile = dependencies.openFile ?? ((target: string) => openSync(target, 'r'));
  const readInto = dependencies.readInto ?? ((descriptor: number, target: Buffer, position: number) =>
    readSync(descriptor, target, 0, target.byteLength, position));
  const closeFile = dependencies.closeFile ?? closeSync;
  const descriptor = openFile(path);
  try {
    const read: PeReader = (position, length) => {
      if (!Number.isSafeInteger(position) || !Number.isSafeInteger(length) ||
        position < 0 || length < 0 || position + length > size) {
        throw new Error('PE header range is invalid');
      }
      const result = Buffer.allocUnsafe(length);
      fillExact(descriptor, result, position, readInto);
      return result;
    };
    assertPe(size, read);

    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(HASH_CHUNK_SIZE);
    for (let position = 0; position < size; position += HASH_CHUNK_SIZE) {
      const length = Math.min(HASH_CHUNK_SIZE, size - position);
      const target = chunk.subarray(0, length);
      fillExact(descriptor, target, position, readInto);
      hash.update(target);
    }
    const extra = Buffer.allocUnsafe(1);
    const extraCount = readInto(descriptor, extra, size);
    if (extraCount !== 0) throw new Error('artifact changed while reading');
    return hash.digest('hex');
  } finally {
    closeFile(descriptor);
  }
}

export function readVerifiedArtifact(
  path: string,
  kind: AcceptanceArtifactKind,
  dependencies: ArtifactDependencies = {},
) {
  const resolved = resolve(path);
  const extension = kind === 'WINDOWS_INSTALLER' ? '.exe' : '.zip';
  if (extname(resolved).toLowerCase() !== extension) throw new Error(`artifact must use ${extension}`);
  const size = (dependencies.statSize ?? ((target: string) => statSync(target).size))(resolved);
  const limit = kind === 'WINDOWS_INSTALLER' ? INSTALLER_LIMIT : EXTENSION_LIMIT;
  if (!Number.isSafeInteger(size) || size <= 0 || size > limit) {
    throw new Error('artifact size exceeds safety limit');
  }
  if (kind === 'WINDOWS_INSTALLER') {
    return {
      sha256: inspectAndHashInstaller(resolved, size, dependencies),
      sizeBytes: size,
    } as const;
  }

  const data = (dependencies.readWholeFile ?? readFileSync)(resolved);
  if (data.length !== size) throw new Error('artifact changed while reading');
  assertZip(data);
  return {
    sha256: createHash('sha256').update(data).digest('hex'),
    sizeBytes: size,
  } as const;
}
