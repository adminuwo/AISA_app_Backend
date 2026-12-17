import sharp from 'sharp';
import { v2 as cloudinary } from 'cloudinary';
import { env } from '../config/env.js';
import {
  buildChatMediaBlobPath,
  getSignedBlobUrl,
  isAzureBlobUploadEnabled,
  uploadBufferToAzureBlob,
} from './azureBlob.service.js';

const cloudinaryConfigured = () =>
  Boolean(env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET);

const MAX_AVATAR_BYTES = 8 * 1024 * 1024;
const MAX_AVATAR_INPUT_PIXELS = 25_000_000; // ~5000x5000 max to prevent pixel-bomb OOM

/**
 * Resizes the image to 256x256 WebP and uploads it to Cloudinary.
 * Falls back to a data URI when Cloudinary is unavailable.
 */
export async function storeUserAvatar(imageBase64, userId) {
  const raw = String(imageBase64).replace(/^data:[^;]+;base64,/, '');
  if (raw.length > Math.ceil((MAX_AVATAR_BYTES * 4) / 3) + 16) {
    throw new Error('Avatar image exceeds maximum allowed size (8 MB)');
  }
  const input = Buffer.from(raw, 'base64');
  if (input.length === 0 || input.length > MAX_AVATAR_BYTES) {
    throw new Error('Avatar image exceeds maximum allowed size (8 MB)');
  }
  const webp = await sharp(input, { limitInputPixels: MAX_AVATAR_INPUT_PIXELS })
    .rotate()
    .resize(256, 256, { fit: 'cover' })
    .webp({ quality: 80 })
    .toBuffer();

  if (cloudinaryConfigured()) {
    try {
      cloudinary.config({
        cloud_name: env.CLOUDINARY_CLOUD_NAME,
        api_key: env.CLOUDINARY_API_KEY,
        api_secret: env.CLOUDINARY_API_SECRET,
        secure: true,
      });
      const url = await new Promise((resolve, reject) => {
        cloudinary.uploader
          .upload_stream(
            { folder: 'user_avatars', public_id: `avatar_${userId}_${Date.now()}`, resource_type: 'auto' },
            (err, result) => (err ? reject(err) : resolve(result.secure_url))
          )
          .end(webp);
      });
      return url;
    } catch (err) {
      console.warn('[avatar] Cloudinary failed, using data URI:', err.message);
    }
  }
  return `data:image/webp;base64,${webp.toString('base64')}`;
}

/**
 * Uploads a base64 data URI chat attachment to Azure Blob Storage first (with private User Delegation SAS),
 * falling back to Cloudinary or returning the original value when unavailable.
 */
export async function uploadChatAttachment(dataUri, sessionId, { ownerId = 'anon', fileName = '' } = {}) {
  const m = /^data:([^;]+);base64,(.+)$/s.exec(String(dataUri || ''));
  if (!m) return { url: dataUri, storagePath: '' };

  const mimeType = m[1];
  const base64Body = m[2];

  if (isAzureBlobUploadEnabled()) {
    try {
      const buffer = Buffer.from(base64Body, 'base64');
      const blobPath = buildChatMediaBlobPath({ ownerId, sessionId, fileName, mimeType });
      const uploaded = await uploadBufferToAzureBlob({
        buffer,
        blobPath,
        contentType: mimeType,
        metadata: { sessionId, ownerId, source: 'chat_attachment' },
      });
      if (uploaded) {
        const signedUrl = await getSignedBlobUrl(uploaded.storagePath);
        return {
          url: signedUrl || uploaded.url,
          storagePath: uploaded.storagePath,
        };
      }
    } catch (err) {
      console.warn('[attachment] Azure Blob upload failed, falling back:', err?.message || err);
    }
  }

  if (!cloudinaryConfigured()) return { url: dataUri, storagePath: '' };
  try {
    cloudinary.config({
      cloud_name: env.CLOUDINARY_CLOUD_NAME,
      api_key: env.CLOUDINARY_API_KEY,
      api_secret: env.CLOUDINARY_API_SECRET,
      secure: true,
    });
    const res = await cloudinary.uploader.upload(dataUri, {
      resource_type: 'auto',
      folder: 'chat_attachments',
      public_id: `chat_${sessionId}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    });
    return { url: res.secure_url, storagePath: '' };
  } catch (err) {
    console.warn('[attachment] Cloudinary upload failed:', err.message);
    return { url: dataUri, storagePath: '' };
  }
}

