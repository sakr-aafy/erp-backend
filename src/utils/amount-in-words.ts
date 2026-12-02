/**
 * Montant en toutes lettres (français). Le calcul se fait uniquement sur des entiers (plus petite unité de la devise) :
 * aucune erreur d'arrondi ne peut séparer le texte du montant imprimé.
 */
const UNITS = ['zéro', 'un', 'deux', 'trois', 'quatre', 'cinq', 'six', 'sept', 'huit', 'neuf', 'dix', 'onze', 'douze', 'treize', 'quatorze', 'quinze', 'seize'];
const TENS = ['', 'dix', 'vingt', 'trente', 'quarante', 'cinquante', 'soixante', 'soixante', 'quatre-vingt', 'quatre-vingt'];

/** 1 à 99. `final` : le nombre termine le groupe qui porte l'accord (« quatre-vingts »). */
function under100(n: number, final: boolean): string {
  if (n <= 16) return UNITS[n]!;
  if (n < 20) return `dix-${UNITS[n - 10]}`;
  const t = Math.floor(n / 10); let u = n % 10;
  if (t === 7 || t === 9) u += 10;
  if (u === 0) return t === 8 && final ? 'quatre-vingts' : TENS[t]!;
  if ((u === 1 || u === 11) && t < 8) return `${TENS[t]} et ${UNITS[u]}`;
  return `${TENS[t]}-${under100(u, false)}`;
}

function under1000(n: number, final: boolean): string {
  const h = Math.floor(n / 100); const r = n % 100;
  const parts: string[] = [];
  if (h) parts.push(h === 1 ? 'cent' : `${UNITS[h]} ${r === 0 && final ? 'cents' : 'cent'}`);
  if (r) parts.push(under100(r, final));
  return parts.join(' ');
}

const SCALES: [number, string][] = [[1e12, 'billion'], [1e9, 'milliard'], [1e6, 'million']];

/** Entier positif ou nul, au masculin. */
export function numberInWords(n: number): string {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError('Nombre entier positif attendu');
  if (n === 0) return 'zéro';
  const parts: string[] = []; let rest = n;
  for (const [value, name] of SCALES) {
    const q = Math.floor(rest / value); rest %= value;
    // « millions » est un nom : « quatre-vingts millions », « deux cents milliards »
    if (q) parts.push(`${q < 1000 ? under1000(q, true) : numberInWords(q)} ${name}${q > 1 ? 's' : ''}`);
  }
  const thousands = Math.floor(rest / 1000); rest %= 1000;
  // « mille » est invariable et ne laisse pas s'accorder « cent » ni « vingt » devant lui
  if (thousands) parts.push(thousands === 1 ? 'mille' : `${under1000(thousands, false)} mille`);
  if (rest) parts.push(under1000(rest, true));
  return parts.join(' ');
}

interface Unit { one: string; many: string; feminine?: boolean }
const unit = (one: string, many = `${one}s`, feminine = false): Unit => ({ one, many, feminine });
const CURRENCIES: Record<string, [Unit, Unit]> = {
  TND: [unit('dinar'), unit('millime')], EUR: [unit('euro'), unit('centime')], USD: [unit('dollar'), unit('cent')],
  GBP: [unit('livre sterling', 'livres sterling', true), unit('penny', 'pence')], CHF: [unit('franc suisse', 'francs suisses'), unit('centime')],
  MAD: [unit('dirham'), unit('centime')], DZD: [unit('dinar algérien', 'dinars algériens'), unit('centime')],
  LYD: [unit('dinar libyen', 'dinars libyens'), unit('dirham')], AED: [unit('dirham'), unit('fils', 'fils')],
  CNY: [unit('yuan'), unit('fen', 'fens')], CAD: [unit('dollar canadien', 'dollars canadiens'), unit('cent')],
};

function counted(n: number, u: Unit): string {
  let words = numberInWords(n);
  if (u.feminine) words = words.replace(/\bun$/, 'une');
  const name = n > 1 ? u.many : u.one;
  // « un million de dinars », « deux milliards d’euros »
  const link = /(million|milliard|billion)s?$/.test(words) ? (/^[aeiouéè]/i.test(name) ? 'd’' : 'de ') : '';
  return `${words} ${link || ''}${name}`;
}

/**
 * « onze mille six cent cinquante-cinq dinars et cinq cent cinquante-six millimes » (sans majuscule ni point final).
 * Devise inconnue : le code de la devise suivi de la fraction en chiffres, sans inventer de nom d'unité.
 */
export function amountInWords(amountMinor: number, currency = 'TND', decimals = 3): string {
  if (!Number.isSafeInteger(amountMinor)) throw new RangeError('Montant entier attendu (plus petite unité de la devise)');
  const sign = amountMinor < 0 ? 'moins ' : ''; const abs = Math.abs(amountMinor);
  const base = 10 ** decimals; const whole = Math.floor(abs / base); const fraction = abs % base;
  const known = CURRENCIES[currency.toUpperCase()];
  // Les noms de subdivision ne sont employés que si la précision paramétrée est celle de la devise
  const standard = currency.toUpperCase() === 'TND' || currency.toUpperCase() === 'LYD' ? 3 : 2;
  if (!known || (decimals !== standard && decimals !== 0)) {
    return `${sign}${numberInWords(whole)} ${currency.toUpperCase()}${fraction ? ` et ${String(fraction).padStart(decimals, '0')}/${base}` : ''}`;
  }
  const [major, minor] = known;
  if (!fraction) return `${sign}${counted(whole, major)}`;
  if (!whole) return `${sign}${counted(fraction, minor)}`;
  return `${sign}${counted(whole, major)} et ${counted(fraction, minor)}`;
}
