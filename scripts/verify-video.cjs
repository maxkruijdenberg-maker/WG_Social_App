const assert = require('node:assert/strict');
const { copyFile, mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { createMontage, runFfmpeg } = require('../montage.cjs');
const { requestWithModel } = require('../openai.cjs');
const { makeWgTimeline } = require('../wg-timeline.cjs');

async function verify() {
  const binary = path.resolve(process.argv[2]);
  const logo = path.resolve(process.argv[3]);
  const directory = await mkdtemp(path.join(tmpdir(), 'wg-video-étage-'));
  try {
    const source = path.join(directory, 'Woning – entrée.mp4');
    const reference = path.join(directory, 'Voorbeeld – café.mp4');
    const fixture = await runFfmpeg(binary, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=duration=36:size=240x426:rate=25',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=36', '-c:v', 'libx264', '-c:a', 'aac', '-shortest', 'fixture.mp4'], directory);
    assert.equal(fixture.code, 0, fixture.stderr);
    await copyFile(path.join(directory, 'fixture.mp4'), source);
    await copyFile(path.join(directory, 'fixture.mp4'), reference);
    global.fetch = async (_url, options) => {
      const payload = JSON.parse(options.body);
      assert.equal(payload.model, 'gpt-6.2-sol');
      assert.equal(payload.input, 'Schrijf een bijschrift.');
      return Response.json({ output: [{ content: [{ type: 'output_text', text: 'Testbijschrift' }] }] });
    };
    assert.deepEqual(await requestWithModel('test', { input: 'Schrijf een bijschrift.' }),
      { text: 'Testbijschrift', model: 'GPT‑6.2 Sol', fallback: false });
    global.fetch = async (_url, options) => {
      const payload = JSON.parse(options.body);
      assert.equal(payload.model, 'gpt-6.2-astra');
      assert.equal(payload.input, 'Schrijf een woningbrochure.');
      return Response.json({ output: [{ content: [{ type: 'output_text', text: 'Testbrochure' }] }] });
    };
    assert.deepEqual(await requestWithModel('test', { input: 'Schrijf een woningbrochure.' }, { task: 'document' }),
      { text: 'Testbrochure', model: 'GPT‑6.2 Astra', fallback: false });
    const attempts = [];
    let audioCalls = 0;
    global.fetch = async (url, options) => {
      if (url.endsWith('/audio/transcriptions')) {
        audioCalls++;
        assert.equal(options.body.get('model'), 'whisper-1');
        assert.equal(options.body.get('file').type, 'audio/wav');
        return Response.json({ segments: [{ start: 11, end: 15, text: 'Welkom bij deze woning.', no_speech_prob: .05 }] });
      }
      const payload = JSON.parse(options.body);
      assert.match(payload.input[0].content.find(item => item.text?.includes('Beschermde spraakintervallen')).text, /10.65/);
      assert.ok(payload.input[0].content.some(item => item.text?.includes('Bewegingsprofiel')));
      attempts.push(payload.model);
      const images = payload.input[0].content.filter(item => item.type === 'input_image');
      assert.ok(images.length > 6);
      assert.ok(images.some(item => item.detail === 'high'));
      assert.equal(payload.reasoning.effort, 'high');
      if (payload.model === 'gpt-6.2-astra') {
        return Response.json({error:{code:'model_not_found'}}, {status:404});
      }
      assert.equal(payload.model, 'gpt-6.2-sol');
      assert.ok(images.every(item => item.image_url.startsWith('data:image/jpeg;base64,')));
      return Response.json({ output: [{ content: [{ type: 'output_text', text: JSON.stringify({
        segments: [], format: 'source', brightness: 0, saturation: 1, mute: true, summary: 'WG-woningtour.',
        motionEnd: 36, tempo: [{time: 4, weight: .55}, {time: 12, weight: 1.7}, {time: 24, weight: .7}]
      }) }] }] });
    };
    const details = {
      address: 'Parklaan 24', city: 'Voorbeeldstad', contact: '0123 456 789\ncontact@example.com\nwww.example.com'
    };
    const result = await createMontage(binary, source, reference, 'Maak twee korte fragmenten.', 'test', logo, details);
    assert.deepEqual(attempts, ['gpt-6.2-astra', 'gpt-6.2-sol']);
    assert.equal(audioCalls, 1);
    assert.deepEqual(result.plan.speech.ranges, [{ start: 10.65, end: 15.45 }]);
    assert.match(result.summary, /Herkende spraak speelt op normale snelheid/);
    const timeline = makeWgTimeline(36, 36, result.plan.tempo, result.plan.style, result.plan.speech.ranges);
    const timing = await runFfmpeg(binary, ['-hide_banner', '-i', 'fixture.mp4', '-an',
      '-vf', "select='between(t,12,13)',setpts=" + timeline.expression + ',showinfo', '-f', 'null', '-'], directory);
    const pts = [...timing.stderr.matchAll(/pts_time:([\d.]+)/g)].map(match => Number(match[1]));
    assert.equal(pts.length, 26);
    assert.ok(Math.abs(pts.at(-1) - pts[0] - 1) < .045, 'One second of speech remains one second in the timeline');
    assert.equal(makeWgTimeline(36, 32, [], result.plan.style, [{start:0,end:36}]).duration, 36);
    assert.match(result.summary, /GPT‑6\.2 Sol \(terugvalmodel\)/);
    assert.equal(result.bytes.subarray(4, 8).toString(), 'ftyp');
    await writeFile(path.join(directory, 'output.mp4'), result.bytes);
    const video = await runFfmpeg(binary, ['-hide_banner', '-i', 'output.mp4', '-f', 'null', '-'], directory);
    assert.equal(video.code, 0, video.stderr);
    assert.match(video.stderr, /Video: h264[^\r\n]*240x426/);
    assert.doesNotMatch(video.stderr, /Audio:/);
    assert.match(video.stderr, /Duration: 00:00:26\.[56]/);
    const frameColor = async (time, file = 'output.mp4', x = 10, y = 10) => {
      const frame = await runFfmpeg(binary, ['-v', 'error', '-ss', time, '-i', file,
        '-frames:v', '1', '-vf', 'crop=2:2:' + x + ':' + y + ',format=rgb24', '-f', 'rawvideo', 'pipe:1'], directory);
      assert.equal(frame.code, 0, frame.stderr);
      assert.equal(frame.stdout.length, 12);
      return [...frame.stdout.subarray(0, 3)];
    };
    const opening = await frameColor('0.05');
    const closing = await frameColor('25');
    assert.notDeepEqual(opening, closing);
    assert.ok(closing.every((channel, index) => Math.abs(channel - [14, 39, 59][index]) < 12), closing.join(', '));
    const orange = await createMontage(binary, source, reference, '', 'test', logo, details,
      { plan: result.plan, feedback: 'Maak de adresbalk oranje.' });
    assert.equal(attempts.length, 2, 'Exact color command can be rendered locally');
    assert.equal(orange.plan.style.introColor, 'F28C28');
    assert.deepEqual(orange.plan.tempo, result.plan.tempo);
    await writeFile(path.join(directory, 'orange.mp4'), orange.bytes);
    const intro = await frameColor('1', 'orange.mp4', 200, 400);
    assert.ok(intro.every((channel, index) => Math.abs(channel - [242, 140, 40][index]) < 16), intro.join(', '));

    global.fetch = async (_url, options) => {
      const payload = JSON.parse(options.body);
      assert.match(payload.input[0].content[0].text, /F28C28/);
      assert.match(payload.input[0].content[0].text, /Frisgroene eindkaart/);
      return Response.json({ output: [{ content: [{ type: 'output_text', text: JSON.stringify({
        style: { outroColor: '287348' }, summary: 'Frisgroene eindkaart toegepast.'
      }) }] }] });
    };
    const green = await createMontage(binary, source, reference, '', 'test', logo, details,
      { plan: orange.plan, feedback: 'Frisgroene eindkaart graag, met de rest precies zoals die nu is.' });
    assert.equal(green.plan.style.introColor, 'F28C28');
    assert.equal(green.plan.style.outroColor, '287348');
    assert.deepEqual(green.plan.tempo, result.plan.tempo);
    await writeFile(path.join(directory, 'green.mp4'), green.bytes);
    const outro = await frameColor('25', 'green.mp4');
    assert.ok(outro.every((channel, index) => Math.abs(channel - [40, 115, 72][index]) < 16), outro.join(', '));
    assert.deepEqual(await frameColor('1', 'green.mp4', 200, 400), intro);
    const newSource = path.join(directory, 'Korte rondleiding.mp4');
    const short = await runFfmpeg(binary, ['-y', '-v', 'error', '-i', 'fixture.mp4', '-t', '20', '-c', 'copy',
      'Korte rondleiding.mp4'], directory);
    assert.equal(short.code, 0, short.stderr);
    const scenes = [
      { start: 3, end: 9, kind: 'transit' },
      { start: 10, end: 19, kind: 'detail' }
    ];
    global.fetch = async (url, options) => {
      if (url.endsWith('/audio/transcriptions')) {
        return Response.json({ segments: [{ start: 7, end: 8, text: 'Dit is de hal.', no_speech_prob: .05 }] });
      }
      const payload = JSON.parse(options.body);
      if (payload.text.format.name === 'wg_ending_review') {
        assert.ok(payload.input[0].content.some(item => item.text?.startsWith('Gemaakte montage')));
        assert.ok(payload.input[0].content.some(item => item.text?.startsWith('Bronvideo')));
        return Response.json({ output: [{ content: [{ type: 'output_text',
          text: JSON.stringify({ note: 'De keuken komt rustig in beeld.', correction: { start: 15, end: 17 } })
        }] }] });
      }
      assert.match(payload.input[0].content[0].text, /versnel de stille gang en maak het balkje oranje/i);
      return Response.json({ output: [{ content: [{ type: 'output_text', text: JSON.stringify({
        segments: [], format: 'source', brightness: 0, saturation: 1, mute: true, summary: 'Gang versneld.',
        motionEnd: 20, tempo: [], scenes, style: { introColor: '0E273B' }
      }) }] }] });
    };
    const custom = await createMontage(binary, newSource, reference, 'Versnel de stille gang en maak het balkje oranje.', 'test', logo, details);
    assert.equal(custom.plan.style.introColor, 'F28C28');
    const customTimeline = makeWgTimeline(20, 20, [], custom.plan.style, custom.plan.speech.ranges, custom.plan.scenes);
    assert.ok(custom.plan.scenes.some(scene => scene.kind === 'transit' && scene.start === 15 && scene.end === 17));
    assert.match(custom.summary, /Nacontrole: het gemiste stille loopstuk/);
    const lengthOfSecond = async (start, end) => {
      const rate = await runFfmpeg(binary, ['-hide_banner', '-i', 'fixture.mp4', '-an',
        '-vf', "select='between(t," + start + ',' + end + ")',setpts=" + customTimeline.expression + ',showinfo', '-f', 'null', '-'], directory);
      const positions = [...rate.stderr.matchAll(/pts_time:([\d.]+)/g)].map(match => Number(match[1]));
      assert.ok(positions.length >= 24 && positions.length <= 26, 'Een seconde bronframes verwacht');
      return (positions.at(-1) - positions[0]) * 25 / (positions.length - 1);
    };
    assert.ok(await lengthOfSecond(4, 5) < .75, 'Een stille gang versnelt ook bij een korte bron');
    assert.ok(Math.abs(await lengthOfSecond(7, 8) - 1) < .045, 'Dezelfde gang vertraagt terug naar normale snelheid tijdens spraak');
    assert.ok(Math.abs(await lengthOfSecond(11, 12) - 1) < .045, 'Een woningdetail blijft op normale snelheid');
    assert.ok(await lengthOfSecond(15.6, 16.6) < .75, 'Ook een gemiste late aanloop versnelt na de nacontrole');
    assert.ok(Math.abs(await lengthOfSecond(17.4, 18.4) - 1) < .045, 'De kameronthulling na de aanloop blijft rustig');
    await writeFile(path.join(directory, 'custom.mp4'), custom.bytes);
    const customColor = await frameColor('1', 'custom.mp4', 200, 400);
    assert.ok(customColor.every((channel, index) => Math.abs(channel - [242, 140, 40][index]) < 16), customColor.join(', '));
    console.log('Korte woningvideo: stille gang versneld, spraak en woningdetails beschermd, gecombineerde kleurprompt gerenderd.');
    console.log('Rendered 26.6-second silent WG tour with speed ramp and full-screen contact card.');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

verify().catch(error => { console.error(error.message); process.exitCode = 1; });
