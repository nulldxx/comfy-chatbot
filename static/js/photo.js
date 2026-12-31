// Getting a phone's photo ready to upload: small enough to send over a VPN, and in a format
// the server takes (it refuses HEIC). See ADR/iphone-chat-app.md.

export const MAX_SIDE = 2048;
const FINE_AS_IT_IS = ['image/jpeg', 'image/png', 'image/webp'];

export function fitWithin(width, height, max = MAX_SIDE) {
  const scale = Math.min(1, max / Math.max(width, height));
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

function decode(file) {
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.src = url;
  return img.decode().then(() => img).finally(() => URL.revokeObjectURL(url));
}

// Resolves to a JPEG, or to the file itself if it is fine already or can't be read here, in
// which case the server has the last word.
export async function preparePhoto(file) {
  if (!file.type.startsWith('image/') || file.type === 'image/gif') return file;   // may be animated
  try {
    const img = await decode(file);
    const { width, height } = fitWithin(img.naturalWidth, img.naturalHeight);
    if (width === img.naturalWidth && FINE_AS_IT_IS.includes(file.type)) return file;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';           // JPEG has no transparency
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.88));
    if (!blob) return file;
    return new File([blob], `${file.name.replace(/\.[^.]*$/, '')}.jpg`, { type: 'image/jpeg' });
  } catch (_) {
    return file;
  }
}
