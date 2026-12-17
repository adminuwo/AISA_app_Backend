import crypto from 'crypto';
import { DefaultAzureCredential } from '@azure/identity';
import {
  BlobSASPermissions,
  BlobServiceClient,
  SASProtocol,
  generateBlobSASQueryParameters,
} from '@azure/storage-blob';
import { env } from '../config/env.js';

let cachedClient = null;
let cachedKey = null;
let cachedKeyExpiresAt = 0;
let inFlightKeyPromise = null;
let lastWarnAt = 0;

export function isAzureBlobSigningEnabled() {
  return Boolean(
    env.AZURE_STORAGE_ACCOUNT_NAME &&
      env.AZURE_STORAGE_CONTAINER_NAME &&
      env.AZURE_BLOB_ENABLED &&
      env.AZURE_BLOB_SIGNED_URL_ENABLED
  );
}

function getBlobServiceClient() {
  if (!cachedClient) {
    const accountUrl = `https://${env.AZURE_STORAGE_ACCOUNT_NAME}.blob.core.windows.net`;
    cachedClient = new BlobServiceClient(accountUrl, new DefaultAzureCredential());
  }
  return cachedClient;
}

/**
 * Ensures a valid User Delegation Key is cached in memory for signing Azure Blob SAS URLs.
 * Fails gracefully (returns null) if credentials or Storage Blob RBAC are not yet available.
 */
export async function ensureAzureDelegationKey() {
  if (!isAzureBlobSigningEnabled()) return null;

  const now = Date.now();
  // Refresh if missing or expiring within 10 minutes
  if (cachedKey && cachedKeyExpiresAt - now > 10 * 60 * 1000) {
    return cachedKey;
  }

  if (inFlightKeyPromise) {
    return inFlightKeyPromise;
  }

  inFlightKeyPromise = (async () => {
    try {
      const client = getBlobServiceClient();
      const startsOn = new Date(Date.now() - 5 * 60 * 1000);
      const expiresOn = new Date(Date.now() + 2 * 60 * 60 * 1000);
      const key = await client.getUserDelegationKey(startsOn, expiresOn);
      cachedKey = key;
      cachedKeyExpiresAt = expiresOn.getTime();
      return cachedKey;
    } catch (err) {
      if (Date.now() - lastWarnAt > 5 * 60 * 1000) {
        lastWarnAt = Date.now();
        console.warn('[azureBlob] Unable to fetch User Delegation Key:', err?.message || err);
      }
      return null;
    } finally {
      inFlightKeyPromise = null;
    }
  })();

  return inFlightKeyPromise;
}

/**
 * Extracts a normalized container-relative blob path from storagePath or legacy GCS/Azure URLs.
 */
export function resolveStorageBlobPath(storagePath, rawUrl) {
  const cleanPath = String(storagePath || '')
    .trim()
    .replace(/^\/+/, '');
  if (cleanPath) {
    const containerPrefix = `${env.AZURE_STORAGE_CONTAINER_NAME}/`;
    return cleanPath.startsWith(containerPrefix)
      ? cleanPath.slice(containerPrefix.length)
      : cleanPath;
  }

  const u = String(rawUrl || '').trim();
  if (!u) return '';

  const gcsPrefix = 'https://storage.googleapis.com/ai-mall_objects/';
  if (u.startsWith(gcsPrefix)) {
    return decodeURIComponent(u.slice(gcsPrefix.length).split('?')[0]).replace(/^\/+/, '');
  }

  const azurePrefix = `https://${env.AZURE_STORAGE_ACCOUNT_NAME}.blob.core.windows.net/${env.AZURE_STORAGE_CONTAINER_NAME}/`;
  if (u.startsWith(azurePrefix)) {
    return decodeURIComponent(u.slice(azurePrefix.length).split('?')[0]).replace(/^\/+/, '');
  }

  return '';
}

/**
 * Synchronously generates a read-only User Delegation SAS URL using the cached delegation key.
 */
