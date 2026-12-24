import { BaseService } from './baseService.js';
import type { BatchRequest, BatchResult } from '../types.js';

export class BatchService extends BaseService {
  /**
   * Buat, ubah, dan hapus record lintas koleksi dalam SATU transaksi: semua
   * tersimpan atau tidak ada sama sekali. Maksimal 200 operasi; SDK sengaja
   * tidak memecah daftar yang lebih panjang karena atomisitasnya akan hilang.
   */
  async send(requests: BatchRequest[]): Promise<BatchResult[]> {
    const res = await this.request<{ results: BatchResult[] }>(
      `api/p/${this.client.projectId}/batch`,
      { method: 'POST', body: { requests } }
    );
    return res.results;
  }
}
