import * as z from 'zod';

export const DEVELOPER_ID_REQUIREMENT = 'anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists';

export const githubUpdateConfigSchema = z.object({
  provider: z.literal('github'), owner: z.string().regex(/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})$/),
  repo: z.string().regex(/^[a-zA-Z0-9_.-]{1,100}$/).refine(value => value !== '.' && value !== '..'),
  private: z.literal(false).optional(), host: z.literal('github.com').optional(), protocol: z.literal('https').optional(),
  channel: z.literal('latest').optional(), releaseType: z.literal('release').optional(),
  updaterCacheDirName: z.string().regex(/^[a-zA-Z0-9_.-]{1,100}$/).refine(value => value !== '.' && value !== '..').optional(),
}).strict();
export function developerSignatureVerified(metadata: string) {
  return /^Authority=Developer ID Application: .+$/m.test(metadata)
    && /^TeamIdentifier=[A-Z0-9]{10}$/m.test(metadata)
    && !/^Signature=adhoc$/m.test(metadata)
    && /^CodeDirectory .*flags=.*runtime/m.test(metadata);
}