export function signBlobUrlIfReady(blobPath) {
  if (!blobPath || !isAzureBlobSigningEnabled() || !cachedKey || Date.now() >= cachedKeyExpiresAt) {
    return null;
  }

  const now = Date.now();
  const startsOn = new Date(now - 5 * 60 * 1000);
  const maxKeyExpiry = cachedKeyExpiresAt - 60 * 1000;
  const targetExpiry = now + env.AZURE_BLOB_SIGNED_URL_TTL_SECONDS * 1000;
  const expiresOn = new Date(Math.min(targetExpiry, maxKeyExpiry));
  if (expiresOn.getTime() <= now) return null;

  const sas = generateBlobSASQueryParameters(
    {
      containerName: env.AZURE_STORAGE_CONTAINER_NAME,
      blobName: blobPath,
      permissions: BlobSASPermissions.parse('r'),
      startsOn,
      expiresOn,
      protocol: SASProtocol.Https,
    },
    cachedKey,
    env.AZURE_STORAGE_ACCOUNT_NAME
  ).toString();

  const encodedBlobPath = blobPath
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');

  return `https://${env.AZURE_STORAGE_ACCOUNT_NAME}.blob.core.windows.net/${env.AZURE_STORAGE_CONTAINER_NAME}/${encodedBlobPath}?${sas}`;
}

const MIME_TO_EXT = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'application/json': '.json',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
};

const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;

export function isAzureBlobUploadEnabled() {
  return Boolean(
    env.AZURE_STORAGE_ACCOUNT_NAME &&
      env.AZURE_STORAGE_CONTAINER_NAME &&
      env.AZURE_BLOB_ENABLED
  );
}

export function sanitizeBlobOwnerSegment(ownerId = 'anon') {
  return String(ownerId || 'anon').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'anon';
}

/**
 * Checks whether a storagePath or Azure URL strictly belongs to one of the allowed owner prefixes
 * under `chat-media/<safeOwner>/...` (blocks cross-tenant SAS signing, reads, and deletions).
 */
export function isBlobPathOwnedBy(storagePathOrUrl, allowedOwners = []) {
  const owners = (Array.isArray(allowedOwners) ? allowedOwners : [allowedOwners])
    .map((o) => String(o || '').trim())
    .filter(Boolean);
  if (owners.length === 0) return false;

  const blobPath = resolveStorageBlobPath(storagePathOrUrl, storagePathOrUrl);
  if (!blobPath || blobPath.includes('..') || blobPath.includes('\\') || blobPath.includes('\0')) {
    return false;
  }

  return owners.some((ownerId) => {
    const safeOwner = sanitizeBlobOwnerSegment(ownerId);
    return blobPath.startsWith(`chat-media/${safeOwner}/`);
  });
}

export function buildChatMediaBlobPath({ ownerId = 'anon', sessionId = 'session', fileName = '', mimeType = '' } = {}) {
  const safeOwner = sanitizeBlobOwnerSegment(ownerId);
  const safeSession = (String(sessionId || 'session').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)) || 'session';
  const baseOnly = String(fileName || '').split(/[\\/]/).pop() || '';
  let safeName = baseOnly.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 64);

  const mimeLower = String(mimeType || '').split(';')[0].trim().toLowerCase();
  const inferredExt = MIME_TO_EXT[mimeLower] || '';
  if (!safeName) {
    safeName = `file${inferredExt || '.bin'}`;
  } else if (!/\.[a-zA-Z0-9]{2,6}$/.test(safeName) && inferredExt) {
    safeName = `${safeName}${inferredExt}`;
  }

  return `chat-media/${safeOwner}/${safeSession}/${Date.now()}_${crypto.randomBytes(4).toString('hex')}_${safeName}`;
}

