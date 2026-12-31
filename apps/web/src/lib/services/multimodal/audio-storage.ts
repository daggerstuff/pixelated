/**
 * Audio object storage adapters for the multimodal HTTP flow.
 *
 * Configured through AUDIO_LOCAL_DIR, AUDIO_S3_BUCKET, AUDIO_GCS_BUCKET, or
 * AUDIO_AZURE_CONTAINER. Cloud SDKs are imported lazily so local validation
 * runs do not require provider credentials.
 */

import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

type AudioStorageProvider = 'local' | 's3' | 'gcs' | 'azure'

export interface AudioStorageAdapter {
  provider: AudioStorageProvider
  put(key: string, bytes: Buffer, contentType: string): Promise<void>
  get(key: string): Promise<Buffer>
  delete(key: string): Promise<void>
}

type AudioStorageConfig =
  | { provider: 'local'; directory: string }
  | { provider: 's3'; bucket: string; region: string; prefix: string }
  | { provider: 'gcs'; bucket: string; projectId?: string; prefix: string }
  | {
      provider: 'azure'
      container: string
      connectionString: string
      prefix: string
    }

function readEnv(env: NodeJS.ProcessEnv, key: string): string {
  return (env[key] ?? '').trim()
}

export function resolveAudioStorageConfig(
  env: NodeJS.ProcessEnv = process.env,
): AudioStorageConfig | null {
  const localDir = readEnv(env, 'AUDIO_LOCAL_DIR')
  if (localDir) return { provider: 'local', directory: localDir }

  const s3Bucket = readEnv(env, 'AUDIO_S3_BUCKET')
  if (s3Bucket) {
    return {
      provider: 's3',
      bucket: s3Bucket,
      region: readEnv(env, 'AWS_REGION') || 'us-east-1',
      prefix: readEnv(env, 'AUDIO_S3_PREFIX'),
    }
  }

  const gcsBucket = readEnv(env, 'AUDIO_GCS_BUCKET')
  if (gcsBucket) {
    const projectId = readEnv(env, 'AUDIO_GCS_PROJECT_ID')
    return {
      provider: 'gcs',
      bucket: gcsBucket,
      ...(projectId ? { projectId } : {}),
      prefix: readEnv(env, 'AUDIO_GCS_PREFIX'),
    }
  }

  const azureContainer = readEnv(env, 'AUDIO_AZURE_CONTAINER')
  const azureConnectionString =
    readEnv(env, 'AUDIO_AZURE_CONNECTION_STRING') ||
    readEnv(env, 'AZURE_STORAGE_CONNECTION_STRING')
  if (azureContainer && azureConnectionString) {
    return {
      provider: 'azure',
      container: azureContainer,
      connectionString: azureConnectionString,
      prefix: readEnv(env, 'AUDIO_AZURE_PREFIX'),
    }
  }

  return null
}

export function isAudioStorageConfigured(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return resolveAudioStorageConfig(env) !== null
}

function assertSafeStorageKey(key: string): string {
  if (typeof key !== 'string' || key.length === 0) {
    throw new Error('Invalid audio storage key')
  }
  if (key.startsWith('/') || key.includes('\\') || key.includes('\0')) {
    throw new Error('Invalid audio storage key')
  }
  const normalized = path.posix.normalize(key)
  if (
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.includes('/../')
  ) {
    throw new Error('Invalid audio storage key')
  }
  return normalized
}

function withPrefix(prefix: string, key: string): string {
  return `${prefix}${assertSafeStorageKey(key)}`
}

function createLocalAdapter(directory: string): AudioStorageAdapter {
  const baseDirectory = path.resolve(directory)
  const resolvePath = (key: string): string => {
    const fullPath = path.resolve(baseDirectory, assertSafeStorageKey(key))
    if (
      fullPath !== baseDirectory &&
      !fullPath.startsWith(`${baseDirectory}${path.sep}`)
    ) {
      throw new Error('Invalid audio storage key')
    }
    return fullPath
  }

  return {
    provider: 'local',
    async put(key, bytes) {
      const fullPath = resolvePath(key)
      await mkdir(path.dirname(fullPath), { recursive: true })
      await writeFile(fullPath, bytes, { mode: 0o600 })
    },
    async get(key) {
      return readFile(resolvePath(key))
    },
    async delete(key) {
      try {
        await unlink(resolvePath(key))
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
          throw error
        }
      }
    },
  }
}

