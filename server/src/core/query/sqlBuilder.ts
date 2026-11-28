// ============================================================================
// M04 TAHAP 3: SQL BUILDER — dari AST ke SQL + params
//
// Berjalan menuruni pohon AST, membangun klausa WHERE dengan nilai yang
// SELALU dipisahkan ke array params (parameter binding).
//
// INILAH jantung keamanan: karena nilai tidak pernah menyentuh string SQL,
// SQL injection menjadi MUSTAHIL secara struktural — bukan karena kita
// "berhati-hati", tapi karena arsitekturnya memang tidak memungkinkan.
// ============================================================================

import { AstNode, ComparisonNode } from './parser.js';
import { FieldDefinition } from '../fieldTypes.js';

export interface SqlResult {
  where: string;
  params: (string | number | boolean | null)[];
}

// ─── M11: konteks @request ───────────────────────────────────────────────────
// Nilai yang boleh dipakai rule. Diberikan oleh pemanggil (records.ts)
// setelah verifikasi JWT. Kalau user belum login → auth = null → rule yang
// merujuk @request.auth.* menghasilkan 1=0 (default aman).

export interface RequestContext {
  auth: { id: string; email: string; verified?: boolean } | null;
}

// ─── `~` / `!~`: satu semantik untuk SQL (list) dan JS (view/update/delete) ──
// Kontrak (docs/api-reference.md): `field ~ "kata"` = SUBSTRING literal.
// `%` dan `_` di nilai di-escape supaya tidak menjadi wildcard LIKE — dulu
// `title ~ "a_b"` cocok dengan "axb" di LIST tetapi tidak di VIEW.
// Case-insensitive hanya untuk ASCII, persis perilaku LIKE bawaan SQLite.

export function likeContainsPattern(value: unknown): string {
  const escaped = String(value ?? '').replace(/[\\%_]/g, (c) => `\\${c}`);
  return `%${escaped}%`;
}

function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

export function likeContains(haystack: unknown, needle: unknown): boolean {
  return asciiLower(String(haystack)).includes(asciiLower(String(needle ?? '')));
}

/** Sisi kondisi berupa referensi `@...` (resolve lewat resolveRequestValue). */
export function isRequestRef(v: unknown): v is string {
  return typeof v === 'string' && v.startsWith('@');
}

// Dipakai BERSAMA oleh rules.ts (in-memory) dan walkComparison (kondisi
// konstan @request) — satu semantik perbandingan untuk semua jalur.
/**
 * Semantik perbandingan MENIRU SQL agar konsisten dengan jalur LIST:
 *  - NULL/undefined di sisi data → false (SQL UNKNOWN — baris tidak lolos)
 *  - `= null` / `!= null` → IS NULL / IS NOT NULL
 *  - `~` / `!~` → LIKE / NOT LIKE (case-insensitive, sesuai SQLite ASCII)
 *  - bool dibandingkan sebagai 1/0 (cara SQLite menyimpannya)
 *  - `?op` (any-match) → minimal satu elemen array cocok
 */
export function evalComparison(left: unknown, op: string, right: unknown): boolean {
  if (op.startsWith('?')) {
    const base = op.slice(1);
    const arr = Array.isArray(left) ? left : [];
    // Negasi any-match = "TIDAK ADA elemen yang cocok" (NOT EXISTS di SQL)
    if (base === '!=') return !arr.some((el) => evalComparison(el, '=', right));
    if (base === '!~') return !arr.some((el) => evalComparison(el, '~', right));
    return arr.some((el) => evalComparison(el, base, right));
  }

  const isNull = (v: unknown) => v === null || v === undefined;
  switch (op) {
    case '=':
      if (right === null) return isNull(left);
      if (isNull(left)) return false;
      return looseEq(left, right);
    case '!=':
      if (right === null) return !isNull(left);
      if (isNull(left)) return false;
      return !looseEq(left, right);
    case '>':
      return cmpNum(left, right) > 0;
    case '>=':
      return cmpNum(left, right) >= 0;
    case '<':
      return cmpNum(left, right) < 0;
    case '<=':
      return cmpNum(left, right) <= 0;
    case '~':
      if (isNull(left)) return false;
      return likeContains(left, right);
    case '!~':
      if (isNull(left)) return false;
      return !likeContains(left, right);
    default:
      return false;
  }
}

function looseEq(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  const an = typeof a === 'boolean' ? (a ? 1 : 0) : a;
  const bn = typeof b === 'boolean' ? (b ? 1 : 0) : b;
  return typeof an === 'number' && typeof bn === 'number' && an === bn;
}

