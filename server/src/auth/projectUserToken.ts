// ============================================================================
// Verifikasi access token END USER + status akunnya saat ini.
//
// JWT stateless tetap sah sampai `exp` (15 menit) walau admin sudah
// menonaktifkan atau menghapus user-nya — Ops-15 hanya memblokir penerbitan
// token BARU (login/refresh). Helper ini menambah satu lookup PK ke
// `_auth_users` sehingga token milik akun disabled/terhapus langsung ditolak
// di setiap request, bukan baru setelah token kedaluwarsa.
//
// Pakai ini (bukan verifyToken mentah) di semua route project yang menerima
// Bearer token end user.
// ============================================================================

import { verifyToken, type VerifyResult } from './jwt.js';
import { getProjectDb } from '../core/projectDbManager.js';

export async function verifyProjectUserToken(token: string, projectId: string): Promise<VerifyResult> {
  const result = await verifyToken(token, projectId);
  if (!result.valid || !result.payload) return result;

  let row: { disabled?: number } | undefined;
  try {
    // SELECT * (bukan `disabled`): DB lama yang belum termigrasi kolom
    // disabled tetap terbaca — kolom hilang = tidak disabled.
    row = getProjectDb(projectId)
      .prepare('SELECT * FROM _auth_users WHERE id = ?')
      .get(String(result.payload.sub ?? '')) as { disabled?: number } | undefined;
  } catch {
    return { valid: false, reason: 'invalid-claims' }; // project / tabel user tidak ada
  }
  if (!row) return { valid: false, reason: 'invalid-claims' }; // user sudah dihapus
  if (row.disabled === 1) return { valid: false, reason: 'disabled' };
  return result;
}