export async function uploadBufferToAzureBlob({
  buffer,
  blobPath,
  contentType = 'application/octet-stream',
  metadata = {},
} = {}) {
  if (!isAzureBlobUploadEnabled() || !Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > MAX_UPLOAD_BYTES) {
    return null;
  }
  const cleanPath = String(blobPath || '').trim().replace(/^\/+/, '');
  if (!cleanPath) return null;

  try {
    const safeMeta = {};
    for (const [k, v] of Object.entries(metadata || {})) {
      const mk = String(k || '').replace(/[^a-zA-Z0-9_]/g, '').slice(0, 40);
      const mv = String(v ?? '').replace(/[^\x20-\x7e]/g, '_').slice(0, 200);
      if (mk && mv) safeMeta[mk] = mv;
    }

    const containerClient = getBlobServiceClient().getContainerClient(env.AZURE_STORAGE_CONTAINER_NAME);
    const blockBlobClient = containerClient.getBlockBlobClient(cleanPath);
    await blockBlobClient.uploadData(buffer, {
      blobHTTPHeaders: {
        blobContentType: String(contentType || 'application/octet-stream').split(';')[0].trim() || 'application/octet-stream',
        blobCacheControl: 'private, max-age=3600',
      },
      metadata: safeMeta,
    });

    return {
      blobPath: cleanPath,
      storagePath: `${env.AZURE_STORAGE_CONTAINER_NAME}/${cleanPath}`,
      url: blockBlobClient.url,
      sizeBytes: buffer.length,
    };
  } catch (err) {
    console.warn('[azureBlob] Upload failed:', err?.message || err);
    return null;
  }
}

export async function getSignedBlobUrl(storagePathOrBlobPath) {
  const blobPath = resolveStorageBlobPath(storagePathOrBlobPath, storagePathOrBlobPath);
  if (!blobPath) return null;
  await ensureAzureDelegationKey();
  return signBlobUrlIfReady(blobPath);
}

export async function downloadBlobAsBuffer(storagePathOrBlobPath, { maxBytes = 12 * 1024 * 1024 } = {}) {
  if (!isAzureBlobUploadEnabled()) return null;
  const blobPath = resolveStorageBlobPath(storagePathOrBlobPath, storagePathOrBlobPath);
  if (!blobPath) return null;

  try {
    const containerClient = getBlobServiceClient().getContainerClient(env.AZURE_STORAGE_CONTAINER_NAME);
    const blockBlobClient = containerClient.getBlockBlobClient(blobPath);
    const props = await blockBlobClient.getProperties();
    if (Number(props?.contentLength || 0) > maxBytes) {
      console.warn(`[azureBlob] Skipping download > maxBytes (${props.contentLength}): ${blobPath}`);
      return null;
    }
    return await blockBlobClient.downloadToBuffer();
  } catch (err) {
    if (err?.statusCode !== 404) {
      console.warn(`[azureBlob] Download failed (${blobPath}):`, err?.message || err);
    }
    return null;
  }
}

export async function deleteBlobsByPaths(storagePaths = [], { allowedOwners = null } = {}) {
  if (!isAzureBlobUploadEnabled() || !Array.isArray(storagePaths) || storagePaths.length === 0) return 0;

  const enforceOwners = Array.isArray(allowedOwners);
  const uniquePaths = new Set();
  for (const raw of storagePaths) {
    const blobPath = resolveStorageBlobPath(raw, raw);
    if (!blobPath || blobPath.includes('..') || blobPath.includes('\\') || blobPath.includes('\0')) {
      continue;
    }
    // Strict safety guard: only allow deleting chat-media blobs (never agent avatars)
    if (!blobPath.startsWith('chat-media/')) continue;
    if (enforceOwners && !isBlobPathOwnedBy(blobPath, allowedOwners)) continue;
    uniquePaths.add(blobPath);
  }
  if (uniquePaths.size === 0) return 0;

  const containerClient = getBlobServiceClient().getContainerClient(env.AZURE_STORAGE_CONTAINER_NAME);
  const results = await Promise.allSettled(
    [...uniquePaths].map((blobPath) => containerClient.getBlockBlobClient(blobPath).deleteIfExists())
  );
  return results.filter((r) => r.status === 'fulfilled' && r.value?.succeeded).length;
}
