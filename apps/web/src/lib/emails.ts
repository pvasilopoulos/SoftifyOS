// One or more e-mail addresses in one field ("a@x.gr; b@y.gr"); the API stores them as "a; b".
export const splitEmails = (v: string | null | undefined) => (v ?? '').split(/[;,\s]+/).map((x) => x.trim()).filter(Boolean);
/** true when every address looks valid (empty = valid, the field is optional). */
export const validEmails = (v: string | null | undefined) => splitEmails(v).length <= 10 && splitEmails(v).every((x) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x));
/** mailto: link for all of them */
export const mailto = (v: string | null | undefined) => `mailto:${splitEmails(v).join(',')}`;
