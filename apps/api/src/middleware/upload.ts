import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import multer from 'multer';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';

const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'text/csv',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);

const MAX_XLSX_ENTRIES = 512;
const MAX_XLSX_UNCOMPRESSED_BYTES = 24 * 1024 * 1024;
const MAX_XLSX_ENTRY_BYTES = 8 * 1024 * 1024;
const MAX_XLSX_COMPRESSION_RATIO = 200;

function verifyXlsxArchive(buffer: Buffer): boolean {
  // Inspect ZIP metadata before handing an untrusted workbook to SheetJS. The
  // upload byte limit alone does not bound the expanded size of a ZIP archive.
  if (buffer.length < 22 || buffer.readUInt32LE(0) !== 0x04034b50) return false;
  const minEocdOffset = Math.max(0, buffer.length - 22 - 0xffff);
  let eocdOffset = -1;
  for (let offset = buffer.length - 22; offset >= minEocdOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) {
      const commentLength = buffer.readUInt16LE(offset + 20);
      if (offset + 22 + commentLength === buffer.length) {
        eocdOffset = offset;
        break;
      }
    }
  }
  if (eocdOffset < 0) return false;

  const diskNumber = buffer.readUInt16LE(eocdOffset + 4);
  const centralDirectoryDisk = buffer.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = buffer.readUInt16LE(eocdOffset + 8);
  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  const centralDirectorySize = buffer.readUInt32LE(eocdOffset + 12);
  const centralDirectoryOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (
    diskNumber !== 0 || centralDirectoryDisk !== 0 || entriesOnDisk !== entryCount ||
    entryCount === 0 || entryCount > MAX_XLSX_ENTRIES || entryCount === 0xffff ||
    centralDirectorySize === 0xffffffff || centralDirectoryOffset === 0xffffffff ||
    centralDirectoryOffset + centralDirectorySize > eocdOffset
  ) return false;

  let offset = centralDirectoryOffset;
  let totalUncompressedBytes = 0;
  const names = new Set<string>();
  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > centralDirectoryOffset + centralDirectorySize || buffer.readUInt32LE(offset) !== 0x02014b50) {
      return false;
    }
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const diskStart = buffer.readUInt16LE(offset + 34);
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);
    const entryEnd = offset + 46 + nameLength + extraLength + commentLength;
    if (
      entryEnd > centralDirectoryOffset + centralDirectorySize || diskStart !== 0 ||
      (flags & 0x0001) !== 0 || (method !== 0 && method !== 8) ||
      compressedSize === 0xffffffff || uncompressedSize === 0xffffffff ||
      uncompressedSize > MAX_XLSX_ENTRY_BYTES ||
      (compressedSize === 0 ? uncompressedSize !== 0 : uncompressedSize / compressedSize > MAX_XLSX_COMPRESSION_RATIO)
    ) return false;
    totalUncompressedBytes += uncompressedSize;
    if (totalUncompressedBytes > MAX_XLSX_UNCOMPRESSED_BYTES) return false;

    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    if (!name || name.startsWith('/') || name.includes('\\') || name.split('/').includes('..')) return false;
    names.add(name);

    if (localHeaderOffset + 30 > centralDirectoryOffset || buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      return false;
    }
    const localFlags = buffer.readUInt16LE(localHeaderOffset + 6);
    const localMethod = buffer.readUInt16LE(localHeaderOffset + 8);
    const localNameLength = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localHeaderOffset + 28);
    const localName = buffer.subarray(localHeaderOffset + 30, localHeaderOffset + 30 + localNameLength).toString('utf8');
    const dataEnd = localHeaderOffset + 30 + localNameLength + localExtraLength + compressedSize;
    if (
      localFlags !== flags || localMethod !== method || localName !== name ||
      dataEnd > centralDirectoryOffset
    ) return false;
    offset = entryEnd;
  }
  if (offset !== centralDirectoryOffset + centralDirectorySize) return false;
  return names.has('[Content_Types].xml') && names.has('xl/workbook.xml')
    && [...names].some((name) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(name));
}

function verifyCsvText(buffer: Buffer): boolean {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    return !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(text);
  } catch {
    return false;
  }
}

export function verifyMagicBytes(buffer: Buffer, mimeType: string): boolean {
  if (buffer.length < 4) return false;

  if (mimeType === 'application/pdf') {
    return buffer.subarray(0, 4).toString('ascii') === '%PDF';
  }
  if (mimeType === 'image/png') {
    return (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47
    );
  }
  if (mimeType === 'image/jpeg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (
    mimeType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  ) {
    return verifyXlsxArchive(buffer);
  }
  if (mimeType === 'text/csv' || mimeType === 'application/vnd.ms-excel') {
    return verifyCsvText(buffer);
  }
  return false;
}

export const memoryUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: env.maxUploadMb * 1024 * 1024,
    files: 1,
  },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_MIME_TYPES.has(file.mimetype)) {
      cb(new AppError(400, 'UNSUPPORTED_FILE_TYPE', `File type ${file.mimetype} is not allowed.`));
      return;
    }
    cb(null, true);
  },
});

export function persistVerifiedUpload(
  file: Express.Multer.File,
  subfolder: string,
): { storedName: string; storagePath: string } {
  if (!verifyMagicBytes(file.buffer, file.mimetype)) {
    throw new AppError(400, 'INVALID_FILE_SIGNATURE', 'Uploaded file content does not match its declared type.');
  }

  const ext = path.extname(file.originalname).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 12) || '.bin';
  const storedName = `${crypto.randomUUID()}${ext}`;
  const baseDir = process.env.NETLIFY ? '/tmp/yrc-uploads' : env.uploadDir;
  const targetDir = path.join(baseDir, subfolder);
  fs.mkdirSync(targetDir, { recursive: true });
  const storagePath = path.join(targetDir, storedName);
  fs.writeFileSync(storagePath, file.buffer);

  return { storedName, storagePath };
}
