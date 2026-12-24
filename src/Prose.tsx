/**
 * Text whose particle stays on the line of the quotation or bracket before it: ‘새 작업’을.
 * Browsers allow a line break there in Korean, and no style forbids it without breaking words elsewhere.
 */
export function Prose({ children }: { children: string }) {
  const parts = children.split(/([’”)][가-힣]+)/);
  return parts.length === 1 ? children : parts.map((part, index) => index % 2 ? <span key={index} className="unbroken">{part}</span> : part);
}
