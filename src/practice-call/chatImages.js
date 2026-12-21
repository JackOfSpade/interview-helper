// Pictures pasted into the call chat: made small enough to send to the interviewer and to keep in the message list.
export const CHAT_MAX_IMAGES = 4;
const FULL_EDGE = 1568; // larger pictures are scaled down by the model anyway
const THUMB_EDGE = 480;
const PNG_LIMIT = 1_500_000; // above this a PNG is sent as a JPEG instead

/** The picture files on a paste, [] when it holds none. */
export function pastedImageFiles(clipboardData) {
  return Array.from(clipboardData?.items || [])
    .filter(item => item.kind === 'file' && /^image\//.test(item.type))
    .map(item => item.getAsFile())
    .filter(Boolean);
}

function draw(bitmap, maxEdge) {
  const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext('2d');
  // JPEG has no transparency: without a white ground a clear background turns black.
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/** `{ mediaType, data (base64), thumb (data URL) }` for one picture file. */
export async function prepareChatImage(file) {
  const bitmap = await createImageBitmap(file);
  try {
    const full = draw(bitmap, FULL_EDGE);
    let url = full.toDataURL('image/png');
    if (url.length > PNG_LIMIT) url = full.toDataURL('image/jpeg', 0.85);
    const comma = url.indexOf(',');
    return { mediaType: url.slice(5, url.indexOf(';')), data: url.slice(comma + 1), thumb: draw(bitmap, THUMB_EDGE).toDataURL('image/jpeg', 0.8) };
  } finally {
    bitmap.close?.();
  }
}
