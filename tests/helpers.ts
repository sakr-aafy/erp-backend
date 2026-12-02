import mongoose from 'mongoose';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { connectDb } from '../src/config/db.js';
import { createCompanyWithAdmin } from '../src/modules/companies/company.service.js';
import { Role } from '../src/models/role.model.js';
import { User } from '../src/models/user.model.js';
import { hashPassword } from '../src/services/password.service.js';

export const app = createApp();
export const PWD = 'Str0ng#Passw0rd';

export async function setupDb() {
  await connectDb();
  await mongoose.connection.dropDatabase();
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()));
}
export const teardownDb = () => mongoose.disconnect();

export async function makeCompany(name: string, adminEmail: string, platform = false) {
  const r = await createCompanyWithAdmin({ company: { name }, admin: { name: `Admin ${name}`, username: 'admin', email: adminEmail, password: PWD, isPlatformAdmin: platform } });
  return { companyId: r.company._id, adminId: r.user._id, adminRoleId: r.role._id };
}
export async function makeUser(companyId: mongoose.Types.ObjectId, email: string, permissions: string[]) {
  const role = await Role.create({ companyId, name: `role-${email}`, permissions });
  const user = await User.create({ companyId, roleId: role._id, name: email, username: email.split('@')[0]!, email, passwordHash: await hashPassword(PWD) });
  return { user, role };
}
export async function login(email: string, password = PWD) {
  const res = await request(app).post('/api/v1/auth/login').send({ email, password });
  return { res, token: res.body.accessToken as string, cookie: (res.headers['set-cookie'] as unknown as string[] | undefined)?.[0] };
}
export const authed = (token: string) => ({ Authorization: `Bearer ${token}` });

export const binaryParser = (res: any, cb: (e: Error | null, b: Buffer) => void) => {
  const chunks: Buffer[] = []; res.on('data', (c: Buffer) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks)));
};
export async function parseXlsx(buf: Buffer) {
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf as never);
  const ws = wb.worksheets[0]!; const rows: string[][] = [];
  ws.eachRow((r) => rows.push((r.values as unknown[]).slice(1).map((v) => (v == null ? '' : String(v)))));
  return rows;
}
/** Société + administrateur + connexion ; renvoie un jeton. */
export async function companyWithAdmin(name: string, email: string) {
  const c = await makeCompany(name, email);
  const { token } = await login(email);
  return { ...c, token };
}

import { FiscalRule } from '../src/models/fiscal-rule.model.js';
/** Insère des règles de TVA VALIDÉES (les tests simulent l'action d'un comptable) — jamais présentes par défaut. */
export async function seedVat(companyId: mongoose.Types.ObjectId, rules: { code: string; ratePct?: number; regime?: 'taxable' | 'zero' | 'exempt' | 'suspended'; from?: string; active?: boolean }[]) {
  for (const r of rules) {
    await FiscalRule.create({ companyId, kind: 'vat', code: r.code, effectiveFrom: new Date(r.from ?? '2000-01-01'), status: 'validated', validatedAt: new Date(), active: r.active ?? true,
      vat: { regime: r.regime ?? 'taxable', ratePct: r.ratePct ?? 0 } });
  }
}

/**
 * Extrait le texte d'un PDF non compressé (pdfkit en test) : une ligne par opérateur TJ. Les polices standard écrivent des
 * octets Latin-1 ; les polices incorporées écrivent des numéros de glyphes, traduits par leur table ToUnicode.
 */
export function pdfText(buf: Buffer): string {
  const raw = buf.toString('latin1');
  const objects = new Map([...raw.matchAll(/(?:^|\n)(\d+) 0 obj\r?\n([\s\S]*?)\r?\nendobj/g)].map((m) => [m[1]!, m[2]!]));
  const utf16 = (hex: string) => (hex.match(/.{4}/g) ?? []).map((h) => String.fromCharCode(parseInt(h, 16))).join('');
  const cmaps = new Map<string, Map<number, string>>();
  for (const r of raw.matchAll(/\/(F\d+) (\d+) 0 R/g)) {
    const ref = /\/ToUnicode (\d+) 0 R/.exec(objects.get(r[2]!) ?? '')?.[1]; if (!ref) continue;
    const map = new Map<number, string>();
    for (const block of (objects.get(ref) ?? '').matchAll(/beginbfrange([\s\S]*?)endbfrange/g))
      for (const range of block[1]!.matchAll(/<([0-9a-fA-F]+)>\s*<[0-9a-fA-F]+>\s*\[([^\]]*)\]/g))
        [...range[2]!.matchAll(/<([0-9a-fA-F ]+)>/g)].forEach((u, i) => map.set(parseInt(range[1]!, 16) + i, utf16(u[1]!.replace(/ /g, '')))); // une ligature donne plusieurs caractères
    cmaps.set(r[1]!, map);
  }
  const out: string[] = []; let font = '';
  for (const m of raw.matchAll(/\/(F\d+) [\d.]+ Tf|\[([^\]]*)\]\s*TJ/g)) {
    if (m[1]) { font = m[1]; continue; }
    const map = cmaps.get(font);
    out.push([...m[2]!.matchAll(/<([0-9a-fA-F]*)>/g)].map((h) => (map ? (h[1]!.match(/.{4}/g) ?? []).map((g) => map.get(parseInt(g, 16)) ?? '').join('') : Buffer.from(h[1]!, 'hex').toString('latin1'))).join(''));
  }
  return out.join('\n');
}
