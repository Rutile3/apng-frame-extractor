'use strict';

const pngSignature = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const encoder = new TextEncoder();

// PNGチャンクは4バイトの長さ、4バイトの種別、データ、4バイトのCRCで構成される。
const PNG_CHUNK_DATA_OFFSET = 8;
const PNG_CHUNK_OVERHEAD = 12;
const APNG_BLEND_SOURCE = 0;
const APNG_BLEND_OVER = 1;
const APNG_DISPOSE_BACKGROUND = 1;
const APNG_DISPOSE_PREVIOUS = 2;

/**
 * 種別とデータから、長さとCRCを含むPNGチャンクを組み立てる。
 * @param {string} type - 4文字のチャンク種別。
 * @param {Uint8Array} data - チャンクのデータ。
 * @returns {Uint8Array} 完成したチャンク。
 */
function pngChunk(type, data) {
    const bytes = new Uint8Array(data.length + PNG_CHUNK_OVERHEAD);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, data.length);
    bytes.set(encoder.encode(type), 4);
    bytes.set(data, PNG_CHUNK_DATA_OFFSET);
    const dataEnd = PNG_CHUNK_DATA_OFFSET + data.length;
    view.setUint32(dataEnd, crc32(bytes.subarray(4, dataEnd)));
    return bytes;
}

/**
 * @typedef {object} APNGFrame
 * @property {number} width - フレーム領域の幅。
 * @property {number} height - フレーム領域の高さ。
 * @property {number} x - 元画像上の左端。
 * @property {number} y - 元画像上の上端。
 * @property {number} duration - 表示時間（ミリ秒）。
 * @property {number} dispose - 表示後の描画領域の処理。
 * @property {number} blend - 既存の描画内容との合成方法。
 * @property {boolean} usesImageData - IDATをフレームの画像データに使うか。
 * @property {Uint8Array[]} parts - フレームの圧縮済み画像データ。
 */

/**
 * @typedef {object} ParsedPNG
 * @property {Uint8Array} header - IHDRのデータ。
 * @property {number} width - 元画像の幅。
 * @property {number} height - 元画像の高さ。
 * @property {{count: number, plays: number} | undefined} animation - APNGのフレーム数と再生回数。再生回数0は無限。
 * @property {APNGFrame[]} frames - 再生順のフレーム情報。
 * @property {Uint8Array[]} globals - 単体PNGに引き継ぐチャンク。
 * @property {boolean} defaultSeparate - 既定画像がアニメーションの外にあるか。
 */

/**
 * PNGのチャンクを検証し、画像情報とAPNGのフレーム情報を取り出す。
 * @param {ArrayBuffer} buffer - ファイル全体のバイト列。
 * @returns {ParsedPNG} 解析済みの画像情報。
 * @throws {Error} ファイル形式やチャンク構造が不正な場合。
 */