function cmpNum(left: unknown, right: unknown): number {
  // NULL di salah satu sisi → false (SQL NULL), bukan Number(null) = 0
  if (left === null || left === undefined || right === null || right === undefined) return NaN;
  const l = typeof left === 'boolean' ? (left ? 1 : 0) : Number(left);
  const r = typeof right === 'boolean' ? (right ? 1 : 0) : Number(right);
  if (!Number.isFinite(l) || !Number.isFinite(r)) return NaN; // semua perbandingan → false
  return l - r;
}

export function resolveRequestValue(path: string, ctx: RequestContext | undefined): string | number | boolean | null {
  // Hanya @request.* yang dikenali — @ lain ditolak (bukan error crash,
  // tapi null → 1=0, default aman).
  if (!path.startsWith('@request.')) return null;

  const parts = path.slice('@request.'.length).split('.');

  // @request.auth.<field>
  if (parts[0] === 'auth') {
    if (!ctx?.auth) return null; // belum login → null → 1=0 (aman)
    const key = parts.slice(1).join('.');
    const val = (ctx.auth as unknown as Record<string, unknown>)[key];
    if (val === undefined) return null;
    return val as string | number | boolean | null;
  }

  return null; // @request.data.* nanti (M11 lanjutan); lainnya → null
}

/**
 * Membangun klausa WHERE dari AST.
 * @param ast     — pohon hasil parser
 * @param fields  — skema collection (untuk validasi nama field)
 * @param reqCtx  — M11: konteks @request (auth user yang sedang login)
 */
export function buildWhere(ast: AstNode, fields: FieldDefinition[], reqCtx?: RequestContext): SqlResult {
  const params: (string | number | boolean | null)[] = [];
  const validFieldNames = new Set(fields.map((f) => f.name));

  // Field sistem yang selalu boleh dipakai di filter
  for (const sys of ['id', 'created', 'updated']) {
    validFieldNames.add(sys);
  }

  function walk(node: AstNode): string {
    if (node.kind === 'logical') {
      const left = walk(node.left);
      const right = walk(node.right);
      return `(${left} ${node.operator} ${right})`;
    }

    // comparison node
    return walkComparison(node, params, validFieldNames, reqCtx);
  }

  const where = walk(ast);
  return { where, params };
}

// Operator yang sah untuk kondisi konstan `@request... OP nilai` (tanpa any-match).
const SUPPORTED_OPERATORS = new Set(['=', '!=', '>', '>=', '<', '<=', '~', '!~']);

function walkComparison(
  node: ComparisonNode,
  params: (string | number | boolean | null)[],
  validFieldNames: Set<string>,
  reqCtx?: RequestContext
): string {
  // ── M11: AT_IDENT di sisi FIELD (mis. @request.auth.id = "xyz") ──
  // KEDUA sisi adalah konstanta (request value + literal) → kondisi konstan:
  // dievaluasi di JS, hasilnya 1=1 atau 1=0 untuk SEMUA baris.
  // (Bukan perbandingan kolom! Salah umum: membalik ke `id = 'xyz'` — itu
  // akan memfilter baris berdasarkan id, bukan berdasarkan identitas requester.)
  //
  // Anonim: SETIAP kondisi yang merujuk @request = 1=0 (kondisi itu saja —
  // cabang OR lain tetap dievaluasi). Semantik identik evalRuleNode.
  if ((isRequestRef(node.field) || isRequestRef(node.value)) && !reqCtx?.auth) {
    return '1=0';
  }
  if (isRequestRef(node.field)) {
    if (!SUPPORTED_OPERATORS.has(node.operator)) {
      throw new Error(`Unsupported operator: '${node.operator}'`);
    }
    const reqVal = resolveRequestValue(node.field, reqCtx);
    const litVal = isRequestRef(node.value) ? resolveRequestValue(node.value, reqCtx) : node.value;
    if (isRequestRef(node.value) && litVal === null) return '1=0';
    return evalComparison(reqVal, node.operator, litVal) ? '1=1' : '1=0';
  }

  // ── M11: AT_IDENT di sisi VALUE (mis. user = @request.auth.id) ──
  let value = node.value;
  if (typeof value === 'string' && value.startsWith('@')) {
    value = resolveRequestValue(value, reqCtx);
  }

  // ── M11: @request resolve ke null (anon) + operator perbandingan ──
  // 1=0 = "tidak ada baris yang cocok" — default aman PocketBase.
  if (value === null && String(node.value ?? '').startsWith('@')) {
    return '1=0';
  }

  // node:sqlite tidak bisa mem-bind boolean (TypeError "cannot be bound").
  // Bool disimpan sebagai 1/0 — bandingkan dengan representasi yang sama.
  if (typeof value === 'boolean') value = value ? 1 : 0;

  // ── Lapis pertahanan #1: field harus ada di skema ──
  if (!validFieldNames.has(node.field)) {
    // AUD-2-04: jangan ikut membocorkan daftar field skema ke end user.
    throw new Error(`Field '${node.field}' does not exist in this collection`);
  }

  const col = `"${node.field}"`;

  // ── Operator mapping ──
  // M17a: operator ? (any-match) — untuk multi-value (array JSON/relation multi)
  if (node.operator.startsWith('?')) {
    const baseOp = node.operator.slice(1); // '=', '!=', '>', ...
    return anyMatchToSql(node.field, baseOp, value, params);
  }

  switch (node.operator) {
    case '=':
      if (value === null) return `${col} IS NULL`;
      params.push(value);
      return `${col} = ?`;
    case '!=':
      if (value === null) return `${col} IS NOT NULL`;
      params.push(value);
      return `${col} != ?`;
    case '>':
      params.push(value);
      return `${col} > ?`;
    case '>=':
      params.push(value);
      return `${col} >= ?`;
    case '<':
      params.push(value);
      return `${col} < ?`;
    case '<=':
      params.push(value);
      return `${col} <= ?`;
    case '~':
      // "mengandung" → LIKE %nilai% (wildcard di nilai di-escape)
      params.push(likeContainsPattern(value));
      return `${col} LIKE ? ESCAPE '\\'`;
    case '!~':
      params.push(likeContainsPattern(value));
      return `${col} NOT LIKE ? ESCAPE '\\'`;
    default:
      throw new Error(`Unsupported operator: '${node.operator}'`);
  }
}

