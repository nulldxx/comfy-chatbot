import { escapeHtml, llmReplyDetails, fuzzyScore, expandAliases, applyReplacements, upsertReplacement, deriveFaceDetailPrompt, isVideoUrl,
         fmtDuration, clampVideo, recomputeVideo, DEFAULT_VIDEO_SETTINGS, buildVideoPrompt, i2vTooltip, reorderList,
         normalizeVideoMeta, videoPromptOpts, fl2vaInstruction, I2VA_INSTRUCTION, FL2VA_LANDING,
         formatFscheckResult, computeDiffBox, clampMenuPosition,
         videoOptsPayload, activeAccelerator, VIDEO_OPTIMIZATIONS, TURBO_STEPS, BASE_VIDEO_STEPS,
         splitWorkflowVariant, joinWorkflowVariant, workflowLabelHtml,
         WORKFLOW_VARIANT_SEP, progressPercent, progressCaption,
         archiveParentPath, archiveBreadcrumb, joinArchivePath,
         fmtUptime, runStagePrefix, buildI2vSteps, buildFaceDetailSteps,
         renderMetadataTable, fmtBytes, expandWorkflowVariants,
         videoClipSeconds, videoStoryCount, videoStoryNext, shouldAutoStoryNext, VIDEO_STORY_DEFAULT_COUNT,
         videoStoryInsert, videoStoryDelete, videoStorySetCursor,
         faceMultiPayload, normalizeFaceMultiPrompts, clampFaceMultiMargin,
         FACE_MULTI_DEFAULT_MARGIN, FACE_MULTI_COLOURS,
         CHARACTER_SHEET_PANELS, defaultCharacterSheetPrompts, normalizeCharacterSheet,
         characterSheetPanelsPayload, parseVideoSettingsArgs, videoSettingsCommandLine,
         VIDEO_SETTINGS_USAGE, explicitWorkflowName, parseImageSettingsArgs, imageSettingsCommandLine,
         IMAGE_SETTINGS_RESET, parseVideoUpscaleArgs, videoUpscaleCommandLine, videoUpscalePayload,
         videoUpscaleText, DEFAULT_VIDEO_UPSCALE } from '../../static/js/utils.js';

test('llmReplyDetails folds away the whole reply, escaped', () => {
  const html = llmReplyDetails('{"prompts": ["<lora:x:1>"' + 'y'.repeat(5000));
  expect(html).toMatch(/^<details class="llm-reply"><summary>/);
  expect(html).toContain('&lt;lora:x:1&gt;"' + 'y'.repeat(5000));
  expect(llmReplyDetails(undefined)).toBe('');
  expect(llmReplyDetails('')).toBe('');
});

// ---------------------------------------------------------------------------
// computeDiffBox — locates the changed (face) region for the super tile picker
// ---------------------------------------------------------------------------

// Build a w×h solid-grey RGBA buffer, optionally painting a white rectangle.
function makeImage(w, h, rect) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = 128;
    data[i * 4 + 3] = 255;
  }
  if (rect) {
    for (let y = rect.y; y < rect.y + rect.h; y++) {
      for (let x = rect.x; x < rect.x + rect.w; x++) {
        const i = (y * w + x) * 4;
        data[i] = data[i + 1] = data[i + 2] = 255;
      }
    }
  }
  return data;
}