function parsePNG(buffer) {
    const bytes = new Uint8Array(buffer);
    const view = new DataView(buffer);
    if (!pngSignature.every((byte, index) => bytes[index] === byte)) {
        throw new Error('PNG / APNG形式ではありません。');
    }

    // フレームを単体PNGに組み直す際に引き継ぐ色やパレットなどの情報。
    const globalTypes = new Set([
        'PLTE', 'tRNS', 'cHRM', 'gAMA', 'iCCP', 'sBIT', 'sRGB',
        'cICP', 'mDCv', 'cLLi', 'bKGD', 'pHYs'
    ]);
    const globals = [];
    const frames = [];
    let header, width, height, animation, frame;
    let sequence = 0;
    let seenImageData = false;
    let ended = false;
    let defaultSeparate = false;

    /**
     * fcTLとfdATで共有するシーケンス番号を検証する。
     * @param {DataView} chunk - 先頭にシーケンス番号を持つチャンクデータ。
     */
    function checkSequence(chunk) {
        if (chunk.getUint32(0) !== sequence++) {
            throw new Error('APNGのチャンク順序が不正です。');
        }
    }

    /**
     * 次のfcTLまたはIENDに到達した時点で、蓄積したフレームを確定する。
     */
    function finishFrame() {
        if (!frame) return;
        if (!frame.parts.length) throw new Error('画像データがないフレームがあります。');
        frames.push(frame);
        frame = undefined;
    }

    for (let offset = pngSignature.length; offset + PNG_CHUNK_OVERHEAD <= bytes.length && !ended;) {
        const length = view.getUint32(offset);
        const dataStart = offset + PNG_CHUNK_DATA_OFFSET;
        const dataEnd = dataStart + length;
        if (length > 0x7fffffff || dataEnd + 4 > bytes.length) {
            throw new Error('PNGチャンクの長さが不正です。');
        }
        const type = String.fromCharCode(...bytes.subarray(offset + 4, dataStart));
        const data = bytes.subarray(dataStart, dataEnd);
        const chunk = new DataView(buffer, data.byteOffset, data.byteLength);
        if (crc32(bytes.subarray(offset + 4, dataEnd)) !== view.getUint32(dataEnd)) {
            throw new Error(type + ' チャンクのCRCが一致しません。');
        }
        if (!header && type !== 'IHDR') throw new Error('IHDRが見つかりません。');
        offset = dataEnd + 4;

        switch (type) {
            case 'IHDR':
                if (header || length !== 13) throw new Error('IHDRが不正です。');
                header = data;
                width = chunk.getUint32(0);
                height = chunk.getUint32(4);
                if (!width || !height || width > 0x7fffffff || height > 0x7fffffff) {
                    throw new Error('画像サイズが不正です。');
                }
                break;
            case 'acTL':
                if (animation || seenImageData || length !== 8) throw new Error('acTLが不正です。');
                animation = { count: chunk.getUint32(0), plays: chunk.getUint32(4) };
                if (!animation.count) throw new Error('フレーム数が不正です。');
                break;
            case 'fcTL':
                if (!animation || length !== 26) throw new Error('fcTLが不正です。');
                checkSequence(chunk);
                finishFrame();
                // 最初のfcTLより前にIDATがあれば、その既定画像はアニメーションに含まれない。
                if (!frames.length && seenImageData) defaultSeparate = true;
                // 遅延時間の分母が0の場合、APNGでは100として扱う。
                frame = {
                    width: chunk.getUint32(4),
                    height: chunk.getUint32(8),
                    x: chunk.getUint32(12),
                    y: chunk.getUint32(16),
                    duration: chunk.getUint16(20) / (chunk.getUint16(22) || 100) * 1000,
                    dispose: chunk.getUint8(24),
                    blend: chunk.getUint8(25),
                    usesImageData: !seenImageData,
                    parts: []
                };
                if (!frame.width || !frame.height || frame.x + frame.width > width ||
                    frame.y + frame.height > height || frame.dispose > APNG_DISPOSE_PREVIOUS ||
                    frame.blend > APNG_BLEND_OVER) {
                    throw new Error('フレームの領域または合成指定が不正です。');
                }
                if (frame.usesImageData && (frame.width !== width || frame.height !== height)) {
                    throw new Error('最初のIDATフレームのサイズが不正です。');
                }
                break;
            case 'IDAT':
                seenImageData = true;
                if (frame) {
                    if (!frame.usesImageData) throw new Error('IDATの位置が不正です。');
                    frame.parts.push(data);
                }
                break;
            case 'fdAT':
                if (!animation || !seenImageData || !frame || frame.usesImageData || length < 4) {
                    throw new Error('fdATが不正です。');
                }
                checkSequence(chunk);
                // fdATの先頭4バイトはシーケンス番号。圧縮データだけを保存する。
                frame.parts.push(data.subarray(4));
                break;
            case 'IEND':
                if (length !== 0) throw new Error('IENDが不正です。');
                finishFrame();
                ended = true;
                break;
            default:
                if (!seenImageData && globalTypes.has(type)) globals.push(pngChunk(type, data));
        }
    }

    if (!ended || !seenImageData) throw new Error('PNGの画像データが不完全です。');
    if (animation && frames.length !== animation.count) {
        throw new Error('APNGの宣言フレーム数と実際のフレーム数が一致しません。');
    }
    return { header, width, height, animation, frames, globals, defaultSeparate };
}

