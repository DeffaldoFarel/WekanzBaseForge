// ============================================================================
// M14b: TEST THUMBNAILS — parse format PocketBase + generate via Sharp
//
// PROOF yang dicari:
// 1. parseThumbSize: semua format valid + reject invalid
// 2. Generate thumb benar-benar menghasilkan gambar ukuran baru
// 3. Cache: generate kedua = baca disk (cepat), isi identik
// 4. isThumbable: hanya gambar; data.xyz → error ramah
// 5. deleteThumbs menghapus folder cache
// ============================================================================

import { test, describe } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import sharp from 'sharp';

import { parseThumbSize, isThumbable, getThumb, deleteThumbs, parseThumbFormat, thumbMime } from '../src/core/thumbs.js';

const TEST_DIR = path.join(os.tmpdir(), 'baseforge-m14b-tests');
process.env.STORAGE_DIR = path.join(TEST_DIR, `storage-${Date.now()}`);

// Gambar test 200x100 (lebar 2x tinggi) via Sharp — deterministic!
async function makeTestImage(width = 200, height = 100, color = { r: 30, g: 144, b: 255 }): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: color } }).png().toBuffer();
}

async function imageSize(buf: Buffer): Promise<{ width: number; height: number }> {
  const meta = await sharp(buf).metadata();
  return { width: meta.width ?? 0, height: meta.height ?? 0 };
}

describe('M14b: parseThumbSize (PocketBase format)', () => {
  test('M14b: format valid — 100x300, 100x300t/b/f, 0x300, 100x0', () => {
    assert.deepEqual(parseThumbSize('100x300'), { width: 100, height: 300, mode: '' });
    assert.deepEqual(parseThumbSize('100x300t'), { width: 100, height: 300, mode: 't' });
    assert.deepEqual(parseThumbSize('100x300b'), { width: 100, height: 300, mode: 'b' });
    assert.deepEqual(parseThumbSize('100x300f'), { width: 100, height: 300, mode: 'f' });
    assert.deepEqual(parseThumbSize('0x300'), { width: 0, height: 300, mode: '' });
    assert.deepEqual(parseThumbSize('100x0'), { width: 100, height: 0, mode: '' });
  });

  test('M14b: format invalid ditolak — abc, 0x0, 100, 100x, negatif', () => {
    assert.equal(parseThumbSize('abc'), null);
    assert.equal(parseThumbSize('0x0'), null);
    assert.equal(parseThumbSize('100'), null);
    assert.equal(parseThumbSize('100x'), null);
    assert.equal(parseThumbSize('-5x100'), null);
    assert.equal(parseThumbSize('100x300z'), null);
  });
});

describe('M14b: isThumbable', () => {
  test('M14b: hanya gambar yang didukung', () => {
    assert.equal(isThumbable('photo.JPG'), true);
    assert.equal(isThumbable('img.png'), true);
    assert.equal(isThumbable('anim.gif'), true);
    assert.equal(isThumbable('pic.webp'), true);
    assert.equal(isThumbable('doc.pdf'), false);
    assert.equal(isThumbable('data.xyz'), false);
    assert.equal(isThumbable('noext'), false);
  });
});

