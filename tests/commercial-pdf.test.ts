/** Modèles PDF des devis et factures de vente : montant en toutes lettres, contenu imprimé, pied de page bancaire, pagination, droits. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { binaryParser, login, makeUser, pdfText, setupDb, teardownDb } from './helpers.js';
import { J, api, line, logisticsCompany, plusDays, quoteBody, salesCompany, sendQuote, type Ctx, type LCtx } from './sales.helpers.js';
import { amountInWords } from '../src/utils/amount-in-words.js';

let A: LCtx, B: Ctx;
beforeAll(async () => { await setupDb(); A = await logisticsCompany('Machimex Accélérateur des Industries', 'admin@pdfa.test'); B = await salesCompany('Beta', 'admin@pdfb.test'); });
afterAll(teardownDb);

const bin = async (url: string, c: Ctx = A) => { const r = await api().get(`/api/v1${url}`).set('Authorization', `Bearer ${c.token}`).buffer().parse(binaryParser); expect(r.status, url).toBe(200); return r; };
const pdf = async (url: string, c: Ctx = A) => (await bin(url, c)).body as Buffer;
const textOf = async (url: string, c: Ctx = A) => pdfText(await pdf(url, c));
const flat = (t: string) => t.replace(/\u00a0/g, ' ');
/** Texte continu : les retours à la ligne du PDF sont des césures de mise en page. */
const joined = (t: string) => flat(t).replace(/\n/g, ' ');
const money = (minor: number, dec = 3) => (minor / 10 ** dec).toLocaleString('fr-FR', { minimumFractionDigits: dec, maximumFractionDigits: dec }).replace(/[\u202f\u00a0]/g, ' ');
const pagesOf = (b: Buffer) => (b.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length;
const ok = (r: { status: number; body: any }, status = 201) => { expect(r.status, JSON.stringify(r.body)).toBe(status); return r.body; };
const quote = async (lines: object[] = [line(A.products.a19)], extra: object = {}, c: Ctx = A) => ok(await c.j.post('/quotations', quoteBody(c, lines, extra)));
const invoice = async (lines: object[] = [line(A.products.a19)], extra: object = {}) => {
  const d = ok(await A.j.post('/invoices', { customerId: A.customerId, lines, ...extra })); return ok(await A.j.post(`/invoices/${d.id}/validate`), 200);
};
const bankAccount = async (c: Ctx, extra: object) => ok(await c.j.post('/treasury/accounts', { type: 'bank', openingBalanceMinor: 987_654_321, ...extra }));

describe('montant en toutes lettres', () => {
  it.each<[number, string]>([
    [0, 'zéro dinar'], [1, 'un millime'], [500, 'cinq cents millimes'], [1000, 'un dinar'], [2001, 'deux dinars et un millime'], [21_000, 'vingt et un dinars'],
    [71_000, 'soixante et onze dinars'], [80_000, 'quatre-vingts dinars'], [81_000, 'quatre-vingt-un dinars'], [91_000, 'quatre-vingt-onze dinars'], [99_000, 'quatre-vingt-dix-neuf dinars'],
    [100_000, 'cent dinars'], [200_000, 'deux cents dinars'], [201_000, 'deux cent un dinars'], [1_000_000, 'mille dinars'], [80_000_000, 'quatre-vingt mille dinars'], [200_000_000, 'deux cent mille dinars'],
    [11_655_556, 'onze mille six cent cinquante-cinq dinars et cinq cent cinquante-six millimes'], [14_285_500, 'quatorze mille deux cent quatre-vingt-cinq dinars et cinq cents millimes'],
    [1_000_000_000, 'un million de dinars'], [1_000_001_000, 'un million un dinars'], [2_500_000_000_000, 'deux milliards cinq cents millions de dinars'],
  ])('dinar tunisien : %i', (minor, words) => expect(amountInWords(minor, 'TND', 3)).toBe(words));
  it('autres devises et précisions', () => {
    expect(amountInWords(123_456, 'EUR', 2)).toBe('mille deux cent trente-quatre euros et cinquante-six centimes');
    expect(amountInWords(101, 'EUR', 2)).toBe('un euro et un centime');
    expect(amountInWords(100_000_000, 'EUR', 2)).toBe('un million d’euros');
    expect(amountInWords(2_100, 'GBP', 2)).toBe('vingt et une livres sterling');
    expect(amountInWords(5_025, 'USD', 2)).toBe('cinquante dollars et vingt-cinq cents');
    expect(amountInWords(1_250, 'XOF', 0)).toBe('mille deux cent cinquante XOF');
    expect(amountInWords(1_205, 'SEK', 2)).toBe('douze SEK et 05/100');
    expect(() => amountInWords(1.5)).toThrow();
  });
});

describe('devis : contenu imprimé', () => {
  it('un article : titre, encadrés, huit colonnes dans l’ordre, montants du moteur et texte en lettres', async () => {
    const q = await quote(); const t = await textOf(`/quotations/${q.id}/pdf`); const lines = flat(t).split('\n');
    const i = lines.indexOf('Pos.'); expect(lines.slice(i, i + 8)).toEqual(['Pos.', 'Référence', 'Désignation', 'Qté', 'P.U. HT', 'Rem.%', 'TVA', 'Total HT']);
    expect(lines).toEqual(expect.arrayContaining(['DEVIS', q.number, 'Version :  1', 'Client', 'Client Test', '10', 'A19', 'Montants en DT', 'Total HT', 'Total TVA', 'Total TTC']));
    expect(lines).not.toContain('Livraison'); // aucune adresse choisie : rien n'est inventé
    expect(lines).not.toContain('Page 1 / 1');
    expect(joined(t)).toContain('Arrêté la présente pièce à la somme de cent dix-neuf dinars.');
    expect(joined(t)).toContain(`Valable jusqu’au :`); expect(t).not.toMatch(/undefined|null|NaN/);
  });
  it('plusieurs TVA, remises de ligne et supplémentaire : chaque montant est celui du serveur', async () => {
    const q = await quote([line(A.products.a19, 3, { discountPct: 5 }), line(A.products.b13, 2), line(A.products.c7, 7, { discountPct: 12.5 })], { globalDiscountMinor: 12_345 });
    const t = await textOf(`/quotations/${q.id}/pdf`); const lines = flat(t).split('\n'); const x = q.totals;
    for (const amount of [x.totalHtMinor, x.totalVatMinor, x.totalTtcMinor, ...x.vatGroups.map((g: { vatMinor: number }) => g.vatMinor), ...q.lines.map((l: { netHtMinor: number }) => l.netHtMinor)]) expect(lines).toContain(money(amount));
    for (const g of x.vatGroups) expect(lines).toContain(`TVA ${g.ratePct} % (base ${money(g.baseMinor)})`);
    expect(lines).toContain(`- ${money(x.lineDiscountsMinor)}`); expect(lines).toContain(`- ${money(x.globalDiscountMinor)}`);
    expect(lines).toEqual(expect.arrayContaining(['Remises sur les lignes', 'Remise supplémentaire', '5 %', '12,5 %', '–', '10', '20', '30']));
    expect(joined(t)).toContain(`somme de ${amountInWords(x.totalTtcMinor, 'TND', 3)}.`);
  });
  it('délai, conditions longues et désignation très longue : tout est imprimé', async () => {
    const terms = `Acompte de 50 % à la commande, solde avant expédition. ${'Les prix sont fermes pendant la durée de validité. '.repeat(8)}Fin des conditions.`;
    const designation = `Centre d’usinage ${'à commande numérique avec table élargie et lubrification centralisée '.repeat(3)}FINDES`.slice(0, 300);
    const q = await quote([line(A.products.a19, 1, { designation })], { paymentTerms: terms, paymentTermsCustom: true, deliveryTime: 'Mars 2027' });
    const t = joined(await textOf(`/quotations/${q.id}/pdf`));
    expect(t).toContain('Délai de livraison :  Mars 2027'); expect(t).toContain('Conditions de paiement : '); expect(t).toContain('Fin des conditions.');
    for (const w of designation.split(/\s+/).slice(-3)) expect(t).toContain(w);
  });
  it('client incomplet et client exonéré : champs absents omis, exonération mentionnée', async () => {
    const bare = ok(await A.j.post('/customers', { name: 'Client Nu' })).id;
    const q = ok(await A.j.post('/quotations', { ...quoteBody(A, [line(A.products.a19, 1, { vatCode: 'EXO' })]), customerId: bare }));
    const t = flat(await textOf(`/quotations/${q.id}/pdf`));
    expect(t).not.toMatch(/undefined|null|Tél :|Email : client|M\.F : CT/); expect(t.split('\n')).toEqual(expect.arrayContaining(['Client Nu', 'Exonéré', `Exonéré (base ${money(q.totals.totalHtMinor)})`]));
  });
  it('plusieurs adresses de livraison : celle choisie est imprimée et reste figée', async () => {
    const add = async (body: object) => ok(await A.j.post(`/customers/${A.customerId}/delivery-addresses`, body)).deliveryAddresses.at(-1).id as string;
    await add({ label: 'Siège Tunis', street: 'Rue de Rome', city: 'Tunis', country: 'Tunisie' });
    const second = await add({ label: 'Usine Zaghouan', street: 'Zone industrielle Bir Mcherga', city: 'Zaghouan', postalCode: '1193', country: 'Tunisie', contactName: 'M. Responsable' });
    const q = await quote(undefined, { deliveryAddressId: second });
    ok(await A.j.put(`/customers/${A.customerId}/delivery-addresses/${second}`, { street: 'Nouvelle rue', label: 'Autre libellé' }), 200);
    const t = flat(await textOf(`/quotations/${q.id}/pdf`));
    expect(t.split('\n')).toEqual(expect.arrayContaining(['Livraison', 'Usine Zaghouan', 'Zone industrielle Bir Mcherga', '1193 Zaghouan, Tunisie', 'Contact : M. Responsable']));
    expect(t).not.toContain('Nouvelle rue'); expect(t).not.toContain('Rue de Rome');
  });
});

describe('facture', () => {
  it('échéance, timbre et net à payer distincts du TTC ; texte en lettres sur le TTC', async () => {
    const rule = ok(await A.j.post('/fiscal/rules', { kind: 'stamp', code: 'TS', effectiveFrom: '2000-01-01', stamp: { amountMinor: 1_000, docTypes: ['invoice'] } })); await A.j.post(`/fiscal/rules/${rule.id}/validate`);
    const v = await invoice([line(A.products.a19, 2), line(A.products.c7, 1)], { paymentTerms: '40 % à la commande', paymentTermsCustom: true, schedule: [{ dueDate: plusDays(1), percent: 40 }, { dueDate: plusDays(45), percent: 60 }] });
    const r = await bin(`/invoices/${v.id}/pdf`); expect(r.headers['content-disposition']).toBe(`attachment; filename="${v.number}.pdf"`);
    const t = pdfText(r.body as Buffer); const lines = flat(t).split('\n');
    expect(lines).toEqual(expect.arrayContaining(['FACTURE', v.number, 'Total TTC', money(v.totals.totalTtcMinor), 'Timbre fiscal', money(v.totals.stampMinor), 'Net à payer (DT)', money(v.totals.totalPayableMinor)]));
    expect(lines).toContain(`Échéance :  ${new Date(plusDays(45)).toLocaleDateString('fr-FR', { timeZone: 'UTC' })}`); expect(lines).toContain('Échéancier : '); expect(lines.some((l) => l.startsWith('Version'))).toBe(false);
    expect(joined(t)).toContain(`Arrêté la présente facture à la somme de ${amountInWords(v.totals.totalTtcMinor, 'TND', 3)}.`);
    expect(joined(t)).toContain('Conditions de paiement :  40 % à la commande');
  });
  it('brouillon : mention BROUILLON ; proforma et avoir conservent leur modèle', async () => {
    const d = ok(await A.j.post('/invoices', { customerId: A.customerId, lines: [line(A.products.a19)] }));
    expect((await textOf(`/invoices/${d.id}/pdf`)).split('\n')).toContain('BROUILLON');
    const p = ok(await A.j.post('/proformas', quoteBody(A, [line(A.products.a19)])));
    const old = await pdf(`/proformas/${p.id}/pdf`); expect(old.toString('latin1')).not.toContain('Carlito'); expect(pdfText(old)).not.toContain('Arr\xeat\xe9');
    const v = await invoice(); const credit = ok(await A.j.post(`/invoices/${v.id}/credit-note`, { reason: 'Erreur de prix' }));
    const note = await pdf(`/invoices/${credit.id}/pdf`); expect(note.toString('latin1')).not.toContain('Carlito'); expect(pdfText(note)).toContain('FACTURE D');
  });
});

describe('société, second téléphone et pied de page bancaire', () => {
  it('réglages modifiables ; coordonnées bancaires du compte choisi, sans solde ; champs absents omis', async () => {
    const before = await quote(); expect(await textOf(`/quotations/${before.id}/pdf`)).not.toContain('RIB');
    ok(await A.j.put('/companies/current', { address: 'Route de test km 4', phone: '+216 70 000 001', phone2: '+216 70 000 002', email: 'ventes@societe.test', taxId: '0000000A/B/M/000' }), 200);
    const full = await bankAccount(A, { code: 'BQ1', name: 'Compte principal', bankName: 'Banque de Test', rib: '00 000 0000000000000 00', iban: 'TN00 0000 0000 0000 0000 0000', bic: 'testtntt' });
    expect(full.bic).toBe('TESTTNTT');
    const partial = await bankAccount(A, { code: 'BQ2', name: 'Second compte', bankName: 'Autre Banque', rib: '11 111' });
    expect((await A.j.post('/treasury/accounts', { type: 'bank', code: 'BQ3', name: 'Faux BIC', bic: 'abc' })).status).toBe(422);
    const list = ok(await A.j.get('/settings/document-bank-accounts'), 200);
    expect(list).toHaveLength(2); expect(JSON.stringify(list)).not.toMatch(/balance|987654321/);
    ok(await A.j.put('/settings', { documentBankAccountId: full.id }), 200);
    const t = flat(await textOf(`/quotations/${before.id}/pdf`));
    expect(t.split('\n')).toEqual(expect.arrayContaining(['Téléphone : +216 70 000 001 , +216 70 000 002', 'Adresse : Route de test km 4', 'M.F : 0000000A/B/M/000', 'BANQUE DE TEST', 'RIB : ', '00 000 0000000000000 00', 'IBAN : ', 'TN00 0000 0000 0000 0000 0000', 'CODE BIC : ', 'TESTTNTT']));
    expect(t).not.toMatch(/987 654|Compte principal/);
    ok(await A.j.put('/settings', { documentBankAccountId: partial.id }), 200);
    const p = flat(await textOf(`/quotations/${before.id}/pdf`)); expect(p).toContain('AUTRE BANQUE'); expect(p).not.toMatch(/IBAN|CODE BIC|undefined|null/);
    ok(await A.j.put(`/treasury/accounts/${partial.id}`, { rib: '' }), 200); expect(await textOf(`/quotations/${before.id}/pdf`)).not.toContain('RIB');
    ok(await A.j.put('/settings', { documentBankAccountId: null }), 200); expect(await textOf(`/quotations/${before.id}/pdf`)).not.toContain('AUTRE BANQUE');
    ok(await A.j.put('/companies/current', { phone2: '' }), 200); expect(await textOf(`/quotations/${before.id}/pdf`)).not.toContain('70 000 002');
  });
  it('isolation : le compte d’une autre société est refusé ; chaque société imprime les siennes ; logo réservé', async () => {
    const other = await bankAccount(B, { code: 'BQB', name: 'Banque B', bankName: 'Banque Beta', rib: '22 222' });
    expect((await A.j.put('/settings', { documentBankAccountId: other.id })).status).toBe(400);
    expect(JSON.stringify((await A.j.get('/settings/document-bank-accounts')).body)).not.toContain('Beta');
    ok(await B.j.put('/settings', { documentBankAccountId: other.id }), 200);
    const qb = await quote([line(B.products.a19)], {}, B); const b = await pdf(`/quotations/${qb.id}/pdf`, B);
    expect(pdfText(b)).toContain('BANQUE BETA'); expect(pdfText(b)).not.toContain('Machimex');
    const qa = await quote(); const a = await pdf(`/quotations/${qa.id}/pdf`);
    expect(a.toString('latin1')).toContain('/Subtype /Image'); expect(b.toString('latin1')).not.toContain('/Subtype /Image');
    ok(await A.j.put('/companies/current', { printLogo: false }), 200); expect((await pdf(`/quotations/${qa.id}/pdf`)).toString('latin1')).not.toContain('/Subtype /Image');
    ok(await A.j.put('/companies/current', { printLogo: true }), 200);
    expect((await api().get(`/api/v1/quotations/${qa.id}/pdf`).set('Authorization', `Bearer ${B.token}`)).status).toBe(404);
  });
  it('droits : consultation des devis et factures exigée', async () => {
    const q = await quote(); const v = await invoice();
    await makeUser(A.companyId, 'stock@pdfa.test', ['products:view']); const { token } = await login('stock@pdfa.test');
    for (const url of [`/quotations/${q.id}/pdf`, `/invoices/${v.id}/pdf`, '/settings/document-bank-accounts']) expect((await J(token).get(url)).status, url).toBe(403);
    expect((await api().get(`/api/v1/invoices/${v.id}/pdf`)).status).toBe(401);
  });
  it('une version envoyée conserve son PDF archivé à l’identique', async () => {
    const q = await quote(); ok(await sendQuote(A.j, q.id), 200); const first = await pdf(`/quotations/${q.id}/versions/1/pdf`);
    ok(await A.j.put('/companies/current', { address: 'Adresse changée après envoi' }), 200);
    expect((await pdf(`/quotations/${q.id}/versions/1/pdf`)).equals(first)).toBe(true);
    const named = await bin(`/quotations/${q.id}/pdf`); expect(named.headers['content-disposition']).toBe(`attachment; filename="${q.number}.pdf"`); expect((named.body as Buffer).equals(first)).toBe(true);
  });
});

describe('autre devise de base', () => {
  it('deux décimales, symbole et unités de la devise', async () => {
    const C = await salesCompany('Gamma', 'admin@pdfc.test');
    ok(await C.j.put('/settings', { baseCurrency: 'EUR', currencies: [{ code: 'EUR', name: 'Euro', symbol: '€', decimals: 2 }] }), 200);
    const q = await quote([line(C.products.a19, 1, { unitPriceMinor: 123_456 })], {}, C); const t = await textOf(`/quotations/${q.id}/pdf`, C);
    expect(flat(t).split('\n')).toEqual(expect.arrayContaining(['Montants en €', money(q.totals.totalTtcMinor, 2)]));
    expect(joined(t)).toContain(amountInWords(q.totals.totalTtcMinor, 'EUR', 2));
  });
});

describe('documents de plusieurs pages', () => {
  it.each([1, 5, 10, 20, 50, 100])('%i lignes : positions complètes, totaux une seule fois, pagination', async (n) => {
    const q = await quote(Array.from({ length: n }, (_, i) => line(A.products.a19, 1, { designation: `Pièce détachée n° ${i + 1}` })), { deliveryTime: '3 semaines', paymentTerms: '30 jours', paymentTermsCustom: true });
    const b = await pdf(`/quotations/${q.id}/pdf`); const t = flat(pdfText(b)); const lines = t.split('\n'); const pages = pagesOf(b);
    for (let i = 1; i <= n; i++) { expect(lines.filter((l) => l === `Pièce détachée n° ${i}`)).toHaveLength(1); expect(lines).toContain(String(i * 10)); }
    expect(lines.filter((l) => l === 'Total TTC')).toHaveLength(1); expect(lines.filter((l) => l === 'DEVIS')).toHaveLength(1);
    if (n <= 5) expect(pages).toBe(1);
    if (n >= 50) expect(pages).toBeGreaterThan(1);
    if (pages > 1) {
      for (let i = 1; i <= pages; i++) expect(lines).toContain(`Page ${i} / ${pages}`);
      expect(lines.filter((l) => l.includes('(suite)'))).toHaveLength(pages - 1);
      expect(lines.indexOf('Total TTC')).toBeGreaterThan(lines.indexOf(`Pièce détachée n° ${n}`));
    } else expect(t).not.toContain('Page 1 /');
  });
});