describe('computeDiffBox', () => {
  test('identical images → null (caller falls back to full image)', () => {
    const a = makeImage(20, 20);
    const b = makeImage(20, 20);
    expect(computeDiffBox(a, b, 20, 20)).toBeNull();
  });

  test('a changed rectangle → padded box containing it', () => {
    const a = makeImage(100, 100);
    const b = makeImage(100, 100, { x: 40, y: 40, w: 20, h: 20 });
    const box = computeDiffBox(a, b, 100, 100, { pad: 0.15, minFrac: 0 });
    // The 20px change padded by 15% (3px) on each side, clamped to the canvas.
    expect(box).toEqual({ x: 37, y: 37, w: 26, h: 26 });
  });

  test('padding is clamped at the image edges', () => {
    const a = makeImage(50, 50);
    const b = makeImage(50, 50, { x: 0, y: 0, w: 10, h: 10 });
    const box = computeDiffBox(a, b, 50, 50, { pad: 0.5, minFrac: 0 });
    expect(box.x).toBe(0);
    expect(box.y).toBe(0);
    expect(box.x + box.w).toBeLessThanOrEqual(50);
  });

  test('a change smaller than minFrac is treated as noise → null', () => {
    const a = makeImage(100, 100);
    const b = makeImage(100, 100, { x: 0, y: 0, w: 1, h: 1 });
    expect(computeDiffBox(a, b, 100, 100)).toBeNull();
  });

  test('mismatched buffer sizes → null', () => {
    const a = makeImage(20, 20);
    const b = makeImage(21, 20);
    expect(computeDiffBox(a, b, 20, 20)).toBeNull();
  });

  test('a sub-threshold difference does not register', () => {
    const a = makeImage(30, 30);
    const b = makeImage(30, 30);
    // Nudge one pixel by less than the default threshold (40) across 3 channels.
    b[0] += 5; b[1] += 5; b[2] += 5;
    expect(computeDiffBox(a, b, 30, 30)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// reorderList
// ---------------------------------------------------------------------------

describe('reorderList', () => {
  test('moves an item forward', () => {
    expect(reorderList(['a', 'b', 'c', 'd'], 0, 2)).toEqual(['b', 'c', 'a', 'd']);
  });

  test('moves an item backward', () => {
    expect(reorderList(['a', 'b', 'c', 'd'], 3, 1)).toEqual(['a', 'd', 'b', 'c']);
  });

  test('from === to is a no-op copy', () => {
    const input = ['a', 'b', 'c'];
    const out = reorderList(input, 1, 1);
    expect(out).toEqual(['a', 'b', 'c']);
    expect(out).not.toBe(input);
  });

  test('does not mutate the input array', () => {
    const input = ['a', 'b', 'c'];
    reorderList(input, 0, 2);
    expect(input).toEqual(['a', 'b', 'c']);
  });

  test('out-of-range indices return an unchanged copy', () => {
    expect(reorderList(['a', 'b'], 5, 0)).toEqual(['a', 'b']);
    expect(reorderList(['a', 'b'], 0, -1)).toEqual(['a', 'b']);
  });
});

// ---------------------------------------------------------------------------
// escapeHtml
// ---------------------------------------------------------------------------

describe('escapeHtml', () => {
  test('passes through plain text unchanged', () => {
    expect(escapeHtml('hello world')).toBe('hello world');
  });

  test('escapes ampersand', () => {
    expect(escapeHtml('a & b')).toBe('a &amp; b');
  });

  test('escapes less-than', () => {
    expect(escapeHtml('<b>bold</b>')).toBe('&lt;b&gt;bold&lt;/b&gt;');
  });

  test('handles combined special characters', () => {
    expect(escapeHtml('<script>alert(1 & 2)</script>')).toBe(
      '&lt;script&gt;alert(1 &amp; 2)&lt;/script&gt;'
    );
  });

  test('coerces non-string input to string', () => {
    expect(escapeHtml(42)).toBe('42');
    expect(escapeHtml(null)).toBe('null');
  });

  test('returns empty string unchanged', () => {
    expect(escapeHtml('')).toBe('');
  });
});

// ---------------------------------------------------------------------------
// fuzzyScore
// ---------------------------------------------------------------------------

describe('fuzzyScore', () => {
  test('returns 0 for empty query', () => {
    expect(fuzzyScore('', 'anything')).toBe(0);
  });

  test('returns -1 when no subsequence match exists', () => {
    expect(fuzzyScore('xyz', 'abcde')).toBe(-1);
  });

  test('returns positive score for exact match', () => {
    expect(fuzzyScore('abc', 'abc')).toBeGreaterThan(0);
  });

  test('returns positive score for subsequence match', () => {
    expect(fuzzyScore('ace', 'abcde')).toBeGreaterThan(0);
  });

  test('consecutive match scores higher than scattered match', () => {
    const consecutive = fuzzyScore('abc', 'abcxxx');   // abc at positions 0,1,2
    const scattered   = fuzzyScore('abc', 'axbxcx');   // a,b,c with gaps
    expect(consecutive).toBeGreaterThan(scattered);
  });

  test('match at start of text scores higher than match in middle', () => {
    const fromStart  = fuzzyScore('ab', 'abcdef');
    const fromMiddle = fuzzyScore('ab', 'xyzabc');
    expect(fromStart).toBeGreaterThan(fromMiddle);
  });

  test('is case-insensitive', () => {
    expect(fuzzyScore('ABC', 'abcdef')).toBe(fuzzyScore('abc', 'abcdef'));
  });

  test('returns -1 when query is longer than text', () => {
    expect(fuzzyScore('abcdef', 'abc')).toBe(-1);
  });
});

// ---------------------------------------------------------------------------
// expandAliases
// ---------------------------------------------------------------------------

describe('expandAliases', () => {
  test('returns text unchanged when aliases map is empty', () => {
    expect(expandAliases('hello world', {})).toBe('hello world');
  });

  test('expands a single matching word', () => {
    expect(expandAliases('ph', { ph: 'professional headshot' }))
      .toBe('professional headshot');
  });

  test('expands a word in the middle of text', () => {
    expect(expandAliases('a ph portrait', { ph: 'professional headshot' }))
      .toBe('a professional headshot portrait');
  });

  test('preserves whitespace around expanded tokens', () => {
    expect(expandAliases('before  ph  after', { ph: 'X' }))
      .toBe('before  X  after');
  });

  test('does not expand partial word matches', () => {
    expect(expandAliases('photo', { ph: 'professional headshot' }))
      .toBe('photo');
  });

  test('expands multiple different aliases in one pass', () => {
    const aliases = { ph: 'professional headshot', bw: 'black and white' };
    expect(expandAliases('a ph bw portrait', aliases))
      .toBe('a professional headshot black and white portrait');
  });

  test('does not expand words not in the alias map', () => {
    expect(expandAliases('hello world', { ph: 'professional headshot' }))
      .toBe('hello world');
  });
});

// ---------------------------------------------------------------------------
// applyReplacements
// ---------------------------------------------------------------------------

describe('applyReplacements', () => {
  test('returns prompt unchanged when replacements list is empty', () => {
    expect(applyReplacements('a cat on a mat', [])).toBe('a cat on a mat');
  });

  test('applies a single replacement', () => {
    expect(applyReplacements('a cat on a mat', [['cat', 'dog']]))
      .toBe('a dog on a mat');
  });

  test('applies multiple replacements in order', () => {
    expect(applyReplacements('hello world', [['hello', 'hi'], ['world', 'earth']]))
      .toBe('hi earth');
  });

  test('replaces all occurrences of a term', () => {
    expect(applyReplacements('cat and cat', [['cat', 'dog']]))
      .toBe('dog and dog');
  });

  test('returns prompt unchanged when no term matches', () => {
    expect(applyReplacements('no matches here', [['xyz', 'abc']]))
      .toBe('no matches here');
  });

  test('handles empty replacement target (removes the term)', () => {
    expect(applyReplacements('remove this word', [['this ', '']]))
      .toBe('remove word');
  });

  test('passes a falsy prompt through unchanged even with replacements', () => {
    expect(applyReplacements(null, [['cat', 'dog']])).toBe(null);
    expect(applyReplacements('', [['cat', 'dog']])).toBe('');
  });
});

// ---------------------------------------------------------------------------
// upsertReplacement
// ---------------------------------------------------------------------------

describe('upsertReplacement', () => {
  test('appends a new pair and reports nothing displaced', () => {
    const list = [];
    expect(upsertReplacement(list, 'cat', 'dog')).toBeNull();
    expect(list).toEqual([['cat', 'dog']]);
  });

  test('overwrites an existing pair instead of appending a duplicate', () => {
    const list = [['cat', 'dog']];
    expect(upsertReplacement(list, 'cat', 'fox')).toBe('dog');
    expect(list).toEqual([['cat', 'fox']]);
  });

  test('keeps the original position when overwriting', () => {
    const list = [['a', '1'], ['b', '2'], ['c', '3']];
    upsertReplacement(list, 'b', 'two');
    expect(list).toEqual([['a', '1'], ['b', 'two'], ['c', '3']]);
  });

  test('is case-sensitive by default', () => {
    const list = [['Cat', 'dog']];
    expect(upsertReplacement(list, 'cat', 'fox')).toBeNull();
    expect(list).toEqual([['Cat', 'dog'], ['cat', 'fox']]);
  });

  test('matches case-insensitively when asked, adopting the new casing', () => {
    const list = [['Cat', 'dog']];
    expect(upsertReplacement(list, 'cAT', 'fox', true)).toBe('dog');
    expect(list).toEqual([['cAT', 'fox']]);
  });

  test('a redefined pair actually takes effect', () => {
    const list = [];
    upsertReplacement(list, 'cat', 'dog');
    upsertReplacement(list, 'cat', 'fox');
    expect(applyReplacements('a cat on a mat', list)).toBe('a fox on a mat');
  });
});

// ---------------------------------------------------------------------------
// deriveFaceDetailPrompt
// ---------------------------------------------------------------------------

describe('deriveFaceDetailPrompt', () => {
  test('returns null for null input', () => {
    expect(deriveFaceDetailPrompt(null)).toBeNull();
  });

  test('returns null for empty string', () => {
    expect(deriveFaceDetailPrompt('')).toBeNull();
  });

  test('returns null when prompt has no LoRA tag', () => {
    expect(deriveFaceDetailPrompt('a woman in a red dress')).toBeNull();
  });

  test('uses "a face" when no subject word is present', () => {
    const result = deriveFaceDetailPrompt('landscape <lora:nature:1.0>');
    expect(result).toMatch(/^a face /);
    expect(result).toContain('<lora:nature:1.0>');
  });

  test('identifies "woman" subject', () => {
    const result = deriveFaceDetailPrompt('a woman in a park <lora:name:1.0>');
    expect(result).toMatch(/a woman's face/);
    expect(result).toContain('<lora:name:1.0>');
  });

  test('identifies "man" subject without matching inside "woman"', () => {
    const result = deriveFaceDetailPrompt('an old man <lora:x:0.8>');
    expect(result).toMatch(/a man's face/);
  });

  test('woman prompt does not produce "man" subject', () => {
    const result = deriveFaceDetailPrompt('a beautiful woman <lora:x:1.0>');
    expect(result).toMatch(/a woman's face/);
    expect(result).not.toMatch(/a man's face/);
  });

  test('includes facial expression found in prompt', () => {
    const result = deriveFaceDetailPrompt('a woman smiling <lora:x:1.0>');
    expect(result).toContain('smiling');
  });

  test('deduplicates repeated expressions', () => {
    const result = deriveFaceDetailPrompt('a woman smiling and smiling <lora:x:1.0>');
    const count = (result.match(/smiling/g) || []).length;
    expect(count).toBe(1);
  });

  test('preserves multiple LoRA tags', () => {
    const result = deriveFaceDetailPrompt('a girl <lora:a:1.0> <lora:b:0.5>');
    expect(result).toContain('<lora:a:1.0>');
    expect(result).toContain('<lora:b:0.5>');
  });

  test('preserves LoRA name and strength verbatim', () => {
    const result = deriveFaceDetailPrompt('a woman <lora:my-model/detail:0.75>');
    expect(result).toContain('<lora:my-model/detail:0.75>');
  });
});

// ---------------------------------------------------------------------------
// isVideoUrl
// ---------------------------------------------------------------------------

describe('isVideoUrl', () => {
  test('matches video extensions', () => {
    expect(isVideoUrl('/images/20240101_clip.mp4')).toBe(true);
    expect(isVideoUrl('/images/20240101_clip.webm')).toBe(true);
  });

  test('is case-insensitive', () => {
    expect(isVideoUrl('/images/CLIP.MP4')).toBe(true);
  });

  test('rejects image extensions', () => {
    expect(isVideoUrl('/images/pic.png')).toBe(false);
    expect(isVideoUrl('/images/anim.gif')).toBe(false);
    expect(isVideoUrl('/images/anim.webp')).toBe(false);
  });

  test('ignores a trailing query string or fragment', () => {
    expect(isVideoUrl('/images/clip.mp4?v=2')).toBe(true);
    expect(isVideoUrl('/images/clip.webm#t=1')).toBe(true);
  });

  test('does not match the extension mid-path', () => {
    expect(isVideoUrl('/images/mp4-thumbnail.png')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Video settings math (fmtDuration / clampVideo / recomputeVideo)
// ---------------------------------------------------------------------------

describe('fmtDuration', () => {
  test('drops the decimal for whole seconds', () => {
    expect(fmtDuration(5)).toBe('5');
    expect(fmtDuration(5.0)).toBe('5');
  });

  test('keeps one decimal otherwise', () => {
    expect(fmtDuration(5.2)).toBe('5.2');
    expect(fmtDuration(5.24)).toBe('5.2');
  });
});

describe('clampVideo', () => {
  test('rounds frames and fps to integers', () => {
    expect(clampVideo('frames', 124.6)).toBe(125);
    expect(clampVideo('fps', 24.4)).toBe(24);
  });

  test('rounds duration to one decimal', () => {
    expect(clampVideo('duration', 5.24)).toBe(5.2);
  });

  test('clamps to the configured limits', () => {
    expect(clampVideo('fps', 999)).toBe(60);
    expect(clampVideo('fps', 0)).toBe(1);
    expect(clampVideo('frames', 99999)).toBe(1000);
  });

  test('snaps video width/height to a multiple of 16', () => {
    expect(clampVideo('width', 1280)).toBe(1280);   // already a multiple of 16
    expect(clampVideo('width', 1290)).toBe(1296);   // rounds up to nearest 16
    expect(clampVideo('height', 727)).toBe(720);    // rounds down to nearest 16
  });

  test('clamps video width/height to range and stays a multiple of 16', () => {
    expect(clampVideo('width', 5000)).toBe(2048);   // max, multiple of 16
    expect(clampVideo('height', 1)).toBe(64);       // min, multiple of 16
  });
});

describe('recomputeVideo', () => {
  test('lock fps: editing duration recomputes frames', () => {
    const s = { duration: 4, frames: 125, fps: 25 };
    recomputeVideo(s, 'fps', 'duration');
    expect(s.fps).toBe(25);
    expect(s.frames).toBe(100);   // 4 × 25
    expect(s.duration).toBe(4);
  });

  test('lock fps: editing frames recomputes duration', () => {
    const s = { duration: 5, frames: 200, fps: 25 };
    recomputeVideo(s, 'fps', 'frames');
    expect(s.fps).toBe(25);
    expect(s.frames).toBe(200);
    expect(s.duration).toBe(8);   // 200 / 25
  });

  test('lock duration: editing fps recomputes frames', () => {
    const s = { duration: 5, frames: 125, fps: 30 };
    recomputeVideo(s, 'duration', 'fps');
    expect(s.duration).toBe(5);
    expect(s.fps).toBe(30);
    expect(s.frames).toBe(150);   // 5 × 30
  });

  test('lock frames: editing fps recomputes duration', () => {
    const s = { duration: 5, frames: 120, fps: 24 };
    recomputeVideo(s, 'frames', 'fps');
    expect(s.frames).toBe(120);
    expect(s.fps).toBe(24);
    expect(s.duration).toBe(5);   // 120 / 24
  });

  test('the locked value is never changed', () => {
    const s = { duration: 5, frames: 125, fps: 25 };
    recomputeVideo(s, 'frames', 'fps');
    expect(s.frames).toBe(125);
  });

  test('editing the locked value is a no-op', () => {
    const s = { duration: 5, frames: 125, fps: 25 };
    recomputeVideo(s, 'fps', 'fps');
    expect(s).toEqual({ duration: 5, frames: 125, fps: 25 });
  });

  test('snaps back when a derived value hits a limit', () => {
    // lock fps=60, push duration high so frames clamps at 1000; duration then
    // snaps to 1000/60 ≈ 16.7 to stay consistent with the clamped frame count.
    const s = { duration: 60, frames: 125, fps: 60 };
    recomputeVideo(s, 'fps', 'duration');
    expect(s.fps).toBe(60);
    expect(s.frames).toBe(1000);
    expect(s.duration).toBe(16.7);
  });

  test('default settings are self-consistent (frames = duration × fps)', () => {
    const { duration, frames, fps } = DEFAULT_VIDEO_SETTINGS;
    expect(frames).toBe(duration * fps);
  });
});

// ---------------------------------------------------------------------------
// MiniMax H3 video prompts
// ---------------------------------------------------------------------------

describe('normalizeVideoMeta', () => {
  test('null or undefined meta gives empty fields', () => {
    const empty = { description: '', soundscape: '', music: '' };
    expect(normalizeVideoMeta(null)).toEqual(empty);
    expect(normalizeVideoMeta(undefined, 'a cat')).toEqual(empty);
  });

  test('trims the H3 fields and ignores base', () => {
    expect(normalizeVideoMeta({ description: ' leaps ', soundscape: ' thud ', music: ' piano ' }, 'a cat'))
      .toEqual({ description: 'leaps', soundscape: 'thud', music: 'piano' });
  });

  test('a partial H3 meta is not mistaken for legacy', () => {
    expect(normalizeVideoMeta({ soundscape: 'thud' }, 'a cat'))
      .toEqual({ description: '', soundscape: 'thud', music: '' });
  });

  test('legacy action is prefixed with the still prompt; audio becomes the soundscape', () => {
    expect(normalizeVideoMeta({ action: ' it leaps down ', audio: ' a meow ' }, 'a cat on a wall'))
      .toEqual({ description: 'a cat on a wall. it leaps down', soundscape: 'a meow', music: '' });
  });

  test('legacy audio alone leaves the description empty', () => {
    expect(normalizeVideoMeta({ action: '', audio: 'a meow' }, 'a cat').description).toBe('');
  });

  test('non-string fields read as empty', () => {
    expect(normalizeVideoMeta({ description: 5, soundscape: null }))
      .toEqual({ description: '', soundscape: '', music: '' });
  });
});

describe('buildVideoPrompt', () => {
  const meta = { description: 'Live-action, cinematic, a cat leaps.', soundscape: 'Paws thud on stone.', music: 'Soft piano.' };

  test('uses the guide\'s exact I2VA instruction', () => {
    expect(I2VA_INSTRUCTION)
      .toBe('For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.');
  });

  test('assembles the I2VA layout', () => {
    expect(buildVideoPrompt('a cat on a wall', meta)).toBe(
      `${I2VA_INSTRUCTION}\n\n` +
      'integrated_multimodal_description: [Shot 1] Live-action, cinematic, a cat leaps.\n\n' +
      'overall_soundscape: Paws thud on stone.\n\n' +
      'non_diegetic_music: Soft piano.');
  });

  test('switches to the FL2VA instruction and landing sentence with an end frame', () => {
    const parts = buildVideoPrompt('a cat', meta, { lastFrame: true, duration: 5 }).split('\n\n');
    expect(parts[0]).toBe(
      'How the reference pictures align with the target video — Picture 1 (from Shot 1) aligns with the ' +
      '0.00-second mark of the target video; Picture 2 (from Shot 1) aligns with the 5.00-second mark of the target video.');
    expect(parts[1]).toBe(`integrated_multimodal_description: [Shot 1] Live-action, cinematic, a cat leaps. ${FL2VA_LANDING}`);
  });

  test('formats the FL2VA duration to two decimals', () => {
    expect(fl2vaInstruction(125 / 24)).toContain('5.21-second mark');
    expect(fl2vaInstruction(undefined)).toContain('Picture 2 (from Shot 1) aligns with the 0.00-second mark');
  });

  test('audio off sends both sound fields as N/A', () => {
    const parts = buildVideoPrompt('a cat', meta, { audio: false }).split('\n\n');
    expect(parts.slice(2)).toEqual(['overall_soundscape: N/A', 'non_diegetic_music: N/A']);
  });

  test('omits an empty soundscape and sends empty music as N/A', () => {
    const parts = buildVideoPrompt('a cat', { description: 'leaps', soundscape: '', music: '' }).split('\n\n');
    expect(parts).toEqual([I2VA_INSTRUCTION, 'integrated_multimodal_description: [Shot 1] leaps', 'non_diegetic_music: N/A']);
  });

  test('uses the still prompt as the description when there is no meta', () => {
    expect(buildVideoPrompt('  a cat on a wall ', null)).toBe(
      `${I2VA_INSTRUCTION}\n\nintegrated_multimodal_description: [Shot 1] a cat on a wall\n\nnon_diegetic_music: N/A`);
  });

  test('migrates a legacy { action, audio } meta', () => {
    expect(buildVideoPrompt('a cat', { action: 'it leaps down', audio: 'a meow' })).toBe(
      `${I2VA_INSTRUCTION}\n\n` +
      'integrated_multimodal_description: [Shot 1] a cat. it leaps down\n\n' +
      'overall_soundscape: a meow\n\n' +
      'non_diegetic_music: N/A');
  });
});

describe('videoPromptOpts', () => {
  const vs = { ...DEFAULT_VIDEO_SETTINGS, frames: 125, fps: 25, audio: true };

  test('no end frame designated', () => {
    expect(videoPromptOpts({ currentVideoSettings: vs, lastFrameUrl: null }, '/images/a.png'))
      .toEqual({ audio: true, lastFrame: false, duration: 5 });
  });

  test('an end frame on another image switches to FL2VA', () => {
    expect(videoPromptOpts({ currentVideoSettings: vs, lastFrameUrl: '/images/b.png' }, '/images/a.png').lastFrame)
      .toBe(true);
  });

  test('an end frame equal to the source image is ignored, as runImage2Video does', () => {
    expect(videoPromptOpts({ currentVideoSettings: vs, lastFrameUrl: '/images/a.png' }, '/images/a.png').lastFrame)
      .toBe(false);
  });

  test('audio reads the checkbox, absent meaning on', () => {
    expect(videoPromptOpts({ currentVideoSettings: { ...vs, audio: false } }, 'x').audio).toBe(false);
    const { audio: _omit, ...noAudio } = vs;
    expect(videoPromptOpts({ currentVideoSettings: noAudio }, 'x').audio).toBe(true);
  });
});

describe('i2vTooltip', () => {
  test('returns the plain label with no meta or empty fields', () => {
    expect(i2vTooltip(null)).toBe('Image to video');
    expect(i2vTooltip(undefined)).toBe('Image to video');
    expect(i2vTooltip({ description: '', soundscape: '', music: 'Piano.' })).toBe('Image to video');
  });

  test('appends the description', () => {
    expect(i2vTooltip({ description: ' it leaps down ', soundscape: 'thud' })).toBe('Image to video: it leaps down');
  });

  test('falls back to the soundscape', () => {
    expect(i2vTooltip({ description: '', soundscape: 'a meow' })).toBe('Image to video: a meow');
  });

  test('reads a legacy action', () => {
    expect(i2vTooltip({ action: 'it leaps down', audio: 'a meow' })).toBe('Image to video: it leaps down');
  });

  test('truncates a long description', () => {
    const out = i2vTooltip({ description: 'x'.repeat(300) }, 20);
    expect(out).toBe(`Image to video: ${'x'.repeat(19)}…`);
  });
});

// ---------------------------------------------------------------------------
// formatFscheckResult
// ---------------------------------------------------------------------------

describe('formatFscheckResult', () => {
  test('not configured', () => {
    expect(formatFscheckResult({ configured: false }))
      .toEqual({ icon: '—', label: 'not configured', tone: 'muted' });
  });

  test('configured but not checked yet (output, pre-first-check)', () => {
    expect(formatFscheckResult({ available: false }).label).toBe('not checked yet');
  });

  test('volume not yet provisioned (skipped)', () => {
    expect(formatFscheckResult({ ok: true, skipped: 'volume absent', clean: true }).label)
      .toBe('volume not yet created');
  });

  test('clean filesystem', () => {
    const f = formatFscheckResult({ ok: true, clean: true, corrected: false, uncorrected: false });
    expect(f).toEqual({ icon: '✓', label: 'clean', tone: 'ok' });
  });

  test('errors repaired', () => {
    const f = formatFscheckResult({ ok: true, clean: false, corrected: true, uncorrected: false });
    expect(f.tone).toBe('warn');
    expect(f.label).toMatch(/repaired/);
  });

  test('uncorrected wins over corrected when both set', () => {
    const f = formatFscheckResult({ ok: true, corrected: true, uncorrected: true });
    expect(f.tone).toBe('error');
    expect(f.label).toMatch(/problems remain/);
  });

  test('check failed surfaces the error message', () => {
    const f = formatFscheckResult({ ok: false, error: 'agent unavailable' });
    expect(f.tone).toBe('error');
    expect(f.label).toMatch(/agent unavailable/);
  });

  test('null / undefined is handled without throwing', () => {
    expect(formatFscheckResult(null).tone).toBe('muted');
    expect(formatFscheckResult(undefined).tone).toBe('muted');
  });
});


// ---------------------------------------------------------------------------
// clampMenuPosition — keeps the media right-click menu inside the viewport.
// The pointer can be anywhere, including the bottom-right corner, where a menu
// drawn at the click point would spill off-screen.
// ---------------------------------------------------------------------------

describe('clampMenuPosition', () => {
  const VW = 1000, VH = 800, W = 200, H = 150;

  test('a click with room to spare uses the click point', () => {
    expect(clampMenuPosition(100, 120, W, H, VW, VH)).toEqual({ left: 100, top: 120 });
  });

  test('a click near the right edge pulls the menu back inside', () => {
    const { left } = clampMenuPosition(950, 100, W, H, VW, VH);
    expect(left + W).toBeLessThanOrEqual(VW);
  });

  test('a click near the bottom edge pulls the menu back inside', () => {
    const { top } = clampMenuPosition(100, 780, W, H, VW, VH);
    expect(top + H).toBeLessThanOrEqual(VH);
  });

  test('the bottom-right corner clamps on both axes at once', () => {
    expect(clampMenuPosition(1000, 800, W, H, VW, VH)).toEqual({ left: 792, top: 642 });
  });

  test('never returns a negative coordinate', () => {
    // A menu taller/wider than the viewport pins to the top-left rather than
    // being pushed off the opposite edge.
    const { left, top } = clampMenuPosition(10, 10, 2000, 2000, VW, VH);
    expect(left).toBeGreaterThanOrEqual(0);
    expect(top).toBeGreaterThanOrEqual(0);
  });

  test('a click at the origin keeps the margin', () => {
    expect(clampMenuPosition(0, 0, W, H, VW, VH)).toEqual({ left: 8, top: 8 });
  });

  test('the margin is configurable', () => {
    expect(clampMenuPosition(0, 0, W, H, VW, VH, 20)).toEqual({ left: 20, top: 20 });
  });
});

// ---------------------------------------------------------------------------
// videoOptsPayload — the /video-settings optimisation toggles on the wire
// ---------------------------------------------------------------------------

describe('videoOptsPayload', () => {
  test('every optimisation key is present, never just the off ones', () => {
    // The server reads an absent key as "on", so an omitted off flag would invert.
    const out = videoOptsPayload(DEFAULT_VIDEO_SETTINGS);
    expect(Object.keys(out).sort()).toEqual(VIDEO_OPTIMIZATIONS.map(o => o.key).sort());
  });

  test('every non-accelerator optimisation mirrors its default flag', () => {
    // Not "all on": a new optimisation may ship off until it has been rendered.
    const out = videoOptsPayload(DEFAULT_VIDEO_SETTINGS);
    VIDEO_OPTIMIZATIONS.filter(o => !o.steps).forEach(({ key, stateKey }) => {
      expect(out[key]).toBe(DEFAULT_VIDEO_SETTINGS[stateKey] !== false);
    });
  });

  test('the fl2va 8-step accelerator is the default, not turbo', () => {
    // accel8ref belongs to the r2v UNET and is opted into from the panel.
    const out = videoOptsPayload(DEFAULT_VIDEO_SETTINGS);
    expect(out).toMatchObject({ turbo: false, accel8fl: true, accel8ref: false });
  });

  test('an off flag is reported as false', () => {
    const out = videoOptsPayload({ ...DEFAULT_VIDEO_SETTINGS, optCache: false });
    expect(out).toEqual({
      turbo: false, accel8fl: true, accel8ref: false,
      cache: false, sage: false, sol: false, kitchen: true, spectrum: false,
    });
  });

  test('a pre-upgrade settings object resolves to the turbo LoRA it chose', () => {
    // Old saved sessions carry an explicit optTurbo:true and no 8-step keys at all;
    // absent reads as on, so all three accelerators would otherwise stack.
    // Every non-accelerator key is absent from that object, and absent reads as on
    // — including ones that ship off by default, which is the documented behaviour.
    const out = videoOptsPayload({ duration: 5, optTurbo: true });
    expect(out).toMatchObject({ turbo: true, accel8fl: false, accel8ref: false });
    VIDEO_OPTIMIZATIONS.filter(o => !o.steps).forEach(({ key }) => {
      expect(out[key]).toBe(true);
    });
  });

  test('never sends two accelerators of different step counts', () => {
    [DEFAULT_VIDEO_SETTINGS, { duration: 5 }, undefined,
     { optTurbo: true, optAccel8Fl: true, optAccel8Ref: true }].forEach(vs => {
      const on = VIDEO_OPTIMIZATIONS.filter(o => o.steps && videoOptsPayload(vs)[o.key]);
      expect(new Set(on.map(o => o.steps)).size).toBeLessThanOrEqual(1);
    });
  });

  test('DEFAULT_VIDEO_SETTINGS carries a flag for every declared optimisation', () => {
    VIDEO_OPTIMIZATIONS.forEach(({ stateKey }) => {
      expect(typeof DEFAULT_VIDEO_SETTINGS[stateKey]).toBe('boolean');
    });
  });

  test('every optimisation carrying a step count also carries a hint', () => {
    expect(VIDEO_OPTIMIZATIONS.filter(o => o.hint).map(o => o.key))
      .toEqual(VIDEO_OPTIMIZATIONS.filter(o => o.steps).map(o => o.key));
    expect(TURBO_STEPS).toBeLessThan(BASE_VIDEO_STEPS);
    VIDEO_OPTIMIZATIONS.filter(o => o.steps).forEach(({ steps }) => {
      expect(steps).toBeLessThan(BASE_VIDEO_STEPS);
    });
  });
});

// ---------------------------------------------------------------------------
// activeAccelerator — which distillation LoRA is actually in force
// ---------------------------------------------------------------------------

describe('activeAccelerator', () => {
  test('the defaults resolve to an 8-step accelerator', () => {
    expect(activeAccelerator(DEFAULT_VIDEO_SETTINGS).steps).toBe(8);
  });

  test('turbo wins when a pre-upgrade session stacks it with the absent 8-step keys', () => {
    expect(activeAccelerator({ optTurbo: true }).key).toBe('turbo');
  });

  test('returns null when every accelerator is off', () => {
    const off = { ...DEFAULT_VIDEO_SETTINGS };
    VIDEO_OPTIMIZATIONS.filter(o => o.steps).forEach(({ stateKey }) => { off[stateKey] = false; });
    expect(activeAccelerator(off)).toBeNull();
  });

  test('either 8-step variant alone resolves to 8 steps', () => {
    expect(activeAccelerator(DEFAULT_VIDEO_SETTINGS).key).toBe('accel8fl');
    const ref = { ...DEFAULT_VIDEO_SETTINGS, optAccel8Fl: false, optAccel8Ref: true };
    expect(activeAccelerator(ref).key).toBe('accel8ref');
  });
});

// ---------------------------------------------------------------------------
// Workflow model variants — the "<workflow>@<model>" wire name
// ---------------------------------------------------------------------------

describe('splitWorkflowVariant / joinWorkflowVariant', () => {
  test('splits a suffixed name into workflow and model', () => {
    expect(splitWorkflowVariant('h3/minimax@fp16')).toEqual({ name: 'h3/minimax', variant: 'fp16' });
  });

  test('an unsuffixed name has no variant', () => {
    expect(splitWorkflowVariant('h3/minimax')).toEqual({ name: 'h3/minimax', variant: null });
  });

  test('splits on the last separator, so a name containing one survives', () => {
    expect(splitWorkflowVariant('odd@name@fp16')).toEqual({ name: 'odd@name', variant: 'fp16' });
  });

  test('an empty half is not a variant', () => {
    expect(splitWorkflowVariant('a@')).toEqual({ name: 'a@', variant: null });
    expect(splitWorkflowVariant('@b')).toEqual({ name: '@b', variant: null });
    expect(splitWorkflowVariant('')).toEqual({ name: '', variant: null });
    expect(splitWorkflowVariant(null)).toEqual({ name: '', variant: null });
  });

  test('the default variant joins to the BARE name, keeping the old wire format', () => {
    expect(joinWorkflowVariant('wf', null)).toBe('wf');
    expect(joinWorkflowVariant('wf', '')).toBe('wf');
  });

  test('round-trips a picked model', () => {
    const wire = joinWorkflowVariant('h3/minimax', 'fp16');
    expect(wire).toBe(`h3/minimax${WORKFLOW_VARIANT_SEP}fp16`);
    expect(splitWorkflowVariant(wire)).toEqual({ name: 'h3/minimax', variant: 'fp16' });
  });
});

describe('workflowLabelHtml', () => {
  test('renders a bare name with no model half', () => {
    expect(workflowLabelHtml('h3/minimax')).toBe('h3/minimax');
  });

  test('renders the model dimmed after the workflow', () => {
    const html = workflowLabelHtml('h3/minimax@fp16');
    expect(html).toContain('h3/minimax');
    expect(html).toContain('fp16');
    expect(html).toContain('color:var(--g-600)');
  });

  test('escapes both halves', () => {
    // Both go through escapeHtml, which covers the markup-significant characters.
    expect(workflowLabelHtml('a<b@c>d')).toBe(
      'a&lt;b <span style="color:var(--g-600);font-size:0.85em">@ c&gt;d</span>');
  });
});

// ---------------------------------------------------------------------------
// progressPercent / progressCaption — the {type:"tick"} progress payload
// ---------------------------------------------------------------------------

describe('progressPercent', () => {
  test('reads a percentage', () => {
    expect(progressPercent({ type: 'tick', percent: 42.5 })).toBe(42.5);
  });

  test('a bare tick has none, so the marquee stays', () => {
    // What a run whose ComfyUI feed never connected sends.
    expect(progressPercent({ type: 'tick' })).toBeNull();
    expect(progressPercent(null)).toBeNull();
    expect(progressPercent({ percent: '80' })).toBeNull();
    expect(progressPercent({ percent: NaN })).toBeNull();
  });

  test('clamps out-of-range values', () => {
    expect(progressPercent({ percent: -5 })).toBe(0);
    expect(progressPercent({ percent: 150 })).toBe(100);
  });

  test('zero is a percentage, not an absence', () => {
    expect(progressPercent({ percent: 0 })).toBe(0);
  });
});

describe('progressCaption', () => {
  test('names the phase and the step within it', () => {
    expect(progressCaption({ phase: 'Sampling', step: 8, steps: 20,
                             node_index: 2, node_total: 4 }))
      .toBe('Sampling — step 8/20 · node 2/4');
  });

  test('a single-step node shows no step counter', () => {
    expect(progressCaption({ phase: 'VAE Decode', step: 1, steps: 1,
                             node_index: 3, node_total: 4 }))
      .toBe('VAE Decode · node 3/4');
  });

  test('node position alone is still useful', () => {
    expect(progressCaption({ node_index: 3, node_total: 9 })).toBe('node 3/9');
  });

  test('node index never exceeds the total', () => {
    expect(progressCaption({ node_index: 5, node_total: 4 })).toBe('node 4/4');
  });

  test('falls back to the queue depth before execution starts', () => {
    expect(progressCaption({ queue: 2 })).toBe('Waiting — 2 ahead in queue');
  });

  test('an empty queue is not worth saying', () => {
    expect(progressCaption({ queue: 0 })).toBeNull();
  });

  test('a bare tick captions nothing', () => {
    expect(progressCaption({ type: 'tick' })).toBeNull();
    expect(progressCaption(null)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Archive browser paths (/archive-explore)
// ---------------------------------------------------------------------------

describe('archiveParentPath', () => {
  test('the root has no parent', () => {
    expect(archiveParentPath('')).toBeNull();
    expect(archiveParentPath(null)).toBeNull();
    expect(archiveParentPath('/')).toBeNull();
  });

  test('one level down climbs to the root', () => {
    expect(archiveParentPath('staging')).toBe('');
  });

  test('deeper paths drop one segment', () => {
    expect(archiveParentPath('staging/beach')).toBe('staging');
    expect(archiveParentPath('staging/beach/deeper')).toBe('staging/beach');
  });

  test('stray slashes normalise away', () => {
    expect(archiveParentPath('/staging/beach/')).toBe('staging');
  });
});

describe('archiveBreadcrumb', () => {
  test('the root is always a crumb', () => {
    expect(archiveBreadcrumb('')).toEqual([{ name: 'archive', path: '' }]);
  });

  test('each segment accumulates its full path', () => {
    expect(archiveBreadcrumb('staging/beach')).toEqual([
      { name: 'archive', path: '' },
      { name: 'staging', path: 'staging' },
      { name: 'beach',   path: 'staging/beach' },
    ]);
  });

  test('the root label is overridable', () => {
    expect(archiveBreadcrumb('', 'Archive')[0].name).toBe('Archive');
  });
});

describe('joinArchivePath', () => {
  test('appends a child to a folder', () => {
    expect(joinArchivePath('', 'staging')).toBe('staging');
    expect(joinArchivePath('staging', 'beach')).toBe('staging/beach');
    expect(joinArchivePath('staging/beach', 'a.png')).toBe('staging/beach/a.png');
  });

  test('refuses anything that would escape the folder', () => {
    expect(joinArchivePath('staging', '..')).toBeNull();
    expect(joinArchivePath('staging', '../../etc')).toBeNull();
    expect(joinArchivePath('staging', '/etc/passwd')).toBeNull();
    expect(joinArchivePath('staging/..', 'beach')).toBeNull();
  });

  test('refuses an empty child', () => {
    expect(joinArchivePath('staging', '')).toBeNull();
    expect(joinArchivePath('staging', null)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// fmtUptime — ComfyTray's uptimeSeconds as a readable clock for /server-status
// ---------------------------------------------------------------------------

describe('fmtUptime', () => {
  test('seconds below a minute', () => {
    expect(fmtUptime(0)).toBe('0s');
    expect(fmtUptime(42.7)).toBe('42s');
    expect(fmtUptime(59)).toBe('59s');
  });

  test('whole minutes below an hour', () => {
    expect(fmtUptime(60)).toBe('1m');
    expect(fmtUptime(3599)).toBe('59m');
  });

  test('hours carry their remaining minutes, and drop them when zero', () => {
    expect(fmtUptime(3600)).toBe('1h');
    expect(fmtUptime(8040)).toBe('2h 14m');
    expect(fmtUptime(7200)).toBe('2h');
  });

  test('days past 24 hours', () => {
    expect(fmtUptime(86400)).toBe('1d');
    expect(fmtUptime(86400 + 4 * 3600)).toBe('1d 4h');
  });

  // The tray sends null for uptimeSeconds while ComfyUI is stopped, so the
  // caller must get an empty string rather than "NaN" to append to its caption.
  test('a stopped tray sends null, which formats as nothing', () => {
    expect(fmtUptime(null)).toBe('');
    expect(fmtUptime(undefined)).toBe('');
    expect(fmtUptime('nonsense')).toBe('');
  });

  test('never goes negative', () => {
    expect(fmtUptime(-5)).toBe('0s');
  });
});

// ---------------------------------------------------------------------------
// Server-side batch runs — stage labels and step builders
// ---------------------------------------------------------------------------

describe('runStagePrefix', () => {
  test('labels the stages the single-run buttons label', () => {
    expect(runStagePrefix('image2video')).toBe('Image2video: ');
    expect(runStagePrefix('face-detail')).toBe('Face detail: ');
  });

  test('a still or text2video shot has no prefix', () => {
    expect(runStagePrefix(undefined)).toBe('');
    expect(runStagePrefix('text2video')).toBe('');
  });
});

function batchState(overrides = {}) {
  return {
    imagePrompts: {}, imageVideoMeta: {},
    image2videoOverridePrompt: null, image2videoReplacements: [],
    lastFaceDetailPrompt: null, faceDetailReplacements: [],
    lastFrameUrl: null,
    currentVideoSettings: { audio: true, frames: 125, fps: 25, duration: 5 },
    ...overrides,
  };
}

describe('buildI2vSteps', () => {
  test('builds each prompt as the 🎬 button would', () => {
    const state = batchState({
      imagePrompts: { '/images/a.png': 'a cat', '/images/b.png': 'a dog' },
      imageVideoMeta: { '/images/b.png': { description: 'runs', soundscape: 'paws', music: '' } },
      image2videoReplacements: [['cat', 'lion']],
    });
    const { steps, skippedVideos, missingPrompt } = buildI2vSteps(['/images/a.png', '/images/b.png'], state);
    expect(skippedVideos).toBe(0);
    expect(missingPrompt).toBeNull();
    expect(steps).toEqual([
      { kind: 'i2v', image: '/images/a.png', sourcePrompt: 'a cat',
        prompt: buildVideoPrompt('a lion', undefined, videoPromptOpts(state, '/images/a.png')) },
      { kind: 'i2v', image: '/images/b.png', sourcePrompt: 'a dog',
        videoMeta: { description: 'runs', soundscape: 'paws', music: '' },
        prompt: buildVideoPrompt('a dog', state.imageVideoMeta['/images/b.png'], videoPromptOpts(state, '/images/b.png')) },
    ]);
  });

  test('carries the end frame, except onto itself', () => {
    const state = batchState({
      imagePrompts: { '/images/a.png': 'a', '/images/end.png': 'b' },
      lastFrameUrl: '/images/end.png',
    });
    const { steps } = buildI2vSteps(['/images/a.png', '/images/end.png'], state);
    expect(steps[0].last_frame).toBe('/images/end.png');
    expect(steps[0].prompt).toContain('Picture 2');
    expect(steps[1].last_frame).toBeUndefined();
  });

  test('the override prompt wins, even with no stored prompt', () => {
    const state = batchState({ image2videoOverridePrompt: 'slow zoom' });
    const { steps } = buildI2vSteps(['/images/a.png'], state);
    expect(steps).toEqual([{ kind: 'i2v', prompt: 'slow zoom', image: '/images/a.png', sourcePrompt: '' }]);
  });

  test('stops at the first image with nothing to build from', () => {
    const state = batchState({ imagePrompts: { '/images/a.png': 'a', '/images/c.png': 'c' } });
    const { steps, missingPrompt } = buildI2vSteps(['/images/a.png', '/images/b.png', '/images/c.png'], state);
    expect(steps.map(s => s.image)).toEqual(['/images/a.png']);
    expect(missingPrompt).toBe('/images/b.png');
  });

  test('skips videos', () => {
    const state = batchState({ imagePrompts: { '/images/a.png': 'a' } });
    const { steps, skippedVideos } = buildI2vSteps(['/images/v.mp4', '/images/a.png'], state);
    expect(skippedVideos).toBe(1);
    expect(steps.map(s => s.image)).toEqual(['/images/a.png']);
  });
});

describe('buildFaceDetailSteps', () => {
  test('derives each prompt and applies replacements', () => {
    const state = batchState({
      imagePrompts: { '/images/a.png': 'a woman smiling <lora:her:0.8>' },
      faceDetailReplacements: [['face', 'visage']],
    });
    const { steps, noPrompt } = buildFaceDetailSteps(['/images/a.png'], state);
    expect(noPrompt).toBe(0);
    expect(steps).toEqual([{
      kind: 'face-detail', image: '/images/a.png',
      prompt: "a woman's visage, smiling <lora:her:0.8>",
      sourcePrompt: 'a woman smiling <lora:her:0.8>',
    }]);
  });

  test('the pinned face prompt is used for every image', () => {
    const state = batchState({ lastFaceDetailPrompt: 'a face <lora:x:1>' });
    const { steps } = buildFaceDetailSteps(['/images/a.png', '/images/b.png'], state);
    expect(steps.map(s => s.prompt)).toEqual(['a face <lora:x:1>', 'a face <lora:x:1>']);
  });

  test('skips images with no LoRA to derive from, and videos, and keeps going', () => {
    const state = batchState({
      imagePrompts: { '/images/a.png': 'a cat', '/images/b.png': 'a man <lora:him:1>' },
      imageVideoMeta: { '/images/b.png': { description: 'waves' } },
    });
    const { steps, noPrompt, skippedVideos } =
      buildFaceDetailSteps(['/images/a.png', '/images/v.mp4', '/images/b.png'], state);
    expect(noPrompt).toBe(1);
    expect(skippedVideos).toBe(1);
    expect(steps.map(s => s.image)).toEqual(['/images/b.png']);
    expect(steps[0].videoMeta).toEqual({ description: 'waves' });
  });
});

// ---------------------------------------------------------------------------
// renderMetadataTable — the right-click "Inspect" table
// ---------------------------------------------------------------------------

describe('renderMetadataTable', () => {
  const full = {
    file: { name: 'a.png', size: 2048, mtime: 0 },
    seed: '18446744073709551615',
    summary: [
      { section: 'prompt', label: 'Prompt', value: 'a <b>cat</b>', node: '6',
        class_type: 'CLIPTextEncode', title: 'Positive' },
      { section: 'sampling', label: 'Steps', value: '20', node: '3',
        class_type: 'KSampler', title: 'KSampler' },
    ],
    prompt: { 3: { class_type: 'KSampler', inputs: {} } },
    workflow: { nodes: [{ id: 3 }, { id: 4 }], links: [] },
    other: { parameters: 'x & y' },
  };

  test('escapes every value', () => {
    const { html } = renderMetadataTable(full);
    expect(html).toContain('a &lt;b&gt;cat&lt;/b&gt;');
    expect(html).toContain('x &amp; y');
    expect(html).not.toContain('<b>cat</b>');
  });

  test('sections in order, node title shown', () => {
    const { html } = renderMetadataTable(full);
    const order = ['File', 'Prompts', 'Sampling', 'Other metadata', 'Graphs']
      .map(h => html.indexOf(`<th colspan="3">${h}</th>`));
    expect(order.every(i => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).toContain('#6 Positive · CLIPTextEncode');
    expect(html).toContain('2 nodes');
  });

  test('copy texts are raw values and compact JSON, not in attributes', () => {
    const { html, copies } = renderMetadataTable(full);
    expect(copies).toContain('a <b>cat</b>');
    expect(copies).toContain('18446744073709551615');
    expect(copies).toContain(JSON.stringify(full.workflow));
    expect(html).not.toContain(JSON.stringify(full.workflow));  // pretty in view only
    expect(html.match(/data-copy-idx=/g).length).toBe(copies.length);
  });

  test('empty file says so but still shows file and seed', () => {
    const { html, copies } = renderMetadataTable({
      file: { name: 'a.jpg', size: 10 }, seed: '7', summary: [], prompt: null, workflow: null, other: {},
    });
    expect(html).toContain('No ComfyUI metadata');
    expect(html).toContain('Recorded seed');
    expect(html).not.toContain('Graphs');
    expect(copies).toEqual(['a.jpg', '7']);
  });
});

describe('fmtBytes', () => {
  test('units', () => {
    expect(fmtBytes(500)).toBe('500 B');
    expect(fmtBytes(2048)).toBe('2.0 KB');
    expect(fmtBytes(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(fmtBytes(300 * 1024)).toBe('300 KB');
  });
});

describe('expandWorkflowVariants', () => {
  test('a workflow with no variants is a single bare entry', () => {
    expect(expandWorkflowVariants(['flux'], [[]])).toEqual([
      { wire: 'flux', workflow: 'flux', model: null, isDefault: false },
    ]);
  });

  test('a single variant is not a choice', () => {
    expect(expandWorkflowVariants(['flux'], [['flux_fp8']])).toEqual([
      { wire: 'flux', workflow: 'flux', model: null, isDefault: false },
    ]);
  });

  test('alternates expand to one entry each, the first stored bare as the default', () => {
    expect(expandWorkflowVariants(['h3'], [['int8', 'fp16']])).toEqual([
      { wire: 'h3', workflow: 'h3', model: 'int8', isDefault: true },
      { wire: 'h3@fp16', workflow: 'h3', model: 'fp16', isDefault: false },
    ]);
  });

  test('mixed workflows keep their order; missing variant arrays read as none', () => {
    const out = expandWorkflowVariants(['a', 'b', 'c'], [[], ['x', 'y', 'z']]);
    expect(out.map(e => e.wire)).toEqual(['a', 'b', 'b@y', 'b@z', 'c']);
  });
});

// ---------------------------------------------------------------------------
// /video-story helpers
// ---------------------------------------------------------------------------

describe('videoClipSeconds', () => {
  test('derives from frames / fps', () => {
    expect(videoClipSeconds({ frames: 120, fps: 24, duration: 9 })).toBe(5);
  });
  test('falls back to duration without fps', () => {
    expect(videoClipSeconds({ duration: 7 })).toBe(7);
    expect(videoClipSeconds(null)).toBe(0);
  });
});

describe('videoStoryCount', () => {
  test('uses /iterations when set', () => {
    expect(videoStoryCount(4)).toBe(4);
  });
  test('1 (unset) or garbage gives the default', () => {
    expect(videoStoryCount(1)).toBe(VIDEO_STORY_DEFAULT_COUNT);
    expect(videoStoryCount(undefined)).toBe(VIDEO_STORY_DEFAULT_COUNT);
  });
});

describe('videoStoryNext', () => {
  const items = [{ description: 'a' }, { description: 'b' }];
  test('no story is null', () => {
    expect(videoStoryNext(null)).toBeNull();
  });
  test('fresh story starts at row 0', () => {
    expect(videoStoryNext({ items, cursor: -1 })).toEqual({ index: 0, item: items[0] });
    expect(videoStoryNext({ items })).toEqual({ index: 0, item: items[0] });
  });
  test('moves on from the cursor', () => {
    expect(videoStoryNext({ items, cursor: 0 })).toEqual({ index: 1, item: items[1] });
  });
  test('null after the last row', () => {
    expect(videoStoryNext({ items, cursor: 1 })).toBeNull();
  });
});

describe('videoStoryInsert', () => {
  const blank = { description: '', soundscape: '', music: 'N/A' };
  test('with no cursor inserts at the top and selects it', () => {
    const st = { items: [{ description: 'a' }], cursor: -1 };
    videoStoryInsert(st);
    expect(st.items).toEqual([blank, { description: 'a' }]);
    expect(st.cursor).toBe(0);
  });
  test('inserts after the cursor and moves onto it', () => {
    const st = { items: [{ description: 'a' }, { description: 'b' }], cursor: 0 };
    videoStoryInsert(st);
    expect(st.items.map(i => i.description)).toEqual(['a', '', 'b']);
    expect(st.cursor).toBe(1);
  });
  test('works on an empty story', () => {
    const st = { items: [] };
    videoStoryInsert(st);
    expect(st.items).toEqual([blank]);
    expect(st.cursor).toBe(0);
  });
});

describe('videoStoryDelete', () => {
  const mk = cursor => ({ items: [{ description: 'a' }, { description: 'b' }, { description: 'c' }], cursor });
  test('deletes the cursor row and falls back to the previous row', () => {
    const st = mk(1);
    videoStoryDelete(st);
    expect(st.items.map(i => i.description)).toEqual(['a', 'c']);
    expect(st.cursor).toBe(0);
    expect(videoStoryNext(st).item.description).toBe('c');
  });
  test('deleting the first row clears the cursor', () => {
    const st = mk(0);
    videoStoryDelete(st);
    expect(st.items.map(i => i.description)).toEqual(['b', 'c']);
    expect(st.cursor).toBe(-1);
  });
  test('no-op without a cursor', () => {
    const st = mk(-1);
    videoStoryDelete(st);
    expect(st.items).toHaveLength(3);
    expect(st.cursor).toBe(-1);
  });
});

describe('videoStorySetCursor', () => {
  const st = { items: [{}, {}, {}], cursor: -1 };
  test('selects a row, toggles off when clicked again, ignores out of range', () => {
    videoStorySetCursor(st, 2);
    expect(st.cursor).toBe(2);
    videoStorySetCursor(st, 2);
    expect(st.cursor).toBe(-1);
    videoStorySetCursor(st, 5);
    expect(st.cursor).toBe(-1);
  });
});

describe('shouldAutoStoryNext', () => {
  const story = (cursor, n = 3) => ({ items: Array.from({ length: n }, () => ({ description: 'x' })), cursor });
  const base = { auto: true, story: story(0), ok: true, url: '/images/clip.mp4' };

  test('presses ⏭ on a finished video while rows remain', () => {
    expect(shouldAutoStoryNext(base)).toBe(true);
  });
  test('off when the toggle is off', () => {
    expect(shouldAutoStoryNext({ ...base, auto: false })).toBe(false);
  });
  test('stops on a failed or cancelled run', () => {
    expect(shouldAutoStoryNext({ ...base, ok: false })).toBe(false);
  });
  test('needs a video result', () => {
    expect(shouldAutoStoryNext({ ...base, url: null })).toBe(false);
    expect(shouldAutoStoryNext({ ...base, url: '/images/still.png' })).toBe(false);
  });
  test('stops after the last row', () => {
    expect(shouldAutoStoryNext({ ...base, story: story(2) })).toBe(false);
  });
  test('no story, no press', () => {
    expect(shouldAutoStoryNext({ ...base, story: null })).toBe(false);
  });
});

describe('multi-face face-detail helpers', () => {
  test('faceMultiPayload sends only painted, prompted slots', () => {
    const r = faceMultiPayload([
      { painted: true, prompt: 'alice <lora:a:1>' },
      { painted: false, prompt: 'ignored' },
      { painted: true, prompt: 'bob' },
      { painted: false, prompt: '' },
    ]);
    expect(r).toEqual({ slots: [0, 2], missing: [], error: null });
  });

  test('faceMultiPayload flags painted faces with no prompt', () => {
    const r = faceMultiPayload([
      { painted: true, prompt: '  ' },
      { painted: true, prompt: 'x' },
      { painted: true, prompt: '' },
      { painted: false, prompt: '' },
    ]);
    expect(r.missing).toEqual([0, 2]);
    expect(r.error).toBe('Face 1, 3 needs a prompt.');
  });

  test('faceMultiPayload needs at least one painted face', () => {
    expect(faceMultiPayload([{ painted: false, prompt: 'p' }]).error).toMatch(/Paint at least one/);
  });

  test('normalizeFaceMultiPrompts always yields four string-or-null slots', () => {
    expect(normalizeFaceMultiPrompts(undefined)).toEqual([null, null, null, null]);
    expect(normalizeFaceMultiPrompts([' a ', '', 3])).toEqual(['a', null, null, null]);
    expect(normalizeFaceMultiPrompts(['a', 'b', 'c', 'd', 'e'])).toEqual(['a', 'b', 'c', 'd']);
  });

  test('clampFaceMultiMargin clamps and defaults', () => {
    expect(clampFaceMultiMargin(undefined)).toBe(FACE_MULTI_DEFAULT_MARGIN);
    expect(clampFaceMultiMargin('35')).toBe(35);
    expect(clampFaceMultiMargin(-4)).toBe(0);
    expect(clampFaceMultiMargin(9999)).toBe(100);
  });

  test('one overlay colour per slot', () => {
    expect(FACE_MULTI_COLOURS).toHaveLength(4);
  });
});

// ---------------------------------------------------------------------------
// /character-sheet helpers
// ---------------------------------------------------------------------------

describe('character sheet', () => {
  test('seven panels with unique keys, matching the server layout', () => {
    const keys = CHARACTER_SHEET_PANELS.map(p => p.key);
    expect(keys).toEqual(['portrait', 'front', 'side', 'rear', 'neutral', 'smile', 'shocked']);
    expect(defaultCharacterSheetPrompts().side).toMatch(/profile/);
  });

  test('normalize fills defaults and drops junk', () => {
    const s = normalizeCharacterSheet({
      source: '/images/a.png',
      prompts: { front: 'custom', bogus: 'x', side: 7 },
      results: { front: '/images/f.png', bogus: '/images/b.png', rear: '' },
    });
    expect(s.source).toBe('/images/a.png');
    expect(s.prompts.front).toBe('custom');
    expect(s.prompts.side).toBe(defaultCharacterSheetPrompts().side);
    expect(s.prompts.bogus).toBeUndefined();
    expect(s.results).toEqual({ front: '/images/f.png' });
    expect(normalizeCharacterSheet(null)).toEqual({
      source: null, prompts: defaultCharacterSheetPrompts(), results: {},
    });
  });

  test('payload attaches cached results unless forced fresh', () => {
    const s = normalizeCharacterSheet({ results: { front: '/images/f.png' } });
    s.prompts.front = '  trimmed  ';
    const all = characterSheetPanelsPayload(s);
    expect(all).toHaveLength(7);
    expect(all[1]).toEqual({ key: 'front', prompt: 'trimmed', cached: '/images/f.png' });
    expect(all[0].cached).toBeUndefined();
    expect(characterSheetPanelsPayload(s, ['front'], false)).toEqual([{ key: 'front', prompt: 'trimmed' }]);
  });
});

// ---------------------------------------------------------------------------
// parseVideoSettingsArgs / videoSettingsCommandLine — /video-settings flags
// ---------------------------------------------------------------------------

describe('parseVideoSettingsArgs', () => {
  const base = () => ({ settings: { ...DEFAULT_VIDEO_SETTINGS }, lock: 'fps', steps: 8 });
  const parse = (line, cur = base()) => parseVideoSettingsArgs(line.split(/\s+/).filter(Boolean), cur);

  test('-steps sets the override and leaves everything else alone', () => {
    const cur = base();
    const res = parse('-steps 25', cur);
    expect(res).toEqual({ settings: cur.settings, lock: 'fps', steps: 25 });
  });

  test('-steps default clears the override', () => {
    expect(parse('-steps default').steps).toBeNull();
  });

  test('flag names and values are case-insensitive', () => {
    const res = parse('-AUDIO Off -Sage ON');
    expect(res.settings.audio).toBe(false);
    expect(res.settings.optSage).toBe(true);
  });

  test('on/off accepts the usual boolean words', () => {
    ['on', 'true', 'yes', '1'].forEach(v => expect(parse(`-cache ${v}`).settings.optCache).toBe(true));
    ['off', 'false', 'no', '0'].forEach(v => expect(parse(`-cache ${v}`).settings.optCache).toBe(false));
  });

  test('-size is range-clamped but taken as written otherwise', () => {
    const res = parse('-size 1281x5000');
    expect(res.settings.width).toBe(1281);
    expect(res.settings.height).toBe(2048);
  });

  test('one timing value re-derives the third against the lock', () => {
    // lock fps 25, duration 5 -> 10: frames follow.
    const res = parse('-duration 10');
    expect(res.settings).toMatchObject({ duration: 10, fps: 25, frames: 250 });
  });

  test('-lock applies before the timing values, wherever it is written', () => {
    const res = parse('-fps 50 -lock frames');
    expect(res.lock).toBe('frames');
    expect(res.settings).toMatchObject({ frames: 125, fps: 50, duration: 2.5 });
  });

  test('editing the locked value holds fps (or duration, for fps) instead of doing nothing', () => {
    expect(parse('-fps 50').settings).toMatchObject({ fps: 50, duration: 5, frames: 250 });
    const cur = { ...base(), lock: 'frames' };
    expect(parse('-frames 50', cur).settings).toMatchObject({ frames: 50, fps: 25, duration: 2 });
  });

  test('all three timing values are taken exactly as given', () => {
    const res = parse('-duration 4.8 -frames 121 -fps 25');
    expect(res.settings).toMatchObject({ duration: 4.8, frames: 121, fps: 25 });
  });

  test('switching an accelerator on switches off other step counts and sets its steps', () => {
    const res = parse('-turbo on');
    expect(res.settings.optTurbo).toBe(true);
    expect(res.settings.optAccel8Fl).toBe(false);
    expect(res.steps).toBe(4);
  });

  test('switching the last accelerator off returns steps to the workflow default', () => {
    expect(parse('-accel8fl off').steps).toBeNull();
  });

  test('an explicit -steps wins over the accelerator, wherever it is written', () => {
    expect(parse('-steps 12 -turbo on').steps).toBe(12);
    expect(parse('-turbo on -steps 12').steps).toBe(12);
  });

  test('-reset starts from the defaults, then applies the other flags', () => {
    const cur = { settings: { ...DEFAULT_VIDEO_SETTINGS, fps: 12, audio: false }, lock: 'frames', steps: 30 };
    const res = parse('-sage on -reset', cur);
    expect(res.settings).toEqual({ ...DEFAULT_VIDEO_SETTINGS, optSage: true });
    expect(res.lock).toBe('fps');
    expect(res.steps).toBe(8);
  });

  test.each([
    ['-bogus on', /unknown flag -bogus/],
    ['-steps', /needs a value/],
    ['-steps 0', /-steps/],
    ['-steps 201', /-steps/],
    ['-steps 2.5', /-steps/],
    ['-fps fast', /-fps must be a number/],
    ['-lock width', /-lock/],
    ['-size 960', /-size/],
    ['-audio maybe', /-audio/],
    ['-sage maybe', /-sage/],
    ['steps 25', /expected a flag/],
  ])('%s is an error', (line, re) => {
    const cur = base();
    const before = JSON.stringify(cur);
    const res = parse(line, cur);
    expect(res.error).toMatch(re);
    expect(JSON.stringify(cur)).toBe(before);
  });

  test('never mutates the settings it was given', () => {
    const cur = base();
    const before = JSON.stringify(cur);
    parse('-duration 9 -turbo on -size 640x640 -audio off', cur);
    expect(JSON.stringify(cur)).toBe(before);
  });

  test('the usage line names every optimisation flag', () => {
    VIDEO_OPTIMIZATIONS.forEach(o => expect(VIDEO_SETTINGS_USAGE).toContain(`-${o.key}`));
  });
});

describe('videoSettingsCommandLine', () => {
  test('writes the full state', () => {
    expect(videoSettingsCommandLine(DEFAULT_VIDEO_SETTINGS, 'fps', 8)).toBe(
      '/video-settings -duration 5 -frames 125 -fps 25 -lock fps -size 960x540 -audio on -upscale off -steps 8 ' +
      '-turbo off -accel8fl on -accel8ref off -cache on -sage off -sol off -kitchen on -spectrum off');
  });

  test('a null steps override is written as default', () => {
    expect(videoSettingsCommandLine(DEFAULT_VIDEO_SETTINGS, 'fps', null)).toContain('-steps default');
  });

  test('stacked accelerators are written as they go on the wire', () => {
    // A pre-8-step session: turbo explicitly on, 8-step keys absent (read as on).
    const old = { duration: 5, frames: 125, fps: 25, width: 960, height: 540, optTurbo: true };
    const line = videoSettingsCommandLine(old, 'fps', 4);
    expect(line).toContain('-turbo on -accel8fl off -accel8ref off');
  });

  test.each([
    [{ ...DEFAULT_VIDEO_SETTINGS }, 'fps', 8],
    [{ ...DEFAULT_VIDEO_SETTINGS, duration: 4.8, frames: 121, fps: 25, audio: false,
       width: 1280, height: 720, optSage: true, optCache: false }, 'frames', null],
    [{ ...DEFAULT_VIDEO_SETTINGS, optTurbo: true, optAccel8Fl: false }, 'duration', 30],
  ])('round-trips through parseVideoSettingsArgs (%#)', (settings, lock, steps) => {
    const line = videoSettingsCommandLine(settings, lock, steps);
    const tokens = line.split(' ').slice(1);
    // Start from something entirely different, as a macro might.
    const cur = { settings: { ...DEFAULT_VIDEO_SETTINGS, fps: 12, frames: 7, duration: 0.6, optSol: true },
      lock: 'duration', steps: 99 };
    const res = parseVideoSettingsArgs(tokens, cur);
    expect(res.settings).toEqual(settings);
    expect(res.lock).toBe(lock);
    expect(res.steps).toBe(steps);
  });
});

describe('explicitWorkflowName', () => {
  test('a bare pick of a multi-model workflow names its default model', () => {
    expect(explicitWorkflowName('wan22', ['int8', 'fp16'])).toBe('wan22@int8');
  });
  test('an explicit pick is kept as it is', () => {
    expect(explicitWorkflowName('wan22@fp16', ['int8', 'fp16'])).toBe('wan22@fp16');
  });
  test('a single-model workflow stays bare', () => {
    expect(explicitWorkflowName('flux', [])).toBe('flux');
    expect(explicitWorkflowName('flux', ['only'])).toBe('flux');
    expect(explicitWorkflowName('flux', undefined)).toBe('flux');
  });
});

describe('/video-upscale-settings flags', () => {
  const parse = (line, cur) => parseVideoUpscaleArgs(line.split(/\s+/).filter(Boolean), cur);

  test('changes only what is given', () => {
    const cur = { ...DEFAULT_VIDEO_UPSCALE, model: 'nyx', shortSide: 720 };
    expect(parse('-FPS 0', cur).settings).toEqual({ ...cur, minFps: 0 });
    expect(parse('-reset -size 1440', cur).settings).toEqual({ ...DEFAULT_VIDEO_UPSCALE, shortSide: 1440 });
  });

  test('-format brings its quality unless one is given', () => {
    expect(parse('-format mp4').settings.quality).toBe(18);
    expect(parse('-quality 20 -format mp4').settings.quality).toBe(20);
    // The format it already has leaves a chosen quality alone.
    expect(parse('-format webm', { ...DEFAULT_VIDEO_UPSCALE, quality: 30 }).settings.quality).toBe(30);
  });

  test('numbers are kept within what the node accepts', () => {
    expect(parse('-size 99999 -quality 0 -fps 500').settings)
      .toMatchObject({ shortSide: 4320, quality: 1, minFps: 120 });
    expect(parse('-size 721').settings.shortSide).toBe(722);
  });

  test.each([
    ['-model best', /-model/], ['-format avi', /-format/], ['-size big', /-size/], ['-size', /needs a value/],
    ['-bogus 1', /unknown flag/], ['-constructor 1', /unknown flag/], ['1080', /expected a flag/],
  ])('%s is an error', (line, re) => expect(parse(line).error).toMatch(re));

  test('the printed line reproduces the settings', () => {
    const s = { model: 'proteus', shortSide: 2160, quality: 21, format: 'mp4', minFps: 30 };
    expect(parse(videoUpscaleCommandLine(s).split(' ').slice(1).join(' ')).settings).toEqual(s);
    expect(videoUpscalePayload(s)).toEqual({ model: 'proteus', short_side: 2160, quality: 21, format: 'mp4', min_fps: 30 });
    expect(videoUpscaleText(s)).toContain('Proteus');
  });

  test('/video-settings -upscale is off unless asked for, and round-trips', () => {
    const base = { settings: { ...DEFAULT_VIDEO_SETTINGS }, lock: 'fps', steps: 8 };
    expect(DEFAULT_VIDEO_SETTINGS.autoUpscale).toBe(false);
    const on = parseVideoSettingsArgs(['-upscale', 'on'], base);
    expect(on.settings.autoUpscale).toBe(true);
    const line = videoSettingsCommandLine(on.settings, on.lock, on.steps);
    expect(line).toContain('-upscale on');
    expect(parseVideoSettingsArgs(line.split(' ').slice(1), base)).toEqual(on);
    expect(parseVideoSettingsArgs(['-reset'], on).settings.autoUpscale).toBe(false);
    expect(parseVideoSettingsArgs(['-upscale', 'maybe'], base).error).toMatch(/-upscale/);
  });
});

describe('parseImageSettingsArgs / imageSettingsCommandLine', () => {
  const parse = (line, cur = { resolution: { width: 1024, height: 1024 }, steps: 25 }) =>
    parseImageSettingsArgs(line.split(/\s+/).filter(Boolean), cur);

  test('-steps changes only the steps', () => {
    expect(parse('-steps 30')).toEqual({ resolution: { width: 1024, height: 1024 }, steps: 30 });
  });

  test('"default" clears either override', () => {
    expect(parse('-size default -steps DEFAULT')).toEqual({ resolution: null, steps: null });
  });

  test('-size is range-clamped', () => {
    expect(parse('-size 10x9000').resolution).toEqual({ width: 64, height: 8192 });
  });

  test('-reset is the panel Reset, then the other flags', () => {
    expect(parse('-reset')).toEqual({ resolution: IMAGE_SETTINGS_RESET, steps: null });
    expect(parse('-steps 12 -reset')).toEqual({ resolution: IMAGE_SETTINGS_RESET, steps: 12 });
  });

  test.each([
    ['-bogus 1', /unknown flag/], ['-steps', /needs a value/], ['-steps 0', /-steps/],
    ['-size 1024', /-size/], ['size 1x1', /expected a flag/],
  ])('%s is an error and changes nothing', (line, re) => {
    const cur = { resolution: { width: 1024, height: 1024 }, steps: 25 };
    const before = JSON.stringify(cur);
    expect(parse(line, cur).error).toMatch(re);
    expect(JSON.stringify(cur)).toBe(before);
  });

  test.each([
    [{ width: 1365, height: 768 }, 30],
    [null, null],
    [null, 8],
  ])('round-trips (%#)', (resolution, steps) => {
    const line = imageSettingsCommandLine(resolution, steps);
    expect(line.startsWith('/image-settings ')).toBe(true);
    const res = parseImageSettingsArgs(line.split(' ').slice(1), { resolution: { width: 640, height: 640 }, steps: 99 });
    expect(res).toEqual({ resolution, steps });
  });
});
