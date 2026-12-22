let hidden = false;

/**
 * Follows the saved setting, like the locale, before the app redraws its state. Only text on screen passes through
 * this file. Saved, copied, exported and CLI values keep the full email.
 */
export const setEmailsHidden = (next: boolean) => { hidden = next; };
export const emailsHidden = () => hidden;

const mask = (email: string) => {
  const domain = email.lastIndexOf('@');
  return domain < 0 ? email : `${Array.from(email)[0]}***${email.slice(domain)}`;
};

export const displayEmail = <T extends string | null | undefined>(email: T) => (hidden && email ? mask(email) : email) as T;

/** Hides the emails inside a longer message, such as an error from a CLI. The main process passes the setting itself. */
export const displayEmails = (text: string, hide = hidden) => hide
  ? text.replace(/[\p{L}\p{N}._%+'-]+@(?:[\p{L}\p{N}-]+\.)+\p{L}[\p{L}\p{N}-]+/gu, mask) : text;
