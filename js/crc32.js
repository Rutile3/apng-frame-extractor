"use strict";

const crc32 = (() => {
    // CRC-32の生成多項式（ビット逆順表現）。
    const REFLECTED_POLYNOMIAL = 0xedb88320;

    // CRC-32の初期値と最終XOR値。
    const INITIAL_VALUE = 0xffffffff;
    const FINAL_XOR_VALUE = 0xffffffff;

    // 下位8ビットを抽出するためのビットマスク。
    const BYTE_MASK = 0xff;

    // 256通りの値について、8ビット分の計算結果を事前に求める。
    const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
        let remainder = index;

        for (let bit = 0; bit < 8; bit++) {
            if ((remainder & 1) === 1) {
                remainder = (remainder >>> 1) ^ REFLECTED_POLYNOMIAL;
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
    return function crc32(bytes) {
        let crc = INITIAL_VALUE;

        for (const byte of bytes) {
            const tableIndex = (crc ^ byte) & BYTE_MASK;
            crc = crcTable[tableIndex] ^ (crc >>> 8);
        }

        return (crc ^ FINAL_XOR_VALUE) >>> 0;
    };
})();
