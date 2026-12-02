const { readFile, rm } = require('node:fs/promises');
const path = require('node:path');

async function detectScenes(run, binary, filename, cwd) {
  const result = await run(binary, ['-hide_banner', '-i', filename, '-an',
    '-vf', "scale=320:-2,select='gt(scene,0.22)',showinfo", '-f', 'null', '-'], cwd);
  return [...result.stderr.matchAll(/pts_time:([\d.]+)/g)].map(match => Number(match[1])).slice(0, 40);
}

async function measureMotion(run, binary, filename, cwd, duration) {
  const width = 32, height = 24;
  const period = Math.max(.25, duration / 1200);
  const result = await run(binary, ['-v', 'error', '-i', filename, '-an', '-vf',
    'fps=' + (1 / period) + ',scale=32:24,format=gray', '-f', 'rawvideo', '-threads', '1', 'pipe:1'], cwd);
  if (result.code !== 0) return [];
  const step = width * height;
  const bins = new Map();
  const interval = Math.max(2, duration / 30);
  for (let offset = step; offset + step <= result.stdout.length; offset += step) {
    let difference = 0;
    for (let pixel = 0; pixel < step; pixel++) {
      difference += Math.abs(result.stdout[offset + pixel] - result.stdout[offset + pixel - step]);
    }
    const index = Math.floor(offset / step * period / interval);
    const bin = bins.get(index) || { sum: 0, count: 0 };
    bin.sum += difference / step;
    bin.count++;
    bins.set(index, bin);
  }
  return [...bins].map(([index, bin]) => [Number((index * interval).toFixed(1)), Math.round(bin.sum / bin.count)]);
}

async function detectSpeech(run, binary, filename, cwd, token, info) {
  if (!info.audio) return { ranges: [], degraded: false };
  const ranges = [];
  const chunkSize = 480;
  const audioFile = 'speech.wav';
  const audioPath = path.join(cwd, audioFile);
  try {
    for (let offset = 0; offset < info.duration; offset += chunkSize) {
      const result = await run(binary, ['-y', '-v', 'error', '-ss', String(offset), '-i', filename,
        '-t', String(chunkSize), '-vn', '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', audioFile], cwd);
      if (result.code !== 0) throw new Error('Audio kon niet worden uitgelezen.');
      const bytes = await readFile(audioPath);
      if (bytes.length < 4000) continue;
      const body = new FormData();
      body.set('file', new Blob([bytes], { type: 'audio/wav' }), audioFile);
      body.set('model', 'whisper-1');
      body.set('response_format', 'verbose_json');
      body.append('timestamp_granularities[]', 'segment');
      const response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
        method: 'POST', headers: { Authorization: 'Bearer ' + token }, body, signal: AbortSignal.timeout(180000)
      });
      if (!response.ok) throw new Error('Spraakanalyse geweigerd.');
      const transcript = await response.json();
      if (!Array.isArray(transcript.segments)) throw new Error('Geen spraaktijdcodes ontvangen.');
      for (const segment of transcript.segments) {
        if (typeof segment.text !== 'string' || !segment.text.trim() || segment.no_speech_prob >= .65 ||
            !Number.isFinite(segment.start) || !Number.isFinite(segment.end) || segment.end <= segment.start) continue;
        ranges.push({ start: Math.max(0, offset + segment.start - .35), end: Math.min(info.duration, offset + segment.end + .45) });
      }
    }
    return { ranges, degraded: false };
  } catch {
    // When speech analysis is unavailable, the audio-bearing video is kept at normal speed.
    return { ranges: [{ start: 0, end: info.duration }], degraded: true };
  } finally {
    await rm(audioPath, { force: true });
  }
}

module.exports = { detectScenes, detectSpeech, measureMotion };
