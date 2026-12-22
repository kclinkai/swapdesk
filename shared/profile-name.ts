export function slugify(name: string) {
  const slug = Array.from(name.normalize('NFKC').trim().toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '')).slice(0, 48).join('');
  if (!slug || slug === '.' || slug === '..') throw new Error('계정 이름에는 글자나 숫자가 하나 이상 필요합니다.');
  return slug;
}