/**
 * 圧縮済みのフレーム領域を、ブラウザでデコードできる単体PNGに組み直す。
 * @param {ParsedPNG} image - 元画像の情報。
 * @param {APNGFrame} frame - PNGに組み直すフレーム。
 * @returns {Blob} フレーム領域のPNG。
 */
function framePNG(image, frame) {
    const header = image.header.slice();
    const view = new DataView(header.buffer);
    view.setUint32(0, frame.width);
    view.setUint32(4, frame.height);
    return new Blob([
        pngSignature,
        pngChunk('IHDR', header),
        ...image.globals,
        ...frame.parts.map(part => pngChunk('IDAT', part)),
        pngChunk('IEND', new Uint8Array())
    ], { type: 'image/png' });
}

/**
 * PNGをCanvasに描画できる画像へデコードする。
 * @param {Blob} blob - デコード対象のPNG。
 * @returns {Promise<ImageBitmap | HTMLImageElement>} デコード済みの画像。
 */
async function decodePNG(blob) {
    if (typeof createImageBitmap === 'function') {
        try {
            return await createImageBitmap(blob);
        } catch {
            // ブラウザによっては img 要素でのみデコードできる画像がある。
        }
    }
    const url = URL.createObjectURL(blob);
    try {
        const image = new Image();
        image.src = url;
        await image.decode();
        return image;
    } finally {
        URL.revokeObjectURL(url);
    }
}

/**
 * Canvasの現在の描画内容を透過PNGに変換する。
 * @param {HTMLCanvasElement} canvas - フレーム合成用のCanvas。
 * @returns {Promise<Blob>} エンコード済みのPNG。
 */
function canvasPNG(canvas) {
    return new Promise((resolve, reject) => {
        canvas.toBlob(blob => {
            if (blob) resolve(blob);
            else reject(new Error('PNGへの変換に失敗しました。'));
        }, 'image/png');
    });
}

/**
 * 各フレームを再生順に合成し、表示時点のCanvasをPNGに変換する。
 * @param {ParsedPNG} image - 解析済みのAPNG。
 * @param {object} options - 抽出の通知と中断判定。
 * @param {() => boolean} options.isCancelled - 抽出を打ち切る場合はtrue。
 * @param {(index: number) => void} options.onFrameStart - フレームの処理開始時に呼ぶ。
 * @param {(blob: Blob, frame: APNGFrame, index: number, start: number) => void} options.onFrame - 完成したPNGと開始時刻（ミリ秒）を受け取る。
 * @returns {Promise<void>} 全フレームの処理が完了すると解決する。
 */
async function extractFrames(image, { isCancelled, onFrameStart, onFrame }) {
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context || canvas.width !== image.width || canvas.height !== image.height) {
        throw new Error('画像サイズがブラウザのCanvas上限を超えています。');
    }

    let start = 0;
    try {
        for (const [index, frame] of image.frames.entries()) {
            onFrameStart(index);
            const bitmap = await decodePNG(framePNG(image, frame));
            try {
                if (isCancelled()) return;
                const { x, y, width, height } = frame;
                // 最初のフレームには復元元がないため、PREVIOUSをBACKGROUNDとして扱う。
                const dispose = index === 0 && frame.dispose === APNG_DISPOSE_PREVIOUS
                    ? APNG_DISPOSE_BACKGROUND
                    : frame.dispose;
                const previous = dispose === APNG_DISPOSE_PREVIOUS
                    ? context.getImageData(x, y, width, height)
                    : null;

                // SOURCEでは透明な画素も含めて置き換えるため、先に描画領域を消去する。
                if (frame.blend === APNG_BLEND_SOURCE) context.clearRect(x, y, width, height);
                context.drawImage(bitmap, x, y);

                const blob = await canvasPNG(canvas);
                if (isCancelled()) return;
                onFrame(blob, frame, index, start);
                start += frame.duration;

                // 表示中の状態をPNGにしたあと、次の描画に備えて破棄方式を適用する。
                if (dispose === APNG_DISPOSE_BACKGROUND) context.clearRect(x, y, width, height);
                if (previous) context.putImageData(previous, x, y);
            } finally {
                bitmap.close?.();
            }
        }
    } finally {
        canvas.width = 0;
        canvas.height = 0;
    }
}