// ─── API GABUNGAN: string filter → SQL + params ─────────────────────────────
// Inilah fungsi yang akan dipakai dunia luar. Tiga tahap dalam satu panggilan.

import { tokenize } from './lexer.js';
import { parse } from './parser.js';

export function filterToSql(filter: string, fields: FieldDefinition[], reqCtx?: RequestContext): SqlResult {
  const tokens = tokenize(filter);
  const ast = parse(tokens);
  return buildWhere(ast, fields, reqCtx);
}

// ─── M17a: any-match (?operator) via json_each ──────────────────────────────
// Field array (JSON string atau kolom array) diekspansi per elemen:
//   tags ?= "merah"  →  EXISTS (SELECT 1 FROM json_each("tags") WHERE value = ?)
// Semantik PocketBase: "?=" = AT LEAST ONE element cocok; "?!=" = TIDAK ADA
// yang cocok (all-not); ?~, elemen mengandung; dsb.
function anyMatchToSql(
  field: string,
  baseOp: string,
  value: unknown,
  params: (string | number | boolean | null)[]
): string {
  const col = `"${field}"`;

  // Normalisasi value untuk perbandingan elemen JSON
  let cmpValue: string | number | boolean | null;
  // Sama dengan `~` biasa: substring literal, wildcard di-escape.
  const likeValue = likeContainsPattern(value);
  if (typeof value === 'string') {
    cmpValue = value;
  } else if (typeof value === 'boolean') {
    // json_each mengembalikan JSON true/false sebagai 1/0; boolean JS juga
    // tidak bisa di-bind oleh node:sqlite.
    cmpValue = value ? 1 : 0;
  } else if (value === null || typeof value === 'number') {
    cmpValue = value as string | number | boolean;
  } else {
    cmpValue = JSON.stringify(value);
  }

  const inner = (cmp: string): string =>
    `EXISTS (SELECT 1 FROM json_each(${col}) WHERE json_each.type != 'object' AND json_each.${cmp})`;

  switch (baseOp) {
    case '=':
      params.push(cmpValue);
      return inner(`value = ?`);
    case '!=':
      // ?!= = TIDAK ADA elemen yang sama (NOT EXISTS)
      params.push(cmpValue);
      return `NOT EXISTS (SELECT 1 FROM json_each(${col}) WHERE json_each.value = ?)`;
    case '>':
      params.push(cmpValue);
      return inner(`value > ?`);
    case '>=':
      params.push(cmpValue);
      return inner(`value >= ?`);
    case '<':
      params.push(cmpValue);
      return inner(`value < ?`);
    case '<=':
      params.push(cmpValue);
      return inner(`value <= ?`);
    case '~':
      params.push(likeValue);
      return inner(`value LIKE ? ESCAPE '\\'`);
    case '!~':
      params.push(likeValue);
      return `NOT EXISTS (SELECT 1 FROM json_each(${col}) WHERE json_each.value LIKE ? ESCAPE '\\')`;
    default:
      throw new Error(`Unsupported any-match operator: '?${baseOp}'`);
  }
}
