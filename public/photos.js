// Photo URL helpers shared by every view that shows an offer's photos: the swipe deck and the list-card gallery.
const stemOf = (f) => f.replace(/\.[a-z0-9]+$/i, '');
const small = (u, w, h) => (u || '').replace(/;s=\d+x\d+/, `;s=${w}x${h}`);
/** Photo i of an offer: local thumb first (instant, immutable-cached), upgraded to the 900 px size when shown, OLX remote as fallback. */
export const photoSrc = (o, i) => {
  const l = o.photos?.[i], r = o.remote_photos?.[i];
  return { thumb: l ? `/thumbs/${stemOf(l)}.jpg` : small(r, 480, 360), medium: l ? `/thumbs/${stemOf(l)}.m.jpg` : small(r, 900, 675), remote: r ? small(r, 480, 360) : null, full: l ? `/photos/${l}` : r || null };
};
export const photoCount = (o) => Math.max(o.photos?.length ?? 0, o.remote_photos?.length ?? 0, o.photo_total ?? 0 ? Math.min(o.photo_total, 40) : 0);
