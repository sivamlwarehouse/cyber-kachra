import crypto from 'crypto';
import { getSupabase, isSupabaseConfigured } from './supabase';
import { decodeImageDataUrl } from '../validation';

export const PHOTO_BUCKET = 'report-photos';

export class PhotoStorageError extends Error {}

/**
 * Stores a validated image data URL and returns the URL to keep in the database.
 *
 * With Supabase configured the bytes go to Storage and only a short public URL is saved, which
 * keeps table rows small and lets the browser cache photos. Without Supabase (local development
 * only) the data URL is returned unchanged so the app still works offline.
 */
export async function storePhoto(dataUrl: string): Promise<string> {
  if (!isSupabaseConfigured()) return dataUrl;

  const { mime, buffer } = decodeImageDataUrl(dataUrl);
  const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
  const day = new Date().toISOString().slice(0, 10);
  const path = `${day}/${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${ext}`;

  const supabase = getSupabase();
  const { error } = await supabase.storage
    .from(PHOTO_BUCKET)
    .upload(path, buffer, { contentType: mime, upsert: false, cacheControl: '31536000' });
  if (error) {
    console.error('Photo upload failed:', error.message);
    throw new PhotoStorageError('Could not save the photo. Please try again.');
  }
  return supabase.storage.from(PHOTO_BUCKET).getPublicUrl(path).data.publicUrl;
}