describe('M14b: getThumb (lazy generate + cache)', () => {
  test('M14b: 0x50 → tinggi 50, lebar proporsional (100)', async () => {
    const img = await makeTestImage(200, 100);
    const thumb = await getThumb('projT', 'rec1', 'photo.png', '0x50', img);
    const size = await imageSize(thumb);
    assert.equal(size.height, 50);
    assert.equal(size.width, 100, 'aspect ratio harus terjaga');
  });

  test('M14b: 50x0 → lebar 50, tinggi proporsional (25)', async () => {
    const img = await makeTestImage(200, 100);
    const thumb = await getThumb('projT', 'rec1', 'photo.png', '50x0', img);
    const size = await imageSize(thumb);
    assert.equal(size.width, 50);
    assert.equal(size.height, 25);
  });

  test('M14b: 40x40 → crop center jadi persegi', async () => {
    const img = await makeTestImage(200, 100);
    const thumb = await getThumb('projT', 'rec1', 'photo.png', '40x40', img);
    const size = await imageSize(thumb);
    assert.equal(size.width, 40);
    assert.equal(size.height, 40);
  });

  test('M14b: 40x40f → fit tanpa crop (40x20, preserve ratio)', async () => {
    const img = await makeTestImage(200, 100);
    const thumb = await getThumb('projT', 'rec1', 'photo.png', '40x40f', img);
    const size = await imageSize(thumb);
    assert.equal(size.width, 40);
    assert.equal(size.height, 20, 'fit: tinggi menyesuaikan ratio');
  });

  test('M14b: CACHE — request kedua menghasilkan bytes identik (baca disk)', async () => {
    const img = await makeTestImage(300, 300);
    const thumb1 = await getThumb('projC', 'rec2', 'avatar.jpg', '64x64', img);
    const thumb2 = await getThumb('projC', 'rec2', 'avatar.jpg', '64x64', img);
    assert.ok(thumb1.equals(thumb2), 'cache hit harus identik');

    // Verifikasi file cache benar-benar ada di disk
    const cachePath = path.join(process.env.STORAGE_DIR!, 'projC', 'thumbs_avatar.jpg', '64x64_avatar.jpg');
    assert.ok(fs.existsSync(cachePath), 'folder thumbs_<filename> harus ada');
  });

  test('M14b: thumbnail ukuran beda = file cache beda', async () => {
    const img = await makeTestImage(300, 300);
    const t1 = await getThumb('projC', 'rec2', 'avatar.jpg', '64x64', img);
    const t2 = await getThumb('projC', 'rec2', 'avatar.jpg', '32x32', img);
    const s1 = await imageSize(t1);
    const s2 = await imageSize(t2);
    assert.equal(s1.width, 64);
    assert.equal(s2.width, 32);
    // kedua cache ada
    assert.ok(fs.existsSync(path.join(process.env.STORAGE_DIR!, 'projC', 'thumbs_avatar.jpg', '64x64_avatar.jpg')));
    assert.ok(fs.existsSync(path.join(process.env.STORAGE_DIR!, 'projC', 'thumbs_avatar.jpg', '32x32_avatar.jpg')));
  });

  test('bucket thumbnails cannot reuse stale pixels after overwrite with same name and fileId', async () => {
    const red = await makeTestImage(80, 80, { r: 255, g: 0, b: 0 });
    const blue = await makeTestImage(80, 80, { r: 0, g: 0, b: 255 });
    const first = await getThumb('projVersion', 'file_with_id', 'shared.png', '32x32', red, 'file_with_id_v1.png');
    const second = await getThumb('projVersion', 'file_with_id', 'shared.png', '32x32', blue, 'file_with_id_v2.png');
    assert.ok(!first.equals(second), 'versioned cache must never serve pixels from the earlier owner');
    const firstColor = await sharp(first).raw().toBuffer({ resolveWithObject: true });
    const secondColor = await sharp(second).raw().toBuffer({ resolveWithObject: true });
    assert.ok(firstColor.data[0] > firstColor.data[2]);
    assert.ok(secondColor.data[2] > secondColor.data[0]);
  });

  test('foto ponsel yang disimpan miring ikut diputar', async () => {
    // Disimpan 200x100, tetapi harus ditampilkan tegak (EXIF orientation 6).
    const photo = await sharp(await makeTestImage(200, 100)).jpeg().withMetadata({ orientation: 6 }).toBuffer();
    const thumb = await getThumb('projR', 'rec4', 'phone.jpg', '100x100f', photo);
    assert.deepEqual(await imageSize(thumb), { width: 50, height: 100 });
  });

  test('format=jpeg → JPEG dengan cache sendiri, bagian tembus pandang menjadi putih', async () => {
    const clear = await sharp({
      create: { width: 80, height: 80, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    }).png().toBuffer();
    const png = await getThumb('projF', 'rec5', 'shot.png', '40x40f', clear);
    const jpeg = await getThumb('projF', 'rec5', 'shot.png', '40x40f', clear, undefined, 'jpeg');
    assert.equal((await sharp(png).metadata()).format, 'png');
    assert.equal((await sharp(jpeg).metadata()).format, 'jpeg');
    assert.ok((await sharp(jpeg).raw().toBuffer())[0] > 250);
  });

  test('thumbMime sama dengan isi yang benar-benar dihasilkan', async () => {
    const img = await makeTestImage(80, 80);
    for (const ext of ['jpg', 'png', 'gif', 'webp'] as const) {
      const original = await sharp(img).toFormat(ext).toBuffer();
      const thumb = await getThumb('projM', 'rec6', `a.${ext}`, '40x40f', original);
      assert.equal(`image/${(await sharp(thumb).metadata()).format}`, thumbMime(`a.${ext}`));
    }
    assert.equal(thumbMime('a.webp', 'jpeg'), 'image/jpeg');
    assert.equal(parseThumbFormat(null), undefined);
    assert.throws(() => parseThumbFormat('svg'), /only jpeg/);
  });

  test('M14b: file non-gambar → error ramah (bukan crash)', async () => {
    await assert.rejects(
      () => getThumb('projT', 'rec1', 'data.xyz', '40x40', Buffer.from('bukan gambar')),
      /bukan gambar/
    );
  });

  test('M14b: format invalid → error dengan contoh', async () => {
    const img = await makeTestImage();
    await assert.rejects(
      () => getThumb('projT', 'rec1', 'photo.png', 'besar', img),
      /Invalid thumb format/
    );
  });

  test('M14b: deleteThumbs menghapus folder cache', async () => {
    const img = await makeTestImage(100, 100);
    await getThumb('projD', 'rec3', 'del.png', '32x32', img);
    const dir = path.join(process.env.STORAGE_DIR!, 'projD', 'thumbs_del.png');
    assert.ok(fs.existsSync(dir));

    deleteThumbs('projD', 'del.png');
    assert.equal(fs.existsSync(dir), false);
  });
});
