/** View choices of this Mac. They stay out of the saved state, which every change would write again. */
export function savedView(name: string) {
  try { return localStorage.getItem('swapdesk.' + name); }
  catch { return null; } // The page then opens with its default view.
}
export function saveView(name: string, value: string) {
  try { localStorage.setItem('swapdesk.' + name, value); }
  catch { /* The choice still applies until the app closes. */ }
}
