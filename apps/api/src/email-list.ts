// One or more e-mail addresses in one field ("a@x.gr; b@y.gr"), as customers and contacts often have
// (and as the ERP stores them). Accepts ; , or spaces between addresses, keeps them as "a; b".
import { z } from 'zod';

export const MAX_EMAILS = 10;
const one = z.email();

export const splitEmails = (v: string | null | undefined) => (v ?? '').split(/[;,\s]+/).map((x) => x.trim()).filter(Boolean);
/** Comma list for the mailer (To / Cc). */
export const mailList = (v: string | null | undefined) => splitEmails(v).join(', ');

/** Optional field: '' / null → null, otherwise every address must be valid (max 10, no duplicates kept). */
export const optEmails = (maxLen = 500) => z.string().max(maxLen).nullish().transform((v, ctx) => {
  const seen = new Set<string>();
  const list = splitEmails(v).filter((x) => !seen.has(x.toLowerCase()) && seen.add(x.toLowerCase()));
  if (!list.length) return null;
  const bad = list.find((x) => !one.safeParse(x).success);
  if (bad || list.length > MAX_EMAILS) {
    ctx.addIssue({ code: 'custom', message: bad ? `invalid email: ${bad}` : `at most ${MAX_EMAILS} addresses` });
    return z.NEVER;
  }
  return list.join('; ');
});
