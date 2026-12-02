const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const n = value => Number(value.toFixed(8));

function mergeRanges(ranges, end) {
  const sorted = ranges.map(({ start, end: stop }) => ({ start: clamp(start, 0, end), end: clamp(stop, 0, end) }))
    .filter(range => range.end > range.start).sort((a, b) => a.start - b.start);
  const merged = [];
  for (const range of sorted) {
    const previous = merged.at(-1);
    if (previous && range.start - previous.end < .35) previous.end = Math.max(previous.end, range.end);
    else merged.push(range);
  }
  return merged;
}

function makeWgTimeline(duration, suggestedEnd, points, style, speech = [], scenes) {
  const sceneRanges = Array.isArray(scenes) ? scenes.filter(scene => Number.isFinite(scene?.start) &&
    Number.isFinite(scene?.end) && scene.end > scene.start).sort((a, b) => a.start - b.start) : null;
  const lastSpeech = Math.max(0, ...speech.map(range => range.end));
  const lastScene = Math.max(0, ...(sceneRanges || []).map(scene => scene.end));
  const end = Number.isFinite(suggestedEnd)
    ? clamp(Math.max(suggestedEnd, lastSpeech, lastScene), Math.min(duration, Math.max(4, duration * .55)), duration)
    : duration;
  const target = Math.max(3, style.targetSeconds - style.cardSeconds);
  const transit = sceneRanges ? mergeRanges(sceneRanges.filter(scene => scene.kind === 'transit'), end) : [];
  if ((sceneRanges && !transit.length) || (!sceneRanges && end <= target)) {
    return { end, duration: end, expression: 'PTS' };
  }

  const protectedRanges = mergeRanges([{ start: 0, end: style.openingSeconds }, ...speech, ...(sceneRanges || []).filter(scene => scene.kind === 'detail'), { start: end - 1.3, end }], end);
  const tempo = Array.isArray(points) ? points.filter(point => Number.isFinite(point?.time) && Number.isFinite(point?.weight))
    .sort((a, b) => a.time - b.time).slice(0, 14) : [];
  const knots = [];
  function push(time, weight, locked = false) {
    if (Math.abs(time - (knots.at(-1)?.time ?? -1)) < .000001) return;
    knots.push({ time, weight, locked });
  }
  for (const [index, range] of protectedRanges.entries()) {
    push(range.start, 1, true);
    push(range.end, 1, true);
    const next = protectedRanges[index + 1];
    if (!next) break;
    if (sceneRanges) {
      for (const scene of transit) {
        const start = Math.max(range.end, scene.start), stop = Math.min(next.start, scene.end);
        if (stop - start < .5) continue;
        const ramp = Math.min(.38, (stop - start) / 3);
        push(start, 1, true);
        const interior = tempo.filter(point => point.time > start + ramp && point.time < stop - ramp);
        push(start + ramp, interior[0]?.weight ?? 1);
        for (const point of interior) push(point.time, point.weight);
        push(stop - ramp, interior.at(-1)?.weight ?? 1);
        push(stop, 1, true);
      }
    } else {
      const gap = next.start - range.end;
      const ramp = Math.min(.38, gap / 3);
      const interior = tempo.filter(point => point.time > range.end + ramp && point.time < next.start - ramp);
      push(range.end + ramp, interior[0]?.weight ?? 1);
      for (const point of interior) push(point.time, point.weight);
      push(next.start - ramp, interior.at(-1)?.weight ?? 1);
    }
  }
  if (knots.every(point => point.locked)) return { end, duration: end, expression: 'PTS' };

  const paces = scale => knots.map(knot => knot.locked ? 1 : clamp(clamp(knot.weight, .55, 1.7) * scale, .26, 1));
  function total(pace) {
    return knots.slice(1).reduce((sum, knot, index) => sum +
      (knot.time - knots[index].time) * (pace[index] + pace[index + 1]) / 2, 0);
  }
  let low = 0, high = sceneRanges ? .60 : 2;
  for (let i = 0; i < 28; i++) {
    const middle = (low + high) / 2;
    if (total(paces(middle)) < target) low = middle;
    else high = middle;
  }
  const pace = paces((low + high) / 2);
  const pieces = [];
  let outputTime = 0;
  for (let i = 0; i < knots.length - 1; i++) {
    const start = knots[i].time, stop = knots[i + 1].time;
    const dt = stop - start;
    const elapsed = '(T-' + n(start) + ')';
    pieces.push({ stop, formula: n(outputTime) + '+' + n(pace[i]) + '*' + elapsed + '+('
      + n((pace[i + 1] - pace[i]) / (2 * dt)) + ')*' + elapsed + '*' + elapsed });
    outputTime += dt * (pace[i] + pace[i + 1]) / 2;
  }
  let expression = n(outputTime) + '+(T-' + n(end) + ')';
  for (const { stop, formula } of pieces.reverse()) expression = 'if(lt(T,' + n(stop) + '),' + formula + ',' + expression + ')';
  return { end, duration: outputTime, expression: "'" + expression + "/TB'", protectedRanges };
}

module.exports = { makeWgTimeline };
