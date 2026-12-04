/** Dates « métier » : le jour courant est celui du fuseau de l'entreprise, pas celui du serveur. */
export const BUSINESS_TIMEZONE = process.env.BUSINESS_TIMEZONE ?? 'Africa/Tunis';
/** AAAA-MM-JJ dans le fuseau métier. */
export const businessToday = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: BUSINESS_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
export const businessYearStart = (now = new Date()) => `${businessToday(now).slice(0, 4)}-01-01`;