async function createS3Adapter(
  config: Extract<AudioStorageConfig, { provider: 's3' }>,
): Promise<AudioStorageAdapter> {
  const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } =
    await import('@aws-sdk/client-s3')
  const client = new S3Client({ region: config.region })

  return {
    provider: 's3',
    async put(key, bytes, contentType) {
      await client.send(
        new PutObjectCommand({
          Bucket: config.bucket,
          Key: withPrefix(config.prefix, key),
          Body: bytes,
          ContentType: contentType,
        }),
      )
    },
    async get(key) {
      const response = await client.send(
        new GetObjectCommand({
          Bucket: config.bucket,
          Key: withPrefix(config.prefix, key),
        }),
      )
      const body = response.Body
      if (!body) throw new Error('Audio object has no body')
      if (typeof body.transformToByteArray === 'function') {
        return Buffer.from(await body.transformToByteArray())
      }
      const chunks: Buffer[] = []
      for await (const chunk of body as AsyncIterable<Uint8Array>) {
        chunks.push(Buffer.from(chunk))
      }
      return Buffer.concat(chunks)
    },
    async delete(key) {
      await client.send(
        new DeleteObjectCommand({
          Bucket: config.bucket,
          Key: withPrefix(config.prefix, key),
        }),
      )
    },
  }
}

interface GcsFile {
  save(
    bytes: Buffer,
    options?: { contentType?: string; resumable?: boolean },
  ): Promise<void>
  download(): Promise<[Buffer]>
  delete(options?: { ignoreNotFound?: boolean }): Promise<void>
}

interface GcsBucket {
  file(key: string): GcsFile
}

interface GcsStorage {
  bucket(name: string): GcsBucket
}

type GcsStorageConstructor = new (options?: {
  projectId?: string
}) => GcsStorage

async function createGcsAdapter(
  config: Extract<AudioStorageConfig, { provider: 'gcs' }>,
): Promise<AudioStorageAdapter> {
  const { Storage } = (await import('@google-cloud/storage')) as {
    Storage: GcsStorageConstructor
  }
  const storage = new Storage(
    config.projectId ? { projectId: config.projectId } : {},
  )
  const bucket = storage.bucket(config.bucket)

  return {
    provider: 'gcs',
    async put(key, bytes, contentType) {
      await bucket.file(withPrefix(config.prefix, key)).save(bytes, {
        contentType,
        resumable: false,
      })
    },
    async get(key) {
      const [contents] = await bucket
        .file(withPrefix(config.prefix, key))
        .download()
      return Buffer.from(contents)
    },
    async delete(key) {
      await bucket
        .file(withPrefix(config.prefix, key))
        .delete({ ignoreNotFound: true })
    },
  }
}

async function createAzureAdapter(
  config: Extract<AudioStorageConfig, { provider: 'azure' }>,
): Promise<AudioStorageAdapter> {
  const { BlobServiceClient } = await import('@azure/storage-blob')
  const service = BlobServiceClient.fromConnectionString(
    config.connectionString,
  )
  const container = service.getContainerClient(config.container)

  return {
    provider: 'azure',
    async put(key, bytes, contentType) {
      await container
        .getBlockBlobClient(withPrefix(config.prefix, key))
        .uploadData(bytes, {
          blobHTTPHeaders: { blobContentType: contentType },
        })
    },
    async get(key) {
      const response = await container
        .getBlobClient(withPrefix(config.prefix, key))
        .downloadToBuffer()
      return Buffer.from(response)
    },
    async delete(key) {
      await container
        .getBlobClient(withPrefix(config.prefix, key))
        .deleteIfExists()
    },
  }
}

export async function createAudioStorageAdapter(
  env: NodeJS.ProcessEnv = process.env,
): Promise<AudioStorageAdapter | null> {
  const config = resolveAudioStorageConfig(env)
  if (!config) return null
  if (config.provider === 'local') return createLocalAdapter(config.directory)
  if (config.provider === 's3') return createS3Adapter(config)
  if (config.provider === 'gcs') return createGcsAdapter(config)
  return createAzureAdapter(config)
}
