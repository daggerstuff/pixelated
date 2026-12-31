/**
 * Storage adapters for encrypted backup artifacts.
 *
 * Supported providers: local filesystem, AWS S3, Google Cloud Storage, and
 * Azure Blob Storage. Cloud SDKs are loaded dynamically so local runs do not
 * require provider credentials or client initialization. Adapters never log
 * keys, bytes, or provider credentials.
 */

import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

export function assertSafeStorageKey(key) {
  if (typeof key !== 'string' || key.length === 0) {
    throw new Error('Invalid storage key')
  }
  if (key.startsWith('/') || key.includes('\\') || key.includes('\0')) {
    throw new Error('Invalid storage key')
  }
  const normalized = path.posix.normalize(key)
  if (
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.includes('/../')
  ) {
    throw new Error('Invalid storage key')
  }
  return normalized
}

function withPrefix(prefix, key) {
  return `${prefix ?? ''}${assertSafeStorageKey(key)}`
}

async function createLocalAdapter(directory) {
  const baseDirectory = path.resolve(directory)
  const resolvePath = (key) => {
    const safeKey = assertSafeStorageKey(key)
    const fullPath = path.resolve(baseDirectory, safeKey)
    if (
      fullPath !== baseDirectory &&
      !fullPath.startsWith(`${baseDirectory}${path.sep}`)
    ) {
      throw new Error('Invalid storage key')
    }
    return fullPath
  }

  return {
    name: 'local',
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
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
    },
  }
}

async function createS3Adapter(options) {
  const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } =
    await import('@aws-sdk/client-s3')
  const clientConfig = {
    region: options.region,
    forcePathStyle: Boolean(options.forcePathStyle),
  }
  if (options.endpoint) clientConfig.endpoint = options.endpoint
  if (options.accessKeyId && options.secretAccessKey) {
    clientConfig.credentials = {
      accessKeyId: options.accessKeyId,
      secretAccessKey: options.secretAccessKey,
      ...(options.sessionToken
        ? { sessionToken: options.sessionToken }
        : {}),
    }
  }
  const client = new S3Client(clientConfig)

  return {
    name: 's3',
    async put(key, bytes) {
      await client.send(
        new PutObjectCommand({
          Bucket: options.bucket,
          Key: withPrefix(options.prefix, key),
          Body: Buffer.from(bytes),
          ContentType: 'application/octet-stream',
        }),
      )
    },
    async get(key) {
      const response = await client.send(
        new GetObjectCommand({
          Bucket: options.bucket,
          Key: withPrefix(options.prefix, key),
        }),
      )
      const body = response.Body
      if (!body) throw new Error('Backup object has no body')
      if (typeof body.transformToByteArray === 'function') {
        return Buffer.from(await body.transformToByteArray())
      }
      const chunks = []
      for await (const chunk of body) {
        chunks.push(Buffer.from(chunk))
      }
      return Buffer.concat(chunks)
    },
    async delete(key) {
      await client.send(
        new DeleteObjectCommand({
          Bucket: options.bucket,
          Key: withPrefix(options.prefix, key),
        }),
      )
    },
  }
}

async function createGcsAdapter(options) {
  const { Storage } = await import('@google-cloud/storage')
  const storageOptions = {}
  if (options.projectId) storageOptions.projectId = options.projectId
  if (options.keyFilename) storageOptions.keyFilename = options.keyFilename
  if (options.credentials) storageOptions.credentials = options.credentials
  const storage = new Storage(storageOptions)
  const bucket = storage.bucket(options.bucket)

  return {
    name: 'gcs',
    async put(key, bytes) {
      const file = bucket.file(withPrefix(options.prefix, key))
      await file.save(Buffer.from(bytes), {
        resumable: false,
        contentType: 'application/octet-stream',
        metadata: { contentType: 'application/octet-stream' },
      })
    },
    async get(key) {
      const file = bucket.file(withPrefix(options.prefix, key))
      const [contents] = await file.download()
      return Buffer.from(contents)
    },
    async delete(key) {
      const file = bucket.file(withPrefix(options.prefix, key))
      await file.delete({ ignoreNotFound: true })
    },
  }
}

async function createAzureAdapter(options) {
  const { BlobServiceClient, StorageSharedKeyCredential } = await import(
    '@azure/storage-blob'
  )
  let serviceClient
  if (options.connectionString) {
    serviceClient = BlobServiceClient.fromConnectionString(
      options.connectionString,
    )
  } else {
    const endpoint =
      options.endpoint ||
      `https://${options.accountName}.blob.core.windows.net`
    serviceClient = new BlobServiceClient(
      endpoint,
      new StorageSharedKeyCredential(options.accountName, options.accountKey),
    )
  }
  const containerClient = serviceClient.getContainerClient(options.container)

  return {
    name: 'azure',
    async put(key, bytes) {
      const blob = containerClient.getBlockBlobClient(
        withPrefix(options.prefix, key),
      )
      await blob.uploadData(Buffer.from(bytes), {
        blobHTTPHeaders: { blobContentType: 'application/octet-stream' },
      })
    },
    async get(key) {
      const blob = containerClient.getBlockBlobClient(
        withPrefix(options.prefix, key),
      )
      if (typeof blob.downloadToBuffer === 'function') {
        return await blob.downloadToBuffer()
      }
      const response = await blob.download()
      const chunks = []
      for await (const chunk of response.readableStreamBody) {
        chunks.push(Buffer.from(chunk))
      }
      return Buffer.concat(chunks)
    },
    async delete(key) {
      const blob = containerClient.getBlockBlobClient(
        withPrefix(options.prefix, key),
      )
      await blob.deleteIfExists()
    },
  }
}

export async function createStorageAdapter(storageConfig) {
  const { provider, options = {} } = storageConfig
  if (provider === 'local') {
    return createLocalAdapter(options.directory)
  }
  if (provider === 's3') {
    return createS3Adapter(options)
  }
  if (provider === 'gcs') {
    return createGcsAdapter(options)
  }
  if (provider === 'azure') {
    return createAzureAdapter(options)
  }
  throw new Error(`Unsupported backup storage provider: ${provider}`)
}
