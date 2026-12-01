'use strict';

/**
 * フレームPNGを無圧縮のZIPにまとめる。
 * @param {{name: string, blob: Blob}[]} frames - ZIPに格納する名前とPNGデータ。
 * @param {(bytes: Uint8Array) => number} calculateCrc32 - PNGと共有するCRC-32計算関数。
 * @returns {Promise<Blob>} 生成したZIP。
 * @throws {Error} フレーム数またはアーカイブのサイズが上限に達した場合。
 */
async function makeZip(frames, calculateCrc32) {
    const encoder = new TextEncoder();
    const files = [];
    const directory = [];
    let offset = 0;
    let directorySize = 0;
    const sizeLimit = 0xffffffff;
    if (frames.length >= 65535) throw new Error('ZIPのフレーム数上限を超えています。');

    for (const { name, blob } of frames) {
        const filename = encoder.encode(name);
        const size = blob.size;
        if (offset + 30 + filename.length + size >= sizeLimit) {
            throw new Error('ZIPの4GB上限を超えています。');
        }
        const crc = calculateCrc32(new Uint8Array(await blob.arrayBuffer()));
        // ZIPは無圧縮、ファイル名はUTF-8。DOS日付は1980年1月1日。
        // ローカルファイルヘッダーの直後にPNG本体を格納する。
        const local = new Uint8Array(30 + filename.length);
        const localView = new DataView(local.buffer);
        localView.setUint32(0, 0x04034b50, true);
        localView.setUint16(4, 20, true);
        localView.setUint16(6, 0x800, true);
        localView.setUint16(12, 33, true);
        localView.setUint32(14, crc, true);
        localView.setUint32(18, size, true);
        localView.setUint32(22, size, true);
        localView.setUint16(26, filename.length, true);
        local.set(filename, 30);
        files.push(local, blob);

        // 中央ディレクトリには対応するローカルヘッダーの位置も記録する。
        const central = new Uint8Array(46 + filename.length);
        const centralView = new DataView(central.buffer);
        centralView.setUint32(0, 0x02014b50, true);
        centralView.setUint16(4, 20, true);
        centralView.setUint16(6, 20, true);
        centralView.setUint16(8, 0x800, true);
        centralView.setUint16(14, 33, true);
        centralView.setUint32(16, crc, true);
        centralView.setUint32(20, size, true);
        centralView.setUint32(24, size, true);
        centralView.setUint16(28, filename.length, true);
        centralView.setUint32(42, offset, true);
        central.set(filename, 46);
        directory.push(central);
        directorySize += central.length;
        offset += local.length + size;
    }

    // 終端レコードに中央ディレクトリの位置と件数を記録する。
    const end = new Uint8Array(22);
    if (offset + directorySize + end.length >= sizeLimit) {
        throw new Error('ZIPの4GB上限を超えています。');
    }
    const view = new DataView(end.buffer);
    view.setUint32(0, 0x06054b50, true);
    view.setUint16(8, frames.length, true);
    view.setUint16(10, frames.length, true);
    view.setUint32(12, directorySize, true);
    view.setUint32(16, offset, true);
    return new Blob([...files, ...directory, end], { type: 'application/zip' });
}
