'use strict';

const pngSignature = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const encoder = new TextEncoder();
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
    for (let bit = 0; bit < 8; bit++) {
        value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
    }
    return value >>> 0;
});

function crc32(bytes) {
    let crc = 0xffffffff;
    for (const byte of bytes) {
        crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
    const bytes = new Uint8Array(data.length + 12);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, data.length);
    bytes.set(encoder.encode(type), 4);
    bytes.set(data, 8);
    view.setUint32(data.length + 8, crc32(bytes.subarray(4, data.length + 8)));
    return bytes;
}

function parsePNG(buffer) {
    const bytes = new Uint8Array(buffer);
    const view = new DataView(buffer);
    if (!pngSignature.every((byte, index) => bytes[index] === byte)) {
        throw new Error('PNG / APNG形式ではありません。');
    }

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

    function checkSequence(chunk) {
        if (chunk.getUint32(0) !== sequence++) {
            throw new Error('APNGのチャンク順序が不正です。');
        }
    }

    function finishFrame() {
        if (!frame) return;
        if (!frame.parts.length) throw new Error('画像データがないフレームがあります。');
        frames.push(frame);
        frame = undefined;
    }

    for (let offset = 8; offset + 12 <= bytes.length && !ended;) {
        const length = view.getUint32(offset);
        const dataEnd = offset + 8 + length;
        if (length > 0x7fffffff || dataEnd + 4 > bytes.length) {
            throw new Error('PNGチャンクの長さが不正です。');
        }
        const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
        const data = bytes.subarray(offset + 8, dataEnd);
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
                if (!frames.length && seenImageData) defaultSeparate = true;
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
                    frame.y + frame.height > height || frame.dispose > 2 || frame.blend > 1) {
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

function canvasPNG(canvas) {
    return new Promise((resolve, reject) => {
        canvas.toBlob(blob => {
            if (blob) resolve(blob);
            else reject(new Error('PNGへの変換に失敗しました。'));
        }, 'image/png');
    });
}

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

const byId = id => document.getElementById(id);
const fileInput = byId('file');
const dropZone = byId('drop');
const grid = byId('grid');
const original = byId('original');
const progress = byId('progress');
const dialog = byId('modal');
const zipButton = byId('zip');
const entries = [];
let originalURL;
let currentJob = 0;
let baseName = 'image';
let zipBusy = false;

function formatDuration(ms) {
    return ms.toLocaleString('ja-JP', { maximumFractionDigits: 3 }) + ' ms';
}

function formatSize(bytes) {
    if (bytes >= 1048576) return (bytes / 1048576).toFixed(2) + ' MB';
    if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return bytes + ' B';
}

function showStatus(message, error = false) {
    const status = byId('status');
    status.textContent = message;
    status.classList.toggle('text-danger', error);
}

function resetResults() {
    if (dialog.open) dialog.close();
    byId('modalImg').removeAttribute('src');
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

function addFrame(blob, frame, index, start, total) {
    const number = String(index + 1).padStart(Math.max(3, String(total).length), '0');
    const name = baseName + '_frame_' + number + '.png';
    const url = URL.createObjectURL(blob);
    const title = 'フレーム ' + number;
    let info = formatSize(blob.size);
    if (frame) {
        info = [formatDuration(frame.duration), '開始 ' + formatDuration(start), info].join(' ｜ ');
    }
    entries.push({ blob, name, url });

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
        byId('modalTitle').textContent = title;
        byId('modalImg').src = url;
        byId('modalInfo').textContent = info;
        byId('modalSave').href = url;
        byId('modalSave').download = name;
        dialog.showModal();
    });

    const body = document.createElement('div');
    body.className = 'card-body d-flex flex-column gap-2 p-3';
    const heading = document.createElement('h3');
    heading.className = 'h6 mb-0';
    heading.textContent = title;
    const details = document.createElement('small');
    details.className = 'text-body-secondary';
    details.textContent = info;
    const save = document.createElement('a');
    save.className = 'btn btn-outline-dark btn-sm mt-auto';
    save.href = url;
    save.download = name;
    save.textContent = 'PNG保存';
    save.setAttribute('aria-label', title + 'をPNG保存');
    body.append(heading, details, save);
    card.append(thumb, body);
    grid.append(card);
}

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
                const dispose = index === 0 && frame.dispose === 2 ? 1 : frame.dispose;
                const previous = dispose === 2 ? context.getImageData(x, y, width, height) : null;
                if (frame.blend === 0) context.clearRect(x, y, width, height);
                context.drawImage(bitmap, x, y);

                const blob = await canvasPNG(canvas);
                if (job !== currentJob) return;
                addFrame(blob, frame, index, start, image.frames.length);
                start += frame.duration;
                progress.value = index + 1;

                if (dispose === 1) context.clearRect(x, y, width, height);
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
        const { animation, frames, width, height, defaultSeparate } = image;
        if (!animation) {
            const bitmap = await decodePNG(blob);
            bitmap.close?.();
            if (job !== currentJob) return;
        }

        const count = animation ? frames.length : 1;
        originalURL = URL.createObjectURL(blob);
        original.src = originalURL;
        byId('filename').textContent = file.name + ' ｜ ' + formatSize(file.size);
        byId('format').textContent = animation
            ? (defaultSeparate ? 'APNG（アニメーション部分のみ抽出）' : 'APNG')
            : '通常のPNG（1フレーム）';
        byId('dimensions').textContent = width + ' × ' + height;
        byId('count').textContent = count;
        byId('duration').textContent = animation ? formatDuration(frames.reduce((sum, frame) => sum + frame.duration, 0)) : '—';
        byId('loops').textContent = animation ? (animation.plays === 0 ? '無限' : animation.plays + ' 回') : '—';
        byId('summary').hidden = false;
        byId('results').hidden = false;
        progress.max = count;
        progress.value = 0;

        if (animation) await extractFrames(image, job);
        else addFrame(blob, null, 0, 0, count);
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

zipButton.addEventListener('click', async () => {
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
});

byId('choose').addEventListener('click', () => fileInput.click());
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
