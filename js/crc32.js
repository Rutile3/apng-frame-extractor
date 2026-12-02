'use strict';

// CRC-32の生成多項式を、下位ビットから処理するためにビット逆順で表した値。
const CRC32_REFLECTED_POLYNOMIAL = 0xedb88320;

// 256通りの値について8ビット分の計算結果を事前に求め、入力1バイトごとの更新に使う。
const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
    let remainder = index;

    // 一番右のビットが1の場合に、反転多項式をXORする。
    for (let bit = 0; bit < 8; bit++) {
        if ((remainder & 1) === 1) {
            remainder = (remainder >>> 1) ^ CRC32_REFLECTED_POLYNOMIAL;
        } else {
            remainder = remainder >>> 1;
        }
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
