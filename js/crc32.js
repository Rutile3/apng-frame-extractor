'use strict';

// 下位ビットから処理するCRC-32で使う反転多項式。
const CRC32_REFLECTED_POLYNOMIAL = 0xedb88320;

// 256通りの値について8ビット分の計算結果を事前に求め、入力1バイトごとの更新に使う。
const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
    let remainder = index;

    for (let bit = 0; bit < 8; bit++) {
        remainder = (remainder >>> 1) ^ ((remainder & 1) ? CRC32_REFLECTED_POLYNOMIAL : 0);
    }

    return remainder >>> 0;
});

/**
 * PNG・ZIPの整合性検査に使うCRC-32を計算する。
 * @param {Uint8Array} bytes - 検査対象のバイト列。
 * @returns {number} 符号なし32ビットのCRC。
 */
function crc32(bytes) {
    let crc = 0xffffffff;
    for (const byte of bytes) {
        const tableIndex = (crc ^ byte) & 0xff;
        crc = crcTable[tableIndex] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}
