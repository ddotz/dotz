export const shq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

export const shqBare = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : shq(s));
