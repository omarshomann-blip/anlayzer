/**
 * Zero-dependency browser & Node 22 ZIP reader for GitHub Actions Artifact archives.
 * Uses native DataView + DecompressionStream('deflate-raw').
 * Supports STORE (method 0) and DEFLATE (method 8) using the Central Directory
 * so archives written with data descriptors parse reliably.
 */

function readUint16LE(view: DataView, offset: number): number {
  return view.getUint16(offset, true);
}

function readUint32LE(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
}

async function inflateRawBytes(compressed: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('المتصفح لا يدعم DecompressionStream لفك ضغط ملفات DEFLATE.');
  }
  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);
  const ds = new DecompressionStream('deflate-raw');
  const stream = new Blob([copy]).stream().pipeThrough(ds);
  const ab = await new Response(stream).arrayBuffer();
  return new Uint8Array(ab);
}

function findEocdOffset(bytes: Uint8Array, view: DataView): number {
  const minOffset = Math.max(0, bytes.length - 65_557);
  for (let i = bytes.length - 22; i >= minOffset; i -= 1) {
    if (readUint32LE(view, i) === 0x06054b50) {
      return i;
    }
  }
  return -1;
}

export async function listZipEntryNames(zipBuffer: ArrayBuffer): Promise<string[]> {
  const bytes = new Uint8Array(zipBuffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findEocdOffset(bytes, view);
  if (eocdOffset < 0) {
    throw new Error('ملف ZIP غير صالح (لم يُعثر على سجل EOCD).');
  }
  const totalEntries = readUint16LE(view, eocdOffset + 10);
  const cdOffset = readUint32LE(view, eocdOffset + 16);
  const decoder = new TextDecoder('utf-8');
  const names: string[] = [];
  let ptr = cdOffset;
  for (let i = 0; i < totalEntries && ptr + 46 <= bytes.length; i += 1) {
    if (readUint32LE(view, ptr) !== 0x02014b50) break;
    const nameLen = readUint16LE(view, ptr + 28);
    const extraLen = readUint16LE(view, ptr + 30);
    const commentLen = readUint16LE(view, ptr + 32);
    const nameBytes = bytes.subarray(ptr + 46, ptr + 46 + nameLen);
    names.push(decoder.decode(nameBytes));
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

export async function extractTextFilesFromZip(
  zipBuffer: ArrayBuffer,
  wantedNames?: string[],
): Promise<Record<string, string>> {
  const bytes = new Uint8Array(zipBuffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findEocdOffset(bytes, view);
  if (eocdOffset < 0) {
    throw new Error('ملف ZIP غير صالح (لم يُعثر على سجل EOCD).');
  }
  const totalEntries = readUint16LE(view, eocdOffset + 10);
  const cdOffset = readUint32LE(view, eocdOffset + 16);
  const decoder = new TextDecoder('utf-8');
  const wantedSet = wantedNames && wantedNames.length > 0
    ? new Set(wantedNames.map((n) => n.toLowerCase()))
    : null;

  const out: Record<string, string> = {};
  let ptr = cdOffset;
  for (let i = 0; i < totalEntries && ptr + 46 <= bytes.length; i += 1) {
    if (readUint32LE(view, ptr) !== 0x02014b50) break;
    const method = readUint16LE(view, ptr + 10);
    const compressedSize = readUint32LE(view, ptr + 20);
    const nameLen = readUint16LE(view, ptr + 28);
    const extraLen = readUint16LE(view, ptr + 30);
    const commentLen = readUint16LE(view, ptr + 32);
    const localHeaderOffset = readUint32LE(view, ptr + 42);
    const entryName = decoder.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen));
    const baseName = entryName.split('/').pop() || entryName;
    ptr += 46 + nameLen + extraLen + commentLen;

    if (wantedSet && !wantedSet.has(entryName.toLowerCase()) && !wantedSet.has(baseName.toLowerCase())) {
      continue;
    }
    if (localHeaderOffset + 30 > bytes.length || readUint32LE(view, localHeaderOffset) !== 0x04034b50) {
      throw new Error(`تلف في ترويسة الملف داخل الأرشيف: ${entryName}`);
    }
    const localNameLen = readUint16LE(view, localHeaderOffset + 26);
    const localExtraLen = readUint16LE(view, localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > bytes.length) {
      throw new Error(`بيانات مبتورة داخل الأرشيف للملف: ${entryName}`);
    }
    const rawSlice = bytes.subarray(dataStart, dataEnd);
    let plainBytes: Uint8Array;
    if (method === 0) {
      plainBytes = rawSlice;
    } else if (method === 8) {
      plainBytes = await inflateRawBytes(rawSlice);
    } else {
      throw new Error(`طريقة ضغط غير مدعومة (${method}) للملف: ${entryName}`);
    }
    out[baseName] = decoder.decode(plainBytes);
  }
  return out;
}
