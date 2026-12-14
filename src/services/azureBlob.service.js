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
