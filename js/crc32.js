'use strict';

// PNGチャンクとZIPエントリは同じCRC-32を使用する。
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
    for (let bit = 0; bit < 8; bit++) {
        value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
    }
    return value >>> 0;
});

/**
 * PNG・ZIPの整合性検査に使うCRC-32を計算する。
 * @param {Uint8Array} bytes - 検査対象のバイト列。
 * @returns {number} 符号なし32ビットのCRC。
 */
function crc32(bytes) {
    let crc = 0xffffffff;
    for (const byte of bytes) {
        crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}
