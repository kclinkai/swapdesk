/** Quote a single literal argument for a shell command shown to the user. */
export const shellQuote = (value: string) => `'${value.replace(/'/g, `'"'"'`)}'`;
