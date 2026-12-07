// Shared helpers for the ffmpeg.audio.wasm browser demos (plain ES module, no dependencies).

/** Create an element: el('td', { className: 'num', textContent: '1' }, child, ...). */
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null) continue;
    if (k === 'dataset' || k === 'style') Object.assign(node[k], v);
    else if (k in node) node[k] = v;
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    node.append(c instanceof Node ? c : String(c));
  }
  return node;
}

/** A monochrome icon from images/<name>.svg (audio, video, flag, cross). */
export const icon = (name, title) =>
  el('span', { className: `icon ${name}`, role: title ? 'img' : null, 'aria-label': title ?? null, title: title ?? null,
    'aria-hidden': title ? null : 'true' });

const UPLOAD_SVG = `<svg xmlns="http://www.w3.org/2000/svg" fill="currentColor" viewBox="0 0 16 16" aria-hidden="true">
  <path d="M.5 9.9a.5.5 0 0 1 .5.5v2.5a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-2.5a.5.5 0 0 1 1 0v2.5a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2v-2.5a.5.5 0 0 1 .5-.5z"/>
  <path d="M7.646 11.854a.5.5 0 0 0 .708 0l3-3a.5.5 0 0 0-.708-.708L8.5 10.293V1.5a.5.5 0 0 0-1 0v8.793L5.354 8.146a.5.5 0 1 0-.708.708l3 3z"/>
</svg>`;

/**
 * Turn a container into a file picker (button + hidden <input type=file>) and make the
 * whole window a drop zone. onFiles receives an array of File objects.
 * Returns { setEnabled(bool) }.
 */
export function setupFileInput(container, onFiles, { multiple = true, label = 'Select audio files', accept = 'audio/*,video/*,*/*' } = {}) {
  const input = el('input', { type: 'file', multiple, accept, hidden: true });
  const button = el('button', { type: 'button', textContent: label });
  const hint = el('span', { className: 'muted', textContent: `… or drop ${multiple ? 'files' : 'a file'} anywhere on this page` });
  const iconWrap = el('span', { className: 'upload-icon' });
  iconWrap.innerHTML = UPLOAD_SVG;
  container.classList.add('picker');
  container.append(input, button, hint, iconWrap);

  let enabled = true;
  const deliver = (files) => {
    const list = [...files];
    if (enabled && list.length) onFiles(multiple ? list : list.slice(0, 1));
  };
  button.addEventListener('click', () => input.click());
  input.addEventListener('change', () => {
    deliver(input.files);
    input.value = ''; // allow picking the same file again
  });

  const zone = el('div', { id: 'drop-zone' }, el('span', { textContent: 'Drop to load' }));
  zone.insertAdjacentHTML('afterbegin', UPLOAD_SVG);
  document.body.append(zone);
  const hasFiles = (ev) => ev.dataTransfer && [...ev.dataTransfer.types].includes('Files');
  window.addEventListener('dragenter', (ev) => {
    if (enabled && hasFiles(ev)) zone.classList.add('active');
  });
  zone.addEventListener('dragover', (ev) => { ev.preventDefault(); ev.dataTransfer.dropEffect = 'copy'; });
  zone.addEventListener('dragleave', (ev) => { if (ev.target === zone) zone.classList.remove('active'); });
  zone.addEventListener('drop', (ev) => {
    ev.preventDefault();
    zone.classList.remove('active');
    deliver(ev.dataTransfer.files);
  });
  // Never let the browser navigate to a file dropped outside the zone.
  window.addEventListener('dragover', (ev) => ev.preventDefault());
  window.addEventListener('drop', (ev) => ev.preventDefault());

  return {
    setEnabled(on) {
      enabled = on;
      button.disabled = !on;
    },
  };
}

// ---------------------------------------------------------------- formatting

const num = (v) => (v == null || v === '' || v === 'N/A' ? NaN : Number(v));

