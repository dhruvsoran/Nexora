import { v2 as cloudinary } from 'cloudinary';
import { config } from '../config/index.js';

cloudinary.config({
  cloud_name: config.cloudinary.cloudName,
  api_key: config.cloudinary.apiKey,
  api_secret: config.cloudinary.apiSecret,
});

export interface UploadedFile {
  publicId: string;
  url: string;
  name: string;
  size: number;
}

export async function uploadBuffer(buffer: Buffer, folder: string): Promise<UploadedFile> {
  if (!config.cloudinary.cloudName) {
    throw new Error('Cloudinary is not configured');
  }
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      { folder, resource_type: 'auto' },
      (error, result) => {
        if (error || !result) return reject(error ?? new Error('Upload failed'));
        resolve({
          publicId: result.public_id,
          url: result.secure_url,
          name: folder.split('/').pop() ?? '',
          size: result.bytes,
        });
      }
    );
    stream.end(buffer);
  });
}

type ResourceType = 'image' | 'video' | 'raw';

/** Cloudinary delivery URLs look like https://res.cloudinary.com/<cloud>/<type>/upload/... */
function resourceTypeFromUrl(url?: string): ResourceType | null {
  const match = url?.match(/\/(image|video|raw)\/upload\//);
  return (match?.[1] as ResourceType | undefined) ?? null;
}

/**
 * Deletes an uploaded file. destroy() defaults to resource_type "image", so audio/video
 * (stored as "video") and documents (stored as "raw") were never actually removed before.
 */
export async function destroyFile(publicId: string, url?: string): Promise<void> {
  if (!config.cloudinary.cloudName) return;
  const known = resourceTypeFromUrl(url);
  const candidates: ResourceType[] = known ? [known] : ['image', 'video', 'raw'];
  for (const resource_type of candidates) {
    const res = (await cloudinary.uploader.destroy(publicId, { resource_type, invalidate: true })) as { result?: string };
    if (res?.result === 'ok') return;
  }
}
