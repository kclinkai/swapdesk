export function slugify(name: string) {
  const slug = Array.from(name.normalize('NFKC').trim().toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '')).slice(0, 48).join('');
  if (!slug || slug === '.' || slug === '..') throw new Error('폴더 이름으로 사용할 수 있는 계정 이름을 입력하세요.');
  return slug;
}
