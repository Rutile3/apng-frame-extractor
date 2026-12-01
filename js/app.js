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
 * フレームPNGを無圧縮のZIPにまとめる。
 * @param {{name: string, blob: Blob}[]} frames - ZIPに格納する名前とPNGデータ。
 * @returns {Promise<Blob>} 生成したZIP。
 * @throws {Error} フレーム数またはアーカイブのサイズが上限に達した場合。
 */
async function makeZip(frames) {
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
        const crc = crc32(new Uint8Array(await blob.arrayBuffer()));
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

// 画面表示とファイル操作の状態
/**
 * IDを指定して画面の要素を取得する。
 * @param {string} id - HTML要素のID。
 * @returns {HTMLElement | null} 一致する要素。
 */
const byId = id => document.getElementById(id);
const fileInput = byId('file');
const dropZone = byId('drop');
const grid = byId('grid');
const original = byId('original');
const progress = byId('progress');
const dialog = byId('modal');
const modalPreview = byId('modalPreview');
const modalImage = byId('modalImg');
let previewIndex = 0;
const zipButton = byId('zip');

/**
 * カード表示、拡大プレビュー、PNG・ZIP保存で共有する抽出済みフレーム。
 * @typedef {object} ExtractedFrame
 * @property {Blob} blob - ZIPに格納するPNGデータ。
 * @property {string} name - 個別保存とZIP内で使うPNGファイル名。
 * @property {string} url - 画像の表示と個別保存に使うオブジェクトURL。
 * @property {string} title - 画面に表示するフレーム名。
 * @property {string} timing - 開始時刻と表示時間の2行の表示文言。通常のPNGでは空文字列。
 * @property {number} width - 拡大プレビューの基準となるPNGの幅（ピクセル）。
 * @property {number} height - 拡大プレビューの基準となるPNGの高さ（ピクセル）。
 */

/** @type {ExtractedFrame[]} */
const entries = [];
let originalURL;
// 新しい入力が来たら、古い非同期処理による画面更新やダウンロードを止める。
let currentJob = 0;
let baseName = 'image';
let zipBusy = false;

/**
 * 再生時間を画面表示用の文字列に整える。
 * @param {number} ms - ミリ秒単位の時間。
 * @param {number} [maximumFractionDigits=3] - 表示する小数点以下の最大桁数。
 * @returns {string} 単位を含む表示文字列。
 */
function formatDuration(ms, maximumFractionDigits = 3) {
    return ms.toLocaleString('ja-JP', { maximumFractionDigits }) + ' ms';
}

/**
 * ファイルサイズを大きさに応じた単位で表示する。
 * @param {number} bytes - バイト数。
 * @returns {string} 単位を含む表示文字列。
 */
function formatSize(bytes) {
    if (bytes >= 1048576) return (bytes / 1048576).toFixed(2) + ' MB';
    if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return bytes + ' B';
}

/**
 * ファイル操作の進捗、完了、エラーを通知する。
 * @param {string} message - 表示するメッセージ。
 * @param {boolean} [error=false] - エラーとして強調するか。
 */
function showStatus(message, error = false) {
    const status = byId('status');
    status.textContent = message;
    status.classList.toggle('text-danger', error);
}

/**
 * 前回の結果とプレビューを消去し、不要になったオブジェクトURLを解放する。
 */
function resetResults() {
    if (dialog.open) dialog.close();
    modalImage.removeAttribute('src');
    byId('modalSave').removeAttribute('href');
    original.removeAttribute('src');
    if (originalURL) URL.revokeObjectURL(originalURL);
    originalURL = undefined;
    for (const entry of entries) URL.revokeObjectURL(entry.url);
    entries.length = 0;
    grid.replaceChildren();
    byId('summary').hidden = true;
    byId('results').hidden = true;
    zipButton.disabled = true;
}

/**
 * 抽出結果を登録し、拡大プレビューと個別保存ができるカードを追加する。
 * @param {Blob} blob - 保存するPNG。
 * @param {{width: number, height: number}} imageSize - 保存するPNGの寸法。
 * @param {APNGFrame | null} frame - APNGのフレーム情報。通常のPNGではnull。
 * @param {number} index - 0から始まるフレーム番号。
 * @param {number} start - 再生開始からの経過時間（ミリ秒）。
 * @param {number} total - ファイル名の連番の桁数を決める総フレーム数。
 */
function addFrame(blob, imageSize, frame, index, start, total) {
    const number = String(index + 1).padStart(Math.max(3, String(total).length), '0');
    const name = baseName + '_frame_' + number + '.png';
    const url = URL.createObjectURL(blob);
    const title = 'フレーム ' + number;
    const timing = frame
        ? '開始：' + formatDuration(start, 2) + '\n表示：' + formatDuration(frame.duration, 2)
        : '';
    const { width, height } = imageSize;
    entries.push({ blob, name, url, title, timing, width, height });

    const card = document.createElement('article');
    card.className = 'card overflow-hidden';
    const thumb = document.createElement('button');
    thumb.type = 'button';
    thumb.className = 'frame-thumbnail checker border-0 border-bottom w-100 p-2';
    thumb.setAttribute('aria-label', title + 'を拡大');
    const image = document.createElement('img');
    image.src = url;
    image.alt = '';
    image.loading = 'lazy';
    thumb.append(image);
    thumb.addEventListener('click', () => {
        showFramePreview(index);
        dialog.showModal();
    });

    const body = document.createElement('div');
    body.className = 'card-body d-flex flex-column gap-2 p-3';
    const heading = document.createElement('h3');
    heading.className = 'h6 mb-0';
    heading.textContent = title;
    const save = document.createElement('a');
    save.className = 'btn btn-outline-dark btn-sm mt-auto';
    save.href = url;
    save.download = name;
    save.textContent = 'PNG保存';
    save.setAttribute('aria-label', title + 'をPNG保存');
    body.append(heading);
    if (frame) {
        const details = document.createElement('small');
        details.className = 'frame-timing text-body-secondary';
        details.textContent = timing;
        body.append(details);
    }
    body.append(save);
    card.append(thumb, body);
    grid.append(card);
}

/**
 * 各フレームを再生順に合成し、表示時点のCanvasをPNGに変換する。
 * @param {ParsedPNG} image - 解析済みのAPNG。
 * @param {number} job - 現在のファイル読み込みを識別する番号。
 * @returns {Promise<void>} 全フレームの処理が完了すると解決する。
 */
async function extractFrames(image, job) {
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
            showStatus('フレームを抽出しています… ' + (index + 1) + ' / ' + image.frames.length);
            const bitmap = await decodePNG(framePNG(image, frame));
            try {
                if (job !== currentJob) return;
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
                if (job !== currentJob) return;
                addFrame(blob, image, frame, index, start, image.frames.length);
                start += frame.duration;
                progress.value = index + 1;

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

/**
 * 元画像のプレビューとメタデータを表示し、結果欄を開く。
 * @param {File} file - 入力ファイル。
 * @param {ParsedPNG} image - 解析済みの画像情報。
 * @param {Blob} blob - 元画像のプレビューに使用するデータ。
 * @param {number} count - 抽出するフレーム数。
 */
function showImageSummary(file, image, blob, count) {
    const { animation, frames, width, height, defaultSeparate } = image;
    originalURL = URL.createObjectURL(blob);
    original.src = originalURL;
    byId('filename').textContent = file.name;
    byId('format').textContent = animation
        ? (defaultSeparate ? 'APNG（アニメーション部分のみ抽出）' : 'APNG')
        : '通常のPNG（1フレーム）';
    byId('fileSize').textContent = formatSize(file.size);
    byId('dimensions').textContent = width + ' × ' + height + ' px';
    byId('count').textContent = count;
    byId('duration').textContent = animation ? formatDuration(frames.reduce((sum, frame) => sum + frame.duration, 0)) : '—';
    byId('loops').textContent = animation ? (animation.plays === 0 ? '無限' : animation.plays + ' 回') : '—';
    byId('summary').hidden = false;
    byId('results').hidden = false;
}

/**
 * 拡大プレビューを指定フレームに切り替える。範囲外では現在の表示を保つ。
 * @param {number} index - 0から始まるフレーム番号。
 */
function showFramePreview(index) {
    const entry = entries[index];
    if (!entry) return;

    previewIndex = index;
    byId('modalTitle').textContent = entry.title;
    modalImage.width = entry.width * 2;
    modalImage.height = entry.height * 2;
    modalImage.style.setProperty('--preview-aspect-ratio', entry.width / entry.height);
    modalImage.src = entry.url;

    const modalInfo = byId('modalInfo');
    modalInfo.textContent = entry.timing;
    modalInfo.hidden = !entry.timing;
    const save = byId('modalSave');
    save.href = entry.url;
    save.download = entry.name;
}

/**
 * 画像を読み込み、解析からプレビュー表示まで実行する。
 * @param {File} [file] - 選択またはドロップされたファイル。
 * @returns {Promise<void>} 読み込み処理が終了すると解決する。
 */
async function loadFile(file) {
    if (!file) return;
    const job = ++currentJob;
    resetResults();
    baseName = file.name.replace(/\.(apng|png)$/i, '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 160) || 'image';
    progress.hidden = false;
    progress.removeAttribute('value');
    showStatus('ファイルを解析しています…');

    try {
        const buffer = await file.arrayBuffer();
        if (job !== currentJob) return;
        const image = parsePNG(buffer);
        const blob = new Blob([buffer], { type: 'image/png' });
        const { animation, frames } = image;
        if (!animation) {
            const bitmap = await decodePNG(blob);
            bitmap.close?.();
            if (job !== currentJob) return;
        }

        const count = animation ? frames.length : 1;
        showImageSummary(file, image, blob, count);
        progress.max = count;
        progress.value = 0;

        if (animation) await extractFrames(image, job);
        else addFrame(blob, image, null, 0, 0, count);
        if (job === currentJob) showStatus(count + ' フレームの抽出が完了しました。');
    } catch (error) {
        if (job === currentJob) {
            resetResults();
            showStatus('読み込みエラー：' + error.message, true);
        }
    } finally {
        if (job === currentJob) {
            progress.hidden = true;
            zipButton.disabled = zipBusy || !entries.length;
        }
    }
}

/**
 * 現在の抽出結果をZIPにまとめ、ブラウザでダウンロードを開始する。
 * @returns {Promise<void>} ZIP保存処理が終了すると解決する。
 */
async function downloadFramesZip() {
    if (zipBusy || !entries.length || !progress.hidden) return;
    const job = currentJob;
    const filename = baseName + '_frames.zip';
    zipBusy = true;
    zipButton.disabled = true;
    zipButton.textContent = 'ZIP作成中…';
    try {
        const zip = await makeZip(entries.slice());
        if (job !== currentJob) return;
        const url = URL.createObjectURL(zip);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (error) {
        if (job === currentJob) showStatus('ZIP保存エラー：' + error.message, true);
    } finally {
        zipBusy = false;
        zipButton.textContent = '全フレームをZIP保存';
        zipButton.disabled = !entries.length || !progress.hidden;
    }
}

// ファイル入力、保存、表示サイズの変更、拡大プレビューのイベントを接続する。
zipButton.addEventListener('click', downloadFramesZip);
dropZone.addEventListener('click', event => {
    // ファイル入力自身から伝わるクリックで、選択ダイアログを再度開かない。
    if (event.target !== fileInput) fileInput.click();
});
fileInput.addEventListener('change', () => {
    loadFile(fileInput.files[0]);
    fileInput.value = '';
});
for (const type of ['dragenter', 'dragover']) {
    dropZone.addEventListener(type, event => {
        event.preventDefault();
        dropZone.classList.add('drag');
    });
}
dropZone.addEventListener('dragleave', event => {
    if (!dropZone.contains(event.relatedTarget)) dropZone.classList.remove('drag');
});
dropZone.addEventListener('drop', event => {
    event.preventDefault();
    dropZone.classList.remove('drag');
    loadFile(event.dataTransfer.files[0]);
});
for (const type of ['dragover', 'drop']) {
    document.addEventListener(type, event => event.preventDefault());
}
byId('size').addEventListener('change', event => {
    grid.dataset.size = event.target.value;
});

modalPreview.addEventListener('click', event => {
    const { left, width } = modalPreview.getBoundingClientRect();
    const direction = event.clientX < left + width / 2 ? -1 : 1;
    showFramePreview(previewIndex + direction);
});

dialog.addEventListener('keydown', event => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    if (entries.length < 2 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;

    event.preventDefault();
    showFramePreview(previewIndex + (event.key === 'ArrowLeft' ? -1 : 1));
});

dialog.addEventListener('click', event => {
    if (event.target !== dialog || !dialog.open) return;

    // 背景とダイアログ自身の余白はどちらもdialogがクリック対象になる。
    const { left, right, top, bottom } = dialog.getBoundingClientRect();
    if (event.clientX < left || event.clientX >= right ||
        event.clientY < top || event.clientY >= bottom) {
        dialog.close();
    }
});
