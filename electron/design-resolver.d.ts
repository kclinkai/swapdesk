declare module '*/resources/design/scripts/resolve-profile.mjs' {
  export function readProfileBytes(bytes: Buffer): { data: unknown; digest: string };
  export function resolveProfile(profile: ReturnType<typeof readProfileBytes>, tokensDirectory: string, readAsset: (path: string) => { data: unknown; digest: string }): unknown;
}