export const format = {
  /** 83.5 -> "1:23.50"; 3725 -> "1:02:05.00" */
  duration(seconds) {
    const s = num(seconds);
    if (!Number.isFinite(s)) return '–';
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = (s % 60).toFixed(2).padStart(5, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
  },
  /** 128000 -> "128 kb/s" */
  bitrate(bps) {
    const b = num(bps);
    if (!Number.isFinite(b)) return '–';
    return b >= 1e6 ? `${(b / 1e6).toFixed(2)} Mb/s` : `${Math.round(b / 1000)} kb/s`;
  },
  /** 17180 -> "16.8 KiB" */
  bytes(n) {
    const b = num(n);
    if (!Number.isFinite(b)) return '–';
    const units = ['B', 'KiB', 'MiB', 'GiB'];
    let i = 0;
    let v = b;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return i ? `${v.toFixed(1)} ${units[i]}` : `${b} B`;
  },
  /** "44100" -> "44.1 kHz" */
  sampleRate(hz) {
    const r = num(hz);
    if (!Number.isFinite(r) || r <= 0) return '–';
    return `${(r / 1000).toLocaleString('en', { maximumFractionDigits: 3 })} kHz`;
  },
  /** "30000/1001" -> "29.97 fps" */
  frameRate(ratio) {
    const [a, b = 1] = String(ratio ?? '').split('/').map(Number);
    if (!a || !b) return '–';
    return `${(a / b).toLocaleString('en', { maximumFractionDigits: 3 })} fps`;
  },
};

// ---------------------------------------------------------------- result rows

/**
 * A row in a results <tbody>: index | audio player | progress -> download link | status.
 * Returns { start(), progress({ratio, time, duration}), done(bytes, fileName, mime), fail(message, log) }.
 */
export function createResultRow(tbody, index, title) {
  const audio = el('audio', { controls: true, preload: 'none', hidden: true });
  const bar = el('progress', { max: 1, hidden: true });
  bar.removeAttribute('value'); // indeterminate until the first progress report
  const label = el('small', { textContent: `${title}: waiting…` });
  const info = el('div', { className: 'progress-cell' }, bar, label);
  const status = el('td', { className: 'status' }, el('span', { className: 'spinner', role: 'status', 'aria-label': 'Working' }));
  const row = el('tr', {},
    el('td', { className: 'idx num', textContent: index }),
    el('td', { className: 'player' }, audio),
    el('td', {}, info),
    status);
  tbody.append(row);

  return {
    row,
    start() {
      bar.hidden = false;
      label.textContent = `${title}: starting…`;
    },
    progress({ ratio, time }) {
      bar.hidden = false;
      if (ratio == null) bar.removeAttribute('value');
      else bar.value = ratio;
      const pct = ratio == null ? '' : ` ${Math.round(ratio * 100)} %`;
      label.textContent = `${title}:${pct} (${format.duration(time)})`;
    },
    done(bytes, fileName, mime) {
      const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
      audio.src = url;
      audio.hidden = false;
      info.replaceChildren(
        el('a', { href: url, download: fileName, textContent: fileName }),
        el('small', { textContent: format.bytes(bytes.byteLength) }));
      status.replaceChildren(el('span', { className: 'status ok', title: 'Done', textContent: '✓' }));
    },
    fail(message, log = []) {
      audio.remove();
      info.replaceChildren(
        el('span', { className: 'error', textContent: `${title}: ${message}` }),
        log.length ? el('details', {}, el('summary', { textContent: 'ffmpeg log' }), el('pre', { textContent: log.join('\n') })) : null);
      status.replaceChildren(el('span', { className: 'status fail', title: 'Failed', textContent: '✗' }));
    },
  };
}

// ---------------------------------------------------------------- build info / environment

/** Fill a <footer> with FFmpeg version and build details. */
export function showBuildInfo(footer, { build, version, extra = '' }) {
  const isolated = globalThis.crossOriginIsolated ? 'yes' : 'no';
  footer.className = 'build-info';
  footer.replaceChildren(
    `ffmpeg.audio.wasm · ${build} build · FFmpeg ${version || '?'} · cross-origin isolated: ${isolated}`,
    extra ? ` · ${extra}` : '',
    ' · ', el('a', { href: 'index.html', textContent: 'all demos' }));
}

/**
 * For the full (pthreads) build: returns true when the page is cross-origin isolated.
 * Otherwise shows a friendly explanation in `target` and returns false.
 */
export function requireCrossOriginIsolation(target) {
  if (globalThis.crossOriginIsolated) return true;
  target.hidden = false;
  target.className = 'notice';
  target.replaceChildren(
    el('h2', { textContent: 'This demo needs a cross-origin isolated page' }),
    el('p', {},
      'The full build runs ffmpeg with several threads, which needs ',
      el('code', { textContent: 'SharedArrayBuffer' }),
      '. Browsers only enable that when the page is served with these two HTTP headers:'),
    el('pre', { textContent: 'Cross-Origin-Opener-Policy: same-origin\nCross-Origin-Embedder-Policy: require-corp' }),
    el('p', {},
      'This server did not send them. For local testing run ',
      el('code', { textContent: 'python3 scripts/serve.py' }),
      ' and open ', el('code', { textContent: 'http://localhost:8005/' }),
      '. The decode-only demos (', el('a', { href: 'media_info.html', textContent: 'media info' }), ', ',
      el('a', { href: 'decode.html', textContent: 'decode & waveform' }), ') work without these headers.'));
  return false;
}

/** Show an error message (not a stack trace) in a target element. */
export function showError(target, message) {
  target.hidden = false;
  target.className = 'notice';
  target.replaceChildren(el('strong', { textContent: 'Error: ' }), String(message));
}

// ---------------------------------------------------------------- full build helpers

/** Output formats for the full build: extension -> codec args and MIME type for playback. */
export const OUTPUT_FORMATS = {
  mp3: { label: 'MP3', args: ['-vn', '-c:a', 'libmp3lame', '-q:a', '2'], mime: 'audio/mpeg' },
  wav: { label: 'WAV', args: ['-vn'], mime: 'audio/wav' },
  opus: { label: 'Opus', args: ['-vn', '-c:a', 'libopus', '-b:a', '128k'], mime: 'audio/ogg; codecs=opus' },
  flac: { label: 'FLAC', args: ['-vn', '-c:a', 'flac'], mime: 'audio/flac' },
  m4a: { label: 'M4A (AAC)', args: ['-vn', '-c:a', 'aac', '-b:a', '192k'], mime: 'audio/mp4' },
};

/** Render the output format radio group into `container`; returns a getter for the selected extension. */
export function setupFormatChoice(container, initial = 'mp3') {
  const group = el('div', { className: 'segmented', role: 'radiogroup', 'aria-label': 'Output format' });
  for (const [ext, { label }] of Object.entries(OUTPUT_FORMATS)) {
    group.append(el('label', {}, el('input', { type: 'radio', name: 'format', value: ext, checked: ext === initial }), label));
  }
  container.append(group);
  return () => group.querySelector('input:checked').value;
}

const baseName = (name) => name.replace(/\.[^./]*$/, '') || name;
const extension = (name) => (/\.([^./]+)$/.exec(name)?.[1] ?? 'bin').toLowerCase();

/**
 * A queue of ffmpeg jobs processed one after another, each with a result row.
 * ffmpeg: a promise for createFFmpeg(); onStart: called when a job is added.
 */
export function createJobQueue({ ffmpeg, tbody, onStart }) {
  let index = 0;
  let chain = Promise.resolve();
  return {
    /**
     * ext: output extension (key of OUTPUT_FORMATS); filterArgs: extra args such as ['-af', '...'];
     * speed: input seconds per output second (the tempo factor), so progress still ends at 100 %.
     */
    add(file, { ext, filterArgs = [], suffix = '', speed = 1 }) {
      const n = ++index;
      const outName = `${baseName(file.name)}${suffix}.${ext}`;
      const row = createResultRow(tbody, n, file.name);
      onStart?.();
      // Use neutral names inside the virtual file system so input and output never collide.
      const inName = `input.${extension(file.name)}`;
      const outFs = `output.${ext}`;
      chain = chain.then(async () => {
        const started = performance.now();
        row.start();
        try {
          const ff = await ffmpeg;
          const result = await ff.run(
            ['-i', inName, ...filterArgs, ...OUTPUT_FORMATS[ext].args, outFs],
            { inputs: { [inName]: file }, outputs: [outFs], onProgress: (p) => row.progress(
              p.duration ? { ...p, ratio: Math.min(1, (p.time * speed) / p.duration) } : p) });
          const bytes = result.outputs[outFs];
          if (result.exitCode !== 0 || !bytes?.byteLength) {
            const reason = result.log.findLast((l) => /error|invalid|failed|not found|unable/i.test(l));
            row.fail(reason ? reason.replace(/^\[[^\]]*\]\s*/, '') : `ffmpeg exited with code ${result.exitCode}`, result.log);
            return;
          }
          row.done(bytes, outName, OUTPUT_FORMATS[ext].mime);
          console.info(`${file.name} -> ${outName}: ${Math.round(performance.now() - started)} ms`);
        } catch (e) {
          console.error(e);
          row.fail(e?.message ?? String(e));
        }
      });
      return chain;
    },
  };
}
