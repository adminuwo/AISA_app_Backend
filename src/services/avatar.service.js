import sharp from 'sharp';
import { v2 as cloudinary } from 'cloudinary';
import { env } from '../config/env.js';

const cloudinaryConfigured = () =>
  Boolean(env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET);

/**
 * Resizes the image to 256x256 WebP and uploads it to Cloudinary.
 * Falls back to a data URI when Cloudinary is unavailable.
 */
export async function storeUserAvatar(imageBase64, userId) {
  const raw = String(imageBase64).replace(/^data:[^;]+;base64,/, '');
  const input = Buffer.from(raw, 'base64');
  const webp = await sharp(input)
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

/** Uploads a base64 data URI attachment (chat) to Cloudinary; returns the original on failure. */
export async function uploadChatAttachment(dataUri, sessionId) {
  if (!cloudinaryConfigured()) return dataUri;
  const m = /^data:(.+);base64,(.+)$/s.exec(dataUri);
  if (!m) return dataUri;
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
    return res.secure_url;
  } catch (err) {
    console.warn('[attachment] upload failed:', err.message);
    return dataUri;
  }
}

