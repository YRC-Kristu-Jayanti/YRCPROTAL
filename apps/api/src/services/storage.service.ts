import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DeleteObjectCommand, GetBucketAclCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { env } from '../config/env.js';

export type StorageProvider = 'local' | 'neon';

export interface StorageService {
  readonly provider: StorageProvider;
  assertAvailable(): Promise<void>;
  put(key: string, bytes: Buffer, contentType: string, sha256: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
  getLegacy(storagePath: string): Promise<Buffer>;
  deleteLegacy(storagePath: string, allowMissing?: boolean): Promise<void>;
}

export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export class StorageObjectNotFoundError extends Error {
  constructor() {
    super('Stored file was not found.');
    this.name = 'StorageObjectNotFoundError';
  }
}

export class StorageUnavailableError extends Error {
  constructor() {
    super('Neon Object Storage is not configured for this deployment.');
    this.name = 'StorageUnavailableError';
  }
}

export function validateNeonStorageEndpoint(endpointValue: string, expectedBranchId: string): URL {
  if (!/^br-[a-z0-9-]+$/i.test(expectedBranchId)) {
    throw new Error('NEON_EXPECTED_BRANCH_ID must be a valid Neon branch ID.');
  }
  let endpoint: URL;
  try {
    endpoint = new URL(endpointValue);
  } catch {
    throw new Error('Neon Object Storage endpoint must be a valid HTTPS URL.');
  }
  if (endpoint.protocol !== 'https:') {
    throw new Error('Neon Object Storage endpoint must use HTTPS.');
  }
  if (!endpoint.hostname.startsWith(`${expectedBranchId}.storage.`)
    || !endpoint.hostname.endsWith('.aws.neon.tech')) {
    throw new Error('Neon Object Storage endpoint does not match NEON_EXPECTED_BRANCH_ID.');
  }
  return endpoint;
}

function assertSafeKey(key: string): string {
  if (!/^(?:events|certificates)\/[0-9a-f-]{36}$/i.test(key)) {
    throw new Error('Invalid storage object key.');
  }
  return key;
}

function isWithin(parent: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export class LocalFilesystemStorageService implements StorageService {
  readonly provider = 'local' as const;

  constructor(private readonly root: string) {}

  async assertAvailable(): Promise<void> {}

  async put(key: string, bytes: Buffer, _contentType: string, _sha256: string): Promise<void> {
    const safeKey = assertSafeKey(key);
    const target = path.resolve(this.root, safeKey);
    if (!isWithin(this.root, target)) throw new Error('Invalid storage object path.');
    await fs.mkdir(path.dirname(target), { recursive: true });
    try {
      await fs.writeFile(target, bytes, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Immutable object key already exists.');
      throw error;
    }
  }

  async get(key: string): Promise<Buffer> {
    try {
      return await fs.readFile(path.resolve(this.root, assertSafeKey(key)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new StorageObjectNotFoundError();
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    await fs.rm(path.resolve(this.root, assertSafeKey(key)), { force: true });
  }

  async getLegacy(storagePath: string): Promise<Buffer> {
    const candidate = this.resolveLegacy(storagePath);
    try {
      return await fs.readFile(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new StorageObjectNotFoundError();
      throw error;
    }
  }

  async deleteLegacy(storagePath: string, allowMissing = false): Promise<void> {
    try {
      await fs.rm(this.resolveLegacy(storagePath), { force: allowMissing });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new StorageObjectNotFoundError();
      throw error;
    }
  }

  private resolveLegacy(storagePath: string): string {
    if (!path.isAbsolute(storagePath)) throw new StorageObjectNotFoundError();
    const candidate = path.resolve(storagePath);
    const allowedRoots = [this.root, env.uploadDir, '/tmp/yrc-uploads'];
    if (!allowedRoots.some((root) => isWithin(root, candidate))) throw new StorageObjectNotFoundError();
    return candidate;
  }
}

export class NeonObjectStorageService implements StorageService {
  readonly provider = 'neon' as const;
  private readonly client: S3Client;
  private privateBucketCheck: Promise<void> | undefined;

  constructor(
    private readonly bucket: string,
    config: { endpoint: string; region: string; accessKeyId: string; secretAccessKey: string },
    client?: S3Client,
  ) {
    this.client = client ?? new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      forcePathStyle: true,
      credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  async assertAvailable(): Promise<void> {
    await this.assertPrivateBucket();
  }

  async put(key: string, bytes: Buffer, contentType: string, sha256: string): Promise<void> {
    await this.assertPrivateBucket();
    await this.client.send(new PutObjectCommand({
      Bucket: this.bucket,
      Key: assertSafeKey(key),
      Body: bytes,
      ContentType: contentType,
      Metadata: { sha256 },
    }));
  }

  async get(key: string): Promise<Buffer> {
    try {
      await this.assertPrivateBucket();
      const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: assertSafeKey(key) }));
      if (!result.Body) throw new StorageObjectNotFoundError();
      return Buffer.from(await result.Body.transformToByteArray());
    } catch (error) {
      if ((error as { name?: string }).name === 'NoSuchKey' || (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) {
        throw new StorageObjectNotFoundError();
      }
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    await this.assertPrivateBucket();
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: assertSafeKey(key) }));
  }

  async getLegacy(storagePath: string): Promise<Buffer> {
    return new LocalFilesystemStorageService(env.uploadDir).getLegacy(storagePath);
  }

  async deleteLegacy(storagePath: string, allowMissing = false): Promise<void> {
    await new LocalFilesystemStorageService(env.uploadDir).deleteLegacy(storagePath, allowMissing);
  }

  private async assertPrivateBucket(): Promise<void> {
    const pending = this.privateBucketCheck ?? this.client.send(new GetBucketAclCommand({ Bucket: this.bucket })).then((acl) => {
      const publicGrant = (acl.Grants ?? []).some((grant) =>
        grant.Grantee?.URI === 'http://acs.amazonaws.com/groups/global/AllUsers'
        || grant.Grantee?.URI === 'http://acs.amazonaws.com/groups/global/AuthenticatedUsers');
      if (publicGrant) throw new StorageUnavailableError();
    });
    this.privateBucketCheck = pending;
    try {
      await pending;
    } catch (error) {
      // A transient ACL/network failure must not poison a warm function instance.
      if (this.privateBucketCheck === pending) this.privateBucketCheck = undefined;
      throw error;
    }
  }
}

export function createStorageService(): StorageService {
  if (env.storageProvider === 'local') return new LocalFilesystemStorageService(env.uploadDir);
  if (env.storageProvider !== 'neon') throw new Error('STORAGE_PROVIDER must be local or neon.');
  const anyStorageConfiguration = Boolean(
    env.storageBucket || env.storageExpectedBranchId || env.storageEndpoint
    || env.storageRegion || env.storageAccessKeyId || env.storageSecretAccessKey,
  );
  if (anyStorageConfiguration && (!env.storageExpectedBranchId || !env.storageEndpoint)) {
    throw new Error('NEON_EXPECTED_BRANCH_ID and AWS_ENDPOINT_URL_S3 are both required for Neon storage.');
  }
  const endpoint = env.storageEndpoint && env.storageExpectedBranchId
    ? validateNeonStorageEndpoint(env.storageEndpoint, env.storageExpectedBranchId)
    : undefined;
  const required = [env.storageBucket, env.storageEndpoint, env.storageRegion, env.storageAccessKeyId, env.storageSecretAccessKey];
  if (required.some((value) => !value)) {
    return {
      provider: 'neon',
      async assertAvailable() { throw new StorageUnavailableError(); },
      async put() { throw new StorageUnavailableError(); },
      async get() { throw new StorageUnavailableError(); },
      async delete() { throw new StorageUnavailableError(); },
      getLegacy: (storagePath) => new LocalFilesystemStorageService(env.uploadDir).getLegacy(storagePath),
      async deleteLegacy() { throw new StorageUnavailableError(); },
    };
  }
  return new NeonObjectStorageService(env.storageBucket, {
    endpoint: endpoint!.href,
    region: env.storageRegion,
    accessKeyId: env.storageAccessKeyId,
    secretAccessKey: env.storageSecretAccessKey,
  });
}
