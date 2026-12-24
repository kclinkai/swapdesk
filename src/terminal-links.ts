/** Pages where the CLIs sign in. A browser that is signed in to another account would connect that one. */
const signInPages = [
  /^https:\/\/auth0?\.openai\.com\//, /^https:\/\/(?:auth\.chatgpt\.com|chatgpt\.com\/auth)\b/,
  /^https:\/\/(?:[\w-]+\.)*(?:claude\.ai|claude\.com|anthropic\.com)\/(?:.*\/)?(?:oauth|login)\b/,
];

/** Output often ends a sentence, or closes a bracket, right after an address. */
export function addressInText(text: string) {
  // Korean and Chinese put no space after an address: "https://example.com에서".
  // A name without a dot or a port can go on in another alphabet.
  const host = /^https?:\/\/(?:[\w-]+:\d+|localhost|[\w.-]+\.[\w-]+(?::\d+)?)(?=[^\x00-\x7F])/i.exec(text);
  let address = host?.[0] ?? text;
  for (;;) {
    const end = address.at(-1)!, open = { ')': '(', ']': '[', '}': '{' }[end];
    if (!(open ? address.split(end).length > address.split(open).length : /[.,;:!?*…。，、]/.test(end))) return address;
    address = address.slice(0, -1);
  }
}

export type TerminalLink = {
  /** The address as the browser reads it. */
  url: string;
  /** The output shows this very address, so opening it surprises nobody. */
  shown: boolean;
  signIn: boolean;
};
/** `text` is what the terminal shows for the link. An address that no browser should open gives nothing. */
export function terminalLink(address: string, text: string): TerminalLink | undefined {
  if (!URL.canParse(address)) return;
  const url = new URL(address);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return;
  const visible = text.trim(), host = `${url.protocol}//${url.host}`;
  // Another alphabet can imitate a known name, and `known.com@other.com` leads to other.com.
  const shown = !url.username && !url.password && visible.toLowerCase().startsWith(host) && (visible === address || visible === url.href || `${visible}/` === url.href);
  return { url: url.href, shown, signIn: signInPages.some(page => page.test(url.href)) };
}
