'use strict';

// 画面表示とファイル操作の状態
/**
 * IDを指定して画面の要素を取得する。
 * @param {string} id - HTML要素のID。
 * @returns {HTMLElement | null} 一致する要素。
 */
const byId = id => document.getElementById(id);
const fileInput = byId('file');
const dropZone = byId('drop');
const sampleButton = byId('trySample');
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

        if (animation) {
            await extractFrames(image, {
                isCancelled: () => job !== currentJob,
                onFrameStart(index) {
                    showStatus('フレームを抽出しています… ' + (index + 1) + ' / ' + count);
                },
                onFrame(blob, frame, index, start) {
                    addFrame(blob, image, frame, index, start, count);
                    progress.value = index + 1;
                }
            });
        } else {
            addFrame(blob, image, null, 0, 0, count);
        }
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
 * 右向きの走りのサンプルを取得し、ファイル選択と同じ処理で読み込む。
 * @returns {Promise<void>} サンプルの読み込み処理が終了すると解決する。
 */
async function loadSample() {
    if (window.location.protocol === 'file:') {
        showStatus('「ファイルを選択」から sample/run-right.png を開いてください。');
        return;
    }

    const job = currentJob;
    sampleButton.disabled = true;
    sampleButton.textContent = 'サンプルを取得中…';
    try {
        const response = await fetch('sample/run-right.png');
        if (!response.ok) throw new Error('サンプルの取得に失敗しました。');
        const blob = await response.blob();

        // 取得中に利用者がファイルを選んだ場合は、そのファイルを優先する。
        if (job === currentJob) {
            sampleButton.textContent = 'サンプルを読み込み中…';
            await loadFile(new File([blob], 'run-right.png', { type: 'image/png' }));
        }
    } catch {
        if (job === currentJob) {
            showStatus('サンプルを取得できませんでした。時間をおいてもう一度お試しください。', true);
        }
    } finally {
        sampleButton.disabled = false;
        sampleButton.textContent = 'サンプルで試す';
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
sampleButton.addEventListener('click', loadSample);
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
    const files = event.dataTransfer.files;
    if (files.length > 1) {
        showStatus('ファイルは1枚ずつ選択してください。', true);
        return;
    }

    loadFile(files[0]);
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
