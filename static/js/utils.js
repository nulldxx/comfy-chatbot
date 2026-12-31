// Pure utility functions shared between the browser app and Jest unit tests.
// No DOM dependencies — every function here is a plain transformation.

// Custom drag-and-drop MIME type carrying a chat media URL when a generated image or
// video is dragged into the /references table. Distinct from the 'Files' type the
// global desktop-file drop overlay listens for, so in-app drags never trigger it.
export const COMFY_URL_DND_TYPE = 'application/x-comfy-url';

export function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// A closed fold-out holding an LLM's unusable reply exactly as received, to go under the
// error it caused. '' when there is no reply.
export function llmReplyDetails(reply) {
  if (!reply) return '';
  return `<details class="llm-reply"><summary>Show the LLM's full reply</summary><pre>${escapeHtml(reply)}</pre></details>`;
}

// True for output URLs that are videos (rendered via <video> rather than <img>).
// Mirrors VIDEO_EXTS in config.py. A query string / fragment is ignored.
export function isVideoUrl(url) {
  return /\.(mp4|webm)(?:[?#]|$)/i.test(String(url));
}

// Clamp a popup's top-left corner so the whole box stays inside the viewport.
// Used by the media right-click menu: the pointer can be anywhere, including the
// bottom-right corner, where a menu drawn at (x, y) would overflow off-screen.
// Prefers the requested position, flips back by the box size when it would spill,
// and never returns a negative coordinate (a menu taller than the viewport is
// pinned to the top-left rather than pushed off the other edge).
export function clampMenuPosition(x, y, w, h, vw, vh, margin = 8) {
  return {
    left: Math.max(margin, Math.min(x, vw - w - margin)),
    top:  Math.max(margin, Math.min(y, vh - h - margin)),
  };
}

// ---------------------------------------------------------------------------
// /edit (edit_stage.js)
// ---------------------------------------------------------------------------

// The largest box of the image's shape that fits the space, centred, in whole pixels.
export function fitBox(natW, natH, availW, availH) {
  const scale = Math.min(availW / (natW || 1), availH / (natH || 1));
  const w = Math.round((natW || 1) * scale);
  const h = Math.round((natH || 1) * scale);
  return { x: Math.round((availW - w) / 2), y: Math.round((availH - h) / 2), w, h };
}

// The images /edit walks through, oldest first: no videos, each file once.
export function editImageList(sessionImages) {
  return [...new Set(sessionImages)].filter(url => !isVideoUrl(url));
}

// The image one step newer (dir=1) or older (dir=-1), wrapping at the ends.
export function editStep(images, url, dir) {
  const at = images.indexOf(url);
  if (at === -1) return images[images.length - 1] || null;
  return images[(at + dir + images.length) % images.length];
}

// What to show once the image at `index` has gone: the next newer one, which has moved
// into its place, or the new last one.
export function editAfterRemoval(images, index) {
  return images[Math.min(index, images.length - 1)] || null;
}

// Summarise one volume's /api/fscheck result into a small {icon, label, tone}
// for display. Pure — covers every result shape the server sends:
//   {configured:false}     -> not configured on this server
//   {available:false}      -> configured but no startup check result yet
//   {skipped:...}          -> volume not provisioned yet (nothing to check)
//   {ok:false, error}      -> the check itself failed
//   {ok:true, clean}       -> filesystem already clean
//   {ok:true, uncorrected} -> errors remain (could not be fully repaired)
//   {ok:true, corrected}   -> errors found and repaired
// uncorrected is checked before corrected because a run can report both.
export function formatFscheckResult(result) {
  const r = result || {};
  if (r.configured === false) return { icon: '—', label: 'not configured', tone: 'muted' };
  if (r.available === false)  return { icon: '—', label: 'not checked yet', tone: 'muted' };
  if (r.skipped)              return { icon: '—', label: 'volume not yet created', tone: 'muted' };
  if (r.ok === false)         return { icon: '⚠', label: `check failed: ${r.error || 'unknown error'}`, tone: 'error' };
  if (r.clean)                return { icon: '✓', label: 'clean', tone: 'ok' };
  if (r.uncorrected)          return { icon: '⚠', label: 'problems remain — could not fully repair', tone: 'error' };
  if (r.corrected)            return { icon: '🔧', label: 'errors found and repaired', tone: 'warn' };
  return { icon: '?', label: 'unknown result', tone: 'muted' };
}

// Subsequence fuzzy match: every query char must appear in order.
// Returns a score (higher = better) or -1 for no match.
export function fuzzyScore(query, text) {
  query = query.toLowerCase();
  text  = text.toLowerCase();
  if (!query) return 0;
  let score = 0, from = 0, last = -2;
  for (const ch of query) {
    const idx = text.indexOf(ch, from);
    if (idx === -1) return -1;
    score += (idx === last + 1) ? 3 : 1;  // reward consecutive runs
    if (idx === 0) score += 2;             // reward matching the start
    last = idx;
    from = idx + 1;
  }
  return score;
}

// Expand word-for-word aliases in `text` using the given aliases map.
// Splits on whitespace runs so separators are preserved.
export function expandAliases(text, aliases) {
  if (!Object.keys(aliases).length) return text;
  return text.split(/(\s+)/).map(tok => (/\S/.test(tok) && aliases[tok] !== undefined) ? aliases[tok] : tok).join('');
}

// Apply find→replace pairs to a prompt string (plain substring replacement).
// A falsy prompt (null/'') is passed through unchanged so callers can wrap a
// possibly-null derived prompt without a separate guard.
export function applyReplacements(prompt, replacements) {
  if (!prompt) return prompt;
  for (const [from, to] of replacements) prompt = prompt.split(from).join(to);
  return prompt;
}

// Add a find→replace pair to `list`, overwriting any existing entry with the
// same "from" instead of appending a duplicate — otherwise the earlier pair
// always wins (it is applied first, so the later one no longer matches) and
// re-defining a replacement looks like it does nothing. `caseInsensitive`
// mirrors how the pairs are applied: sequence replacements match
// case-insensitively (case_preserving_replace, server side), the other
// families are plain substring replacements. Mutates `list` in place and
// returns the "to" it displaced, or null if the pair was new.
export function upsertReplacement(list, from, to, caseInsensitive = false) {
  const norm = s => (caseInsensitive ? s.toLowerCase() : s);
  const i = list.findIndex(([f]) => norm(f) === norm(from));
  if (i === -1) {
    list.push([from, to]);
    return null;
  }
  const prev = list[i][1];
  list[i] = [from, to];
  return prev;
}

// Move the item at index `from` to index `to`, returning a new array (the
// input is left untouched). Out-of-range indices and from===to yield a shallow
// copy unchanged. Powers drag-to-reorder in the /video-splice grid.
export function reorderList(arr, from, to) {
  const out = arr.slice();
  if (from === to) return out;
  if (from < 0 || from >= out.length || to < 0 || to >= out.length) return out;
  const [moved] = out.splice(from, 1);
  out.splice(to, 0, moved);
  return out;
}

// Used only by deriveFaceDetailPrompt — kept here so they travel together.
const SUBJECT_RE = /\b(woman|man|girl|boy|lady)\b/i;
// Multi-word / hyphenated forms first so e.g. "open mouth" wins over a bare word.
const EXPRESSION_RE = /\b(open[- ]mouthed|open mouth|wide[- ]eyed|teary[- ]eyed|gritted teeth|clenched teeth|furrowed brow|raised eyebrows?|tongue out|biting lip|lip bite|pursed lips|puppy eyes|side[- ]eye|rolling eyes|eyes closed|closed eyes|head tilt|smiling|smile|grinning|grin|laughing|laugh|chuckling|giggling|beaming|smirking|smirk|winking|wink|frowning|frown|scowling|scowl|pouting|pout|crying|sobbing|weeping|tearful|sniffling|screaming|scream|shouting|yelling|yawning|sneering|snarling|grimacing|gasping|blushing|flushed|surprised|shocked|astonished|amazed|stunned|angry|furious|enraged|rage|annoyed|irritated|sad|sorrowful|melancholy|depressed|gloomy|happy|joyful|joy|cheerful|delighted|gleeful|ecstatic|ecstasy|euphoric|blissful|content|terrified|scared|fearful|afraid|frightened|horrified|panicked|worried|anxious|nervous|confused|puzzled|perplexed|disgusted|disgust|contempt|bored|tired|sleepy|exhausted|serious|stern|solemn|calm|serene|peaceful|relaxed|seductive|flirtatious|sultry|coy|smug|mischievous|playful|determined|focused|concentrating|pained|anguished|agony|suffering|embarrassed|ashamed|shy|bashful|hopeful|longing|yearning|dreamy|thoughtful|pensive|suspicious|skeptical|disappointed|frustrated|desperate|hysterical|manic|deadpan|expressionless|neutral|intense|fierce|menacing)\b/gi;

// Build a default face-detail prompt from a generation prompt by keeping its
// <lora:…> tags plus a subject phrase and any facial expressions found in the
// prompt. Returns null if there is no LoRA tag (required by face-detailers).
export function deriveFaceDetailPrompt(genPrompt) {
  if (!genPrompt) return null;
  const loraTags = genPrompt.match(/<lora:[^>]+>/gi);
  if (!loraTags || !loraTags.length) return null;
  const m = genPrompt.match(SUBJECT_RE);
  const subject = m ? `a ${m[1].toLowerCase()}'s face` : 'a face';
  const expressions = [...new Set((genPrompt.match(EXPRESSION_RE) || []).map(s => s.toLowerCase()))];
  const desc = [subject, ...expressions].join(', ');
  return `${desc} ${loraTags.join(' ')}`;
}

// ---------------------------------------------------------------------------
// Multi-face face-detail (👥, facemulti.js → /api/face-detail-multi)
// ---------------------------------------------------------------------------

export const FACE_MULTI_SLOTS = 4;
export const FACE_MULTI_DEFAULT_MARGIN = 20;
export const FACE_MULTI_MAX_MARGIN = 100;
// Overlay colour per face slot (1 red, 2 green, 3 blue, 4 yellow).
export const FACE_MULTI_COLOURS = ['#ef4444', '#22c55e', '#3b82f6', '#facc15'];

// A session's stored per-face prompts → exactly FACE_MULTI_SLOTS entries of
// trimmed string-or-null, whatever (if anything) was stored.
export function normalizeFaceMultiPrompts(raw) {
  const out = [];
  for (let i = 0; i < FACE_MULTI_SLOTS; i++) {
    const v = Array.isArray(raw) ? raw[i] : null;
    out.push(typeof v === 'string' && v.trim() ? v.trim() : null);
  }
  return out;
}

export function clampFaceMultiMargin(raw) {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n)) return FACE_MULTI_DEFAULT_MARGIN;
  return Math.max(0, Math.min(FACE_MULTI_MAX_MARGIN, n));
}

// Validate the editor's faces before upload. `faces` is one entry per slot,
// `{ painted: bool, prompt: string }`. Unpainted slots are dropped; a painted
// slot needs a prompt. Returns { slots: [indexes to send], missing: [indexes
// painted but unprompted], error: string|null }.
export function faceMultiPayload(faces) {
  const slots = [];
  const missing = [];
  faces.forEach((f, i) => {
    if (!f || !f.painted) return;
    if ((f.prompt || '').trim()) slots.push(i);
    else missing.push(i);
  });
  let error = null;
  if (missing.length) {
    error = `Face ${missing.map(i => i + 1).join(', ')} needs a prompt.`;
  } else if (!slots.length) {
    error = 'Paint at least one face first.';
  }
  return { slots, missing, error };
}

// ---------------------------------------------------------------------------
// MiniMax H3 image2video prompts (VIDEO_PROMPT_WRITING_GUIDE_base_en.md)
// ---------------------------------------------------------------------------

// Reads an image's video metadata in either shape. /video-sequence used to store the
// Wan-era { action, audio }; it now stores the H3 fields { description, soundscape,
// music }. Old sessions aren't rewritten — every reader goes through here instead. A
// legacy action is prefixed with `base` (the still prompt), as the old
// "<base>. <action>" format did, and legacy audio becomes the soundscape, dialogue and
// all. Always returns { description, soundscape, music } as trimmed strings.
export function normalizeVideoMeta(meta, base = '') {
  const t = v => (typeof v === 'string' ? v.trim() : '');
  if (!meta) return { description: '', soundscape: '', music: '' };
  if ('description' in meta || 'soundscape' in meta || 'music' in meta) {
    return { description: t(meta.description), soundscape: t(meta.soundscape), music: t(meta.music) };
  }
  const action = t(meta.action);
  return {
    description: action ? [t(base), action].filter(Boolean).join('. ') : '',
    soundscape: t(meta.audio),
    music: '',
  };
}

// The first line of the prompt tells H3 where the reference pictures sit on the clip's
// timeline. I2VA pins the source still at 0s; FL2VA (an end frame designated with 🎞️)
// also pins the end frame at the clip's duration, to exactly two decimals.
export const I2VA_INSTRUCTION =
  'For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.';

export function fl2vaInstruction(duration) {
  return 'How the reference pictures align with the target video — Picture 1 (from Shot 1) aligns with the ' +
    '0.00-second mark of the target video; Picture 2 (from Shot 1) aligns with the ' +
    `${(Number(duration) || 0).toFixed(2)}-second mark of the target video.`;
}

// Appended to an FL2VA description. Grok writes each shot knowing only its first frame,
// so without this the text never says the clip has to land on the end frame.
export const FL2VA_LANDING =
  'By the end of the shot, the scene settles into the pose, framing, and composition established by Picture 2.';

// Assembles the image2video prompt:
//
//   <instruction>
//
//   integrated_multimodal_description: [Shot 1] <description>
//
//   overall_soundscape: <soundscape>
//
//   non_diegetic_music: <music | N/A>
//
// Always one shot — each clip starts from one still. `base` is the image's still
// prompt, used as the description when the image has no video metadata (a plain
// generation). Options: `audio` false writes both sound fields as N/A, the guide's
// explicit-silence form; `lastFrame` switches to the FL2VA instruction, which needs
// `duration` in seconds. An empty soundscape is omitted rather than sent as N/A, which
// would ask for silence; empty music is N/A, as the guide specifies.
export function buildVideoPrompt(base, meta, { audio = true, lastFrame = false, duration = 0 } = {}) {
  const m = normalizeVideoMeta(meta, base);
  let description = m.description || (base || '').trim();
  if (lastFrame) description = [description, FL2VA_LANDING].filter(Boolean).join(' ');
  const lines = [
    lastFrame ? fl2vaInstruction(duration) : I2VA_INSTRUCTION,
    `integrated_multimodal_description: [Shot 1] ${description}`,
  ];
  if (!audio) {
    lines.push('overall_soundscape: N/A', 'non_diegetic_music: N/A');
  } else {
    if (m.soundscape) lines.push(`overall_soundscape: ${m.soundscape}`);
    lines.push(`non_diegetic_music: ${m.music || 'N/A'}`);
  }
  return lines.join('\n\n');
}

// The buildVideoPrompt options for an i2v run of `image`. Takes `state` as an argument
// because state.js imports this module. The end-frame test matches runImage2Video's, so
// the prompt names Picture 2 exactly when the payload carries one.
export function videoPromptOpts(state, image) {
  const vs = state.currentVideoSettings || {};
  return {
    audio: vs.audio !== false,
    lastFrame: !!(state.lastFrameUrl && state.lastFrameUrl !== image),
    duration: videoClipSeconds(vs),
  };
}

// The clip length /video-settings will produce, in seconds. Frames and fps drive the
// output (duration is only the human-facing value and may round), so prefer them.
export function videoClipSeconds(vs) {
  vs = vs || {};
  return vs.fps ? vs.frames / vs.fps : (Number(vs.duration) || 0);
}

// ---------------------------------------------------------------------------
// /video-story — one continuous story, each clip starting from the last frame of
// the one before. state.videoStory is { master, clipSeconds, items, cursor }, where
// cursor is the row last used (-1 = none yet).
// ---------------------------------------------------------------------------

// Number of story clips to ask for. /iterations at its default of 1 means "not set"
// (as /sequence reads it), and a one-clip story is pointless, so it gets a default.
export const VIDEO_STORY_DEFAULT_COUNT = 5;
export function videoStoryCount(iterations) {
  const n = Math.floor(Number(iterations) || 0);
  return n > 1 ? n : VIDEO_STORY_DEFAULT_COUNT;
}

// The row after the cursor, as { index, item }, or null when there is no story or
// every row has been used.
export function videoStoryNext(story) {
  if (!story || !Array.isArray(story.items)) return null;
  const cursor = Number.isInteger(story.cursor) ? story.cursor : -1;
  const index = Math.max(-1, cursor) + 1;
  if (index >= story.items.length) return null;
  return { index, item: story.items[index] };
}

// /video-story-auto: after a single-image i2v run, should ⏭ be pressed on its result?
// Only for a successful run that produced a video, with the toggle on and a story row
// still left after the cursor.
export function shouldAutoStoryNext({ auto, story, ok, url }) {
  return !!auto && !!ok && !!url && isVideoUrl(url) && !!videoStoryNext(story);
}

function storyCursor(story) {
  return Number.isInteger(story.cursor) ? Math.max(-1, story.cursor) : -1;
}

// A blank shot, inserted after the cursor (at the top when there is none). The cursor
// moves onto it, so it is the selected row and ⏭ carries on from it.
export function videoStoryInsert(story) {
  if (!story || !Array.isArray(story.items)) return;
  const at = Math.min(storyCursor(story) + 1, story.items.length);
  story.items.splice(at, 0, { description: '', soundscape: '', music: 'N/A' });
  story.cursor = at;
}

// Delete the cursor row. The cursor falls back to the row before it (-1 for the first),
// so ⏭'s next shot is the one that followed the deleted row. No-op with no cursor.
export function videoStoryDelete(story) {
  if (!story || !Array.isArray(story.items)) return;
  const cur = storyCursor(story);
  if (cur < 0 || cur >= story.items.length) return;
  story.items.splice(cur, 1);
  story.cursor = cur - 1;
}

// Click-to-select: make row i current; clicking the current row clears the cursor, so
// ⏭ starts again from the first shot.
export function videoStorySetCursor(story, i) {
  if (!story || !Array.isArray(story.items)) return;
  if (!Number.isInteger(i) || i < 0 || i >= story.items.length) return;
  story.cursor = storyCursor(story) === i ? -1 : i;
}

// ---------------------------------------------------------------------------
// /character-sheet — seven image2image panels composited into one 3840×2160 sheet.
// state.characterSheet is { source, prompts: {key: text}, results: {key: url} }.
// Keys and default prompts live here; panel sizes and the layout are server-side
// (character_sheet.py), which validates keys against its own PANELS.
// ---------------------------------------------------------------------------

export const CHARACTER_SHEET_PANELS = [
  { key: 'portrait', label: 'Portrait',                    prompt: 'The person, head and shoulders view, white background' },
  { key: 'front',    label: 'Full body',                   prompt: 'The person, full body view facing forwards, white background' },
  { key: 'side',     label: 'Side view',                   prompt: 'The person, full body profile view, white background' },
  { key: 'rear',     label: 'Rear view',                   prompt: 'The person, full body rear view, white background' },
  { key: 'neutral',  label: 'Facial expression: neutral',  prompt: 'The person, with a neutral facial expression, white background, face close-up' },
  { key: 'smile',    label: 'Facial expression: smiling',  prompt: 'The person, with a smiling facial expression, white background, face close-up' },
  { key: 'shocked',  label: 'Facial expression: shocked',  prompt: 'The person, with a shocked facial expression, white background, face close-up' },
];

export function defaultCharacterSheetPrompts() {
  const out = {};
  for (const p of CHARACTER_SHEET_PANELS) out[p.key] = p.prompt;
  return out;
}

// A well-formed sheet from whatever a session held (or nothing): unknown keys and
// non-string values are dropped, missing prompts get their defaults.
export function normalizeCharacterSheet(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const prompts = defaultCharacterSheetPrompts();
  const results = {};
  for (const { key } of CHARACTER_SHEET_PANELS) {
    const p = src.prompts && src.prompts[key];
    if (typeof p === 'string') prompts[key] = p;
    const r = src.results && src.results[key];
    if (typeof r === 'string' && r) results[key] = r;
  }
  return { source: typeof src.source === 'string' && src.source ? src.source : null, prompts, results };
}

// The /api/character-sheet `panels` list for `keys` (default: every panel). With
// `useCache`, a panel that already has a result is sent as `cached` so the server
// reuses it; the per-panel ↺ sends useCache=false to force a fresh run.
export function characterSheetPanelsPayload(sheet, keys = null, useCache = true) {
  const want = keys || CHARACTER_SHEET_PANELS.map(p => p.key);
  return want.map(key => {
    const entry = { key, prompt: (sheet.prompts[key] || '').trim() };
    if (useCache && sheet.results[key]) entry.cached = sheet.results[key];
    return entry;
  });
}

// ---------------------------------------------------------------------------
// Server-side batch runs (/api/batch-run)
// ---------------------------------------------------------------------------
// /i2v <N>, /face-detail <N> and /face-detail-session post their whole chain as one
// batch. Every input a step's prompt is built from already exists, so the prompts are
// built here — with the same helpers the single-image buttons use — rather than
// re-derived server-side.

// The user-line prefix a run's shot shows for its stage: the text the single-run
// buttons write ("Image2video: …", "Face detail: …"). A still has none.
export function runStagePrefix(stage) {
  if (stage === 'image2video') return 'Image2video: ';
  if (stage === 'face-detail') return 'Face detail: ';
  return '';
}

// The /i2v <N> steps for `images`. Mirrors startImage2VideoFor per image: the override
// prompt when set, else buildVideoPrompt over the image's prompt and meta. Like the old
// promise chain it stops at the first image with nothing to build a prompt from, and
// returns that image as `missingPrompt`. Videos can't be a source, so they are skipped
// and counted. The 🎞️ end frame rides along when it is a different image.
export function buildI2vSteps(images, state) {
  const steps = [];
  let skippedVideos = 0;
  let missingPrompt = null;
  for (const img of images) {
    if (isVideoUrl(img)) { skippedVideos++; continue; }
    const orig = state.imagePrompts[img];
    const meta = state.imageVideoMeta[img];
    let prompt;
    if (state.image2videoOverridePrompt) {
      prompt = state.image2videoOverridePrompt;
    } else {
      if (!orig && !normalizeVideoMeta(meta).description) { missingPrompt = img; break; }
      const base = orig ? applyReplacements(orig, state.image2videoReplacements) : '';
      prompt = buildVideoPrompt(base, meta, videoPromptOpts(state, img));
    }
    const lastFrame = (state.lastFrameUrl && state.lastFrameUrl !== img) ? state.lastFrameUrl : null;
    steps.push({
      kind: 'i2v', prompt, image: img,
      ...(lastFrame ? { last_frame: lastFrame } : {}),
      sourcePrompt: orig || '',
      ...(meta ? { videoMeta: meta } : {}),
    });
  }
  return { steps, skippedVideos, missingPrompt };
}

// The /face-detail steps for `images`: the pinned face prompt, else one derived from
// each image's own prompt, with the face-detail replacements applied. An image with no
// <lora:…> tag to derive from is skipped (the old chain warned and moved on), as is a
// video.
export function buildFaceDetailSteps(images, state) {
  const steps = [];
  let skippedVideos = 0;
  let noPrompt = 0;
  for (const img of images) {
    if (isVideoUrl(img)) { skippedVideos++; continue; }
    const orig = state.imagePrompts[img];
    const prompt = applyReplacements(
      state.lastFaceDetailPrompt || deriveFaceDetailPrompt(orig), state.faceDetailReplacements);
    if (!prompt) { noPrompt++; continue; }
    const meta = state.imageVideoMeta[img];
    steps.push({
      kind: 'face-detail', prompt, image: img, sourcePrompt: orig || '',
      ...(meta ? { videoMeta: meta } : {}),
    });
  }
  return { steps, skippedVideos, noPrompt };
}

// Builds the tooltip for an image's image2video button: "Image to video", plus the
// start of the image's video description (or its soundscape) when it has one.
export function i2vTooltip(meta, max = 160) {
  const label = 'Image to video';
  const m = normalizeVideoMeta(meta);
  const text = m.description || m.soundscape;
  if (!text) return label;
  return `${label}: ${text.length > max ? text.slice(0, max - 1).trimEnd() + '…' : text}`;
}

// ---------------------------------------------------------------------------
// Video settings (image2video <DURATION>/<FRAMES>/<FPS>)
//
// The three values are interdependent: frames = duration × fps. frames and fps
// are integers (PrimitiveInt nodes in the workflow); duration is shown to one
// decimal. Output is driven by frames and fps, so duration is effectively a
// derived value and may round by a frame at the extremes.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Workflow model variants
// ---------------------------------------------------------------------------
// A template can name several interchangeable models on one loader (a comma-separated
// unet_name), so one file covers what used to be one file per model. The pick rides the
// workflow name itself as "<workflow>@<model>", which is why it needs no field of its
// own anywhere it travels: payloads, the saved chat session, the /settings-save stack,
// macros and server-side sequence runs all carry the workflow name already.
export const WORKFLOW_VARIANT_SEP = '@';

// Split "workflow@model" into its parts; variant is null when there is no suffix.
// Splits on the LAST separator, mirroring workflow.split_workflow_variant server-side.
export function splitWorkflowVariant(name) {
  if (!name || !name.includes(WORKFLOW_VARIANT_SEP)) return { name: name || '', variant: null };
  const i = name.lastIndexOf(WORKFLOW_VARIANT_SEP);
  const base = name.slice(0, i), variant = name.slice(i + 1);
  if (!base || !variant) return { name, variant: null };
  return { name: base, variant };
}

// Join a workflow and a model back into a wire name. A null/empty variant — and the
// template's own default, which the server picks when unsuffixed — yields the BARE
// name, so leaving the default alone keeps the wire format byte-identical to before.
export function joinWorkflowVariant(name, variant) {
  return variant ? `${name}${WORKFLOW_VARIANT_SEP}${variant}` : name;
}

// The explicit "workflow@model" form of a wire name, for pasting into a macro. A bare
// name means the template's default model (variants[0]), so it is spelled out; a
// workflow offering fewer than two models has no model to name and stays bare.
export function explicitWorkflowName(wire, variants) {
  const { name, variant } = splitWorkflowVariant(wire || '');
  if (variant || !Array.isArray(variants) || variants.length < 2) return wire || '';
  return joinWorkflowVariant(name, variants[0]);
}

// Expand workflows into one entry per selectable model, for tick lists that run
// several at once (/t2i-workflow-iterate). `variantsByWf` is parallel to `workflows`
// (each an array from /api/workflow-variants). A workflow offering fewer than two models
// is a single entry with model null. Otherwise there is one entry per model, the first
// being the template's default and so stored bare, as renderVariantButtons does.
export function expandWorkflowVariants(workflows, variantsByWf) {
  const out = [];
  workflows.forEach((wf, i) => {
    const variants = Array.isArray(variantsByWf && variantsByWf[i]) ? variantsByWf[i] : [];
    if (variants.length < 2) {
      out.push({ wire: wf, workflow: wf, model: null, isDefault: false });
      return;
    }
    variants.forEach((v, j) => {
      out.push({ wire: joinWorkflowVariant(wf, j === 0 ? null : v), workflow: wf, model: v, isDefault: j === 0 });
    });
  });
  return out;
}

// Render a possibly-suffixed workflow name: the workflow, then its model dimmed.
export function workflowLabelHtml(name) {
  const { name: base, variant } = splitWorkflowVariant(name);
  const model = variant
    ? ` <span style="color:var(--g-600);font-size:0.85em">${WORKFLOW_VARIANT_SEP} ${escapeHtml(variant)}</span>`
    : '';
  return `${escapeHtml(base)}${model}`;
}

// Bypassable optimisations in the video workflows, each matching an "[opt:<key>] ..."
// marked node in the template (see workflow.bypass_optimisation_nodes). `key` is the
// wire/marker name — mirrored server-side as VIDEO_OPTIMIZATIONS in config.py — and
// `stateKey` is its flag on currentVideoSettings. Which ones default on is decided in
// DEFAULT_VIDEO_SETTINGS below — an optimisation ships off until the stack including it
// has actually been rendered. Declared here rather than in state.js because state.js
// imports from this module.
//
// A descriptor carrying `steps` is an *accelerator* — a distillation LoRA that only
// makes sense at that sampler step count. Chaining two of different step counts gives
// mush, so they are mutually exclusive by step count (see activeAccelerator). The two
// 8-step variants share a count and so do not exclude each other: they are never both
// present in one template (fl2va in i2v/t2v, ref2va in r2v), so "both on" just means
// "whichever 8-step LoRA this workflow has".
export const VIDEO_OPTIMIZATIONS = [
  { key: 'turbo',     stateKey: 'optTurbo',     label: 'Turbo 4-step LoRA',                   steps: 4, hint: 'sets Steps to 4' },
  { key: 'accel8fl',  stateKey: 'optAccel8Fl',  label: '8-step accel LoRA (fl2va — i2v/t2v)', steps: 8, hint: 'sets Steps to 8' },
  { key: 'accel8ref', stateKey: 'optAccel8Ref', label: '8-step accel LoRA (ref2va — r2v)',    steps: 8, hint: 'sets Steps to 8' },
  { key: 'cache',    stateKey: 'optCache',    label: 'H3 FirstBlockCache' },
  { key: 'sage',     stateKey: 'optSage',     label: 'Sage attention' },
  { key: 'sol',      stateKey: 'optSol',      label: 'Sol attention' },
  { key: 'kitchen',  stateKey: 'optKitchen',  label: 'Comfy Kitchen attention' },
  { key: 'spectrum', stateKey: 'optSpectrum', label: 'H3 Spectrum' },
];
// Sampler steps the Turbo LoRA needs, and the step count the templates bake in for
// running with no accelerator at all. The /video-settings panel moves the steps
// override between an accelerator's own count and this base as they are ticked.
export const TURBO_STEPS = 4;
export const BASE_VIDEO_STEPS = 20;

export const DEFAULT_VIDEO_SETTINGS = {
  duration: 5, frames: 125, fps: 25, audio: true, width: 960, height: 540,
  // The rendered-and-trusted stack: the 8-step fl2va accelerator (the i2v/t2v UNET),
  // FirstBlockCache and Comfy Kitchen attention. Everything else ships off — turbo
  // loses to the 8-step LoRA, accel8ref belongs to the r2v UNET (tick it when running
  // that workflow), and Sage/Sol/Spectrum are left for the panel to opt into.
  optTurbo: false, optAccel8Fl: true, optAccel8Ref: false,
  optCache: true, optSage: false, optSol: false, optSpectrum: false,
  optKitchen: true,
  // Upscale every new video and replace it with the result (/video-upscale-settings).
  // Unlike the other flags, absent means off.
  autoUpscale: false,
};

// The accelerator actually in force, or null if none is on.
//
// Accelerators of two different step counts can read as on at once only in a session
// saved before the 8-step LoRAs existed: it carries an explicit optTurbo:true and no
// 8-step flags at all, and absent reads as on. The lowest step count wins, so such a
// session resolves to the turbo LoRA it actually chose and renders exactly as before.
// From the panel the exclusion is enforced as you tick, so this never fires there.
export function activeAccelerator(vs) {
  const on = VIDEO_OPTIMIZATIONS.filter(o => o.steps && (vs || {})[o.stateKey] !== false);
  if (!on.length) return null;
  return on.reduce((a, b) => (b.steps < a.steps ? b : a));
}

// Build the video_opts wire object. Every flag is sent explicitly: the server reads an
// absent video_opts as "bypass nothing", so omitting an off flag would silently mean on.
export function videoOptsPayload(vs) {
  const out = {};
  const accel = activeAccelerator(vs);
  // Absent reads as on, so an old saved session keeps today's behaviour.
  VIDEO_OPTIMIZATIONS.forEach(({ key, stateKey, steps }) => {
    const on = (vs || {})[stateKey] !== false;
    // Only the winning step-count group survives; a loser is forced off rather than
    // stacked, whatever the stored flags say.
    out[key] = steps ? (on && !!accel && steps === accel.steps) : on;
  });
  return out;
}
export const VIDEO_LIMITS = {
  duration: { min: 0.1, max: 60 },
  frames:   { min: 1,   max: 1000 },
  fps:      { min: 1,   max: 60 },
  // Video resolution is kept distinct from /image-settings (which targets stills):
  // video models have very different size constraints. Dimensions are snapped to
  // a multiple of 16 (see clampVideo) since most video models require it.
  width:    { min: 64,  max: 2048 },
  height:   { min: 64,  max: 2048 },
};

export function fmtDuration(d) {
  const r = Math.round(d * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

// Uptime as ComfyTray reports it (a float of seconds) in the compactest readable
// form: "42s", "7m", "2h 14m", "3d 4h". Distinct from fmtDuration, which is a
// number formatter for video lengths, not a clock. Pure, so it is unit-tested.
export function fmtUptime(seconds) {
  if (seconds === null || seconds === undefined || !Number.isFinite(Number(seconds))) return '';
  const total = Math.max(0, Math.floor(Number(seconds)));
  if (total < 60) return `${total}s`;
  const mins = Math.floor(total / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) {
    const rem = mins % 60;
    return rem ? `${hours}h ${rem}m` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const rem = hours % 24;
  return rem ? `${days}d ${rem}h` : `${days}d`;
}

export function clampVideo(key, val) {
  const lim = VIDEO_LIMITS[key];
  let v = Math.min(lim.max, Math.max(lim.min, val));
  if (key === 'duration') return Math.round(v * 10) / 10;
  if (key === 'width' || key === 'height') {
    // Snap to a multiple of 16 (most video models require it), then re-clamp.
    const snapped = Math.round(v / 16) * 16;
    return Math.min(lim.max, Math.max(lim.min, snapped));
  }
  return Math.round(v);
}

// Re-derive `s` in place so frames = duration × fps holds. `lock` is the value
// held constant; `edited` is the value the user just changed; the remaining one
// follows, then `edited` is snapped back so the pair stays consistent after any
// clamping. Editing the locked value is a no-op the caller should prevent.
export function recomputeVideo(s, lock, edited) {
  if (edited === lock) return;
  const derive = key => {
    if (key === 'frames')   s.frames   = clampVideo('frames',   s.duration * s.fps);
    else if (key === 'fps') s.fps      = clampVideo('fps',      s.frames / s.duration);
    else                    s.duration = clampVideo('duration', s.frames / s.fps);
  };
  const third = ['duration', 'frames', 'fps'].find(k => k !== lock && k !== edited);
  derive(third);
  derive(edited);
}

// ---------------------------------------------------------------------------
// /video-settings command-line flags. `parseVideoSettingsArgs` applies flags to a
// copy of the current settings; `videoSettingsCommandLine` writes the full state back
// out as flags, so the panel's Apply can print a line a macro can replay exactly.

export const VIDEO_SETTINGS_USAGE = '/video-settings [-steps n|default] [-duration s] [-frames n] [-fps n] ' +
  '[-lock duration|frames|fps] [-size WxH] [-audio on|off] [-upscale on|off] [-reset] ' +
  `[${VIDEO_OPTIMIZATIONS.map(o => `-${o.key}`).join(' ')} on|off]`;

const VIDEO_BOOL_WORDS = {
  on: true, true: true, yes: true, 1: true,
  off: false, false: false, no: false, 0: false,
};
const VIDEO_TIMING_KEYS = ['duration', 'frames', 'fps'];

// `tokens` are the words after the command; `current` is `{settings, lock, steps}`
// (steps null = workflow default). Returns the new `{settings, lock, steps}`, or
// `{error}` with nothing applied. Accelerators behave as the panel's checkboxes do:
// switching one on switches off those of a different step count, and steps follow the
// accelerator in force — unless -steps is given, which always wins.
export function parseVideoSettingsArgs(tokens, current = {}) {
  const fail = error => ({ error });
  const lowered = tokens.map(t => String(t).toLowerCase());
  const reset = lowered.includes('-reset');
  const settings = { ...(reset ? DEFAULT_VIDEO_SETTINGS : (current.settings || DEFAULT_VIDEO_SETTINGS)) };
  let lock = reset ? 'fps' : (current.lock || 'fps');
  let steps = current.steps == null ? null : current.steps;
  let explicitSteps;               // undefined = -steps not given
  let accelTouched = reset;
  const timing = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = String(tokens[i]);
    if (!tok.startsWith('-') || tok.length < 2) return fail(`expected a flag, got "${tok}"`);
    const name = tok.slice(1).toLowerCase();
    if (name === 'reset') continue;
    if (i + 1 >= tokens.length) return fail(`${tok} needs a value`);
    const raw = String(tokens[++i]);
    const val = raw.toLowerCase();
    const bool = () => (val in VIDEO_BOOL_WORDS ? VIDEO_BOOL_WORDS[val] : undefined);

    if (name === 'steps') {
      if (val === 'default') { explicitSteps = null; continue; }
      const n = Number(val);
      if (!/^\d+$/.test(val) || n < 1 || n > 200) return fail(`-steps must be 1–200 or "default", got "${raw}"`);
      explicitSteps = n;
    } else if (VIDEO_TIMING_KEYS.includes(name)) {
      const n = Number(val);
      if (val === '' || !Number.isFinite(n)) return fail(`-${name} must be a number, got "${raw}"`);
      timing.push([name, n]);
    } else if (name === 'lock') {
      if (!VIDEO_TIMING_KEYS.includes(val)) return fail(`-lock must be duration, frames or fps, got "${raw}"`);
      lock = val;
    } else if (name === 'size') {
      const m = /^(\d+)x(\d+)$/.exec(val);
      if (!m) return fail(`-size must be WIDTHxHEIGHT, e.g. 960x540, got "${raw}"`);
      // Range-clamped but not snapped to 16: an explicit size is taken as written, and
      // the default 960x540 must round-trip (clampVideo would make it 544).
      const dim = (key, v) => Math.min(VIDEO_LIMITS[key].max, Math.max(VIDEO_LIMITS[key].min, v));
      settings.width = dim('width', Number(m[1]));
      settings.height = dim('height', Number(m[2]));
    } else if (name === 'audio') {
      if (bool() === undefined) return fail(`-audio must be on or off, got "${raw}"`);
      settings.audio = bool();
    } else if (name === 'upscale') {
      if (bool() === undefined) return fail(`-upscale must be on or off, got "${raw}"`);
      settings.autoUpscale = bool();
    } else {
      const opt = VIDEO_OPTIMIZATIONS.find(o => o.key === name);
      if (!opt) return fail(`unknown flag ${tok}`);
      const on = bool();
      if (on === undefined) return fail(`${tok} must be on or off, got "${raw}"`);
      settings[opt.stateKey] = on;
      if (opt.steps) {
        accelTouched = true;
        if (on) {
          VIDEO_OPTIMIZATIONS.forEach(o => {
            if (o.steps && o.steps !== opt.steps) settings[o.stateKey] = false;
          });
        }
      }
    }
  }

  // All three given: take them as written (that is what the printed line does, and it
  // must round-trip without rounding through duration). Otherwise each edit re-derives
  // the third value as the panel does. Editing the locked value itself holds fps — or
  // duration, when fps is the one edited — since the panel never allows that edit.
  if (new Set(timing.map(([k]) => k)).size === 3) {
    timing.forEach(([k, v]) => { settings[k] = clampVideo(k, v); });
  } else {
    timing.forEach(([k, v]) => {
      settings[k] = clampVideo(k, v);
      const hold = k !== lock ? lock : (k === 'fps' ? 'duration' : 'fps');
      recomputeVideo(settings, hold, k);
    });
  }

  if (explicitSteps !== undefined) {
    steps = explicitSteps;
  } else if (accelTouched) {
    const accel = activeAccelerator(settings);
    steps = accel ? accel.steps : null;
  }
  return { settings, lock, steps };
}

// /image-settings flags: the same shape as /video-settings, over its two values.
// `current` is `{resolution, steps}`; resolution null = workflow default, as is steps
// null. -reset is the panel's Reset: 1365x768 and the workflow's steps.
export const IMAGE_SETTINGS_RESET = { width: 1365, height: 768 };
export const IMAGE_SETTINGS_LIMITS = { min: 64, max: 8192 };
export const IMAGE_SETTINGS_USAGE = '/image-settings [-size WxH|default] [-steps n|default] [-reset]';

export function parseImageSettingsArgs(tokens, current = {}) {
  const fail = error => ({ error });
  const reset = tokens.some(t => String(t).toLowerCase() === '-reset');
  let resolution = reset ? { ...IMAGE_SETTINGS_RESET }
    : (current.resolution ? { ...current.resolution } : null);
  let steps = reset || current.steps == null ? null : current.steps;
  const dim = v => Math.min(IMAGE_SETTINGS_LIMITS.max, Math.max(IMAGE_SETTINGS_LIMITS.min, v));

  for (let i = 0; i < tokens.length; i++) {
    const tok = String(tokens[i]);
    if (!tok.startsWith('-') || tok.length < 2) return fail(`expected a flag, got "${tok}"`);
    const name = tok.slice(1).toLowerCase();
    if (name === 'reset') continue;
    if (i + 1 >= tokens.length) return fail(`${tok} needs a value`);
    const raw = String(tokens[++i]);
    const val = raw.toLowerCase();
    if (name === 'steps') {
      if (val === 'default') { steps = null; continue; }
      const n = Number(val);
      if (!/^\d+$/.test(val) || n < 1 || n > 200) return fail(`-steps must be 1–200 or "default", got "${raw}"`);
      steps = n;
    } else if (name === 'size') {
      if (val === 'default') { resolution = null; continue; }
      const m = /^(\d+)x(\d+)$/.exec(val);
      if (!m) return fail(`-size must be WIDTHxHEIGHT (e.g. 1365x768) or "default", got "${raw}"`);
      resolution = { width: dim(Number(m[1])), height: dim(Number(m[2])) };
    } else {
      return fail(`unknown flag ${tok}`);
    }
  }
  return { resolution, steps };
}

export function imageSettingsCommandLine(resolution, steps) {
  return [
    '/image-settings',
    '-size', resolution ? `${resolution.width}x${resolution.height}` : 'default',
    '-steps', steps == null ? 'default' : steps,
  ].join(' ');
}

// ---------------------------------------------------------------------------
// /video-upscale-settings
// ---------------------------------------------------------------------------
// The TopazVideoUpscale node's settings, with its defaults and limits. `key` is the wire
// name; config.py (VIDEO_UPSCALE_MODELS, VIDEO_UPSCALE_FORMATS) maps it to the node's own.

export const VIDEO_UPSCALE_MODELS = [
  { key: 'rhea',    label: 'Rhea',    hint: 'best detail, slow' },
  { key: 'proteus', label: 'Proteus', hint: 'close to Rhea, several times faster' },
  { key: 'iris',    label: 'Iris',    hint: 'faces' },
  { key: 'nyx',     label: 'Nyx',     hint: 'denoise' },
  { key: 'artemis', label: 'Artemis', hint: 'medium quality' },
];
// `quality` is what suits the encoder: the two scales don't match.
export const VIDEO_UPSCALE_FORMATS = [
  { key: 'webm', label: 'WebM (AV1)',  quality: 26 },
  { key: 'mp4',  label: 'MP4 (H.264)', quality: 18 },
];
export const DEFAULT_VIDEO_UPSCALE = {
  model: 'rhea', shortSide: 1080, quality: 26, format: 'webm', minFps: 24,
};
export const VIDEO_UPSCALE_LIMITS = {
  shortSide: { min: 256, max: 4320 },
  quality:   { min: 1,   max: 51 },
  minFps:    { min: 0,   max: 120 },
};
export const VIDEO_UPSCALE_USAGE = '/video-upscale-settings ' +
  `[-model ${VIDEO_UPSCALE_MODELS.map(m => m.key).join('|')}] [-size shortside] [-quality n] ` +
  `[-format ${VIDEO_UPSCALE_FORMATS.map(f => f.key).join('|')}] [-fps n] [-reset]`;

export function clampVideoUpscale(key, val) {
  const { min, max } = VIDEO_UPSCALE_LIMITS[key];
  const v = Math.min(max, Math.max(min, val));
  return key === 'shortSide' ? Math.round(v / 2) * 2 : Math.round(v);
}

// Changes the format in place, moving the quality to suit the new encoder.
export function setVideoUpscaleFormat(settings, format) {
  if (settings.format === format) return;
  settings.format = format;
  settings.quality = VIDEO_UPSCALE_FORMATS.find(f => f.key === format).quality;
}

// Returns the new settings, or `{error}` with nothing applied. An explicit -quality wins
// over the one -format brings, whichever comes first.
export function parseVideoUpscaleArgs(tokens, current = DEFAULT_VIDEO_UPSCALE) {
  const fail = error => ({ error });
  const reset = tokens.some(t => String(t).toLowerCase() === '-reset');
  const settings = { ...DEFAULT_VIDEO_UPSCALE, ...(reset ? {} : current) };
  const numbers = { size: 'shortSide', quality: 'quality', fps: 'minFps' };
  const explicit = {};

  for (let i = 0; i < tokens.length; i++) {
    const tok = String(tokens[i]);
    if (!tok.startsWith('-') || tok.length < 2) return fail(`expected a flag, got "${tok}"`);
    const name = tok.slice(1).toLowerCase();
    if (name === 'reset') continue;
    if (i + 1 >= tokens.length) return fail(`${tok} needs a value`);
    const raw = String(tokens[++i]);
    const val = raw.toLowerCase();
    if (name === 'model') {
      if (!VIDEO_UPSCALE_MODELS.some(m => m.key === val)) {
        return fail(`-model must be ${VIDEO_UPSCALE_MODELS.map(m => m.key).join(', ')}, got "${raw}"`);
      }
      settings.model = val;
    } else if (name === 'format') {
      if (!VIDEO_UPSCALE_FORMATS.some(f => f.key === val)) {
        return fail(`-format must be ${VIDEO_UPSCALE_FORMATS.map(f => f.key).join(' or ')}, got "${raw}"`);
      }
      setVideoUpscaleFormat(settings, val);
    } else if (Object.hasOwn(numbers, name)) {
      if (!/^\d+$/.test(val)) return fail(`-${name} must be a whole number, got "${raw}"`);
      explicit[numbers[name]] = clampVideoUpscale(numbers[name], Number(val));
    } else {
      return fail(`unknown flag ${tok}`);
    }
  }
  return { settings: { ...settings, ...explicit } };
}

export function videoUpscaleCommandLine(settings) {
  const s = { ...DEFAULT_VIDEO_UPSCALE, ...settings };
  return ['/video-upscale-settings', '-model', s.model, '-size', s.shortSide,
    '-quality', s.quality, '-format', s.format, '-fps', s.minFps].join(' ');
}

// The settings as one line of HTML, for the settings report and /chat-summary.
export function videoUpscaleText(settings) {
  const s = { ...DEFAULT_VIDEO_UPSCALE, ...settings };
  const label = (list, key) => (list.find(x => x.key === key) || { label: key }).label;
  const neon = v => `<span style="color:var(--neon)">${escapeHtml(String(v))}</span>`;
  return `${neon(label(VIDEO_UPSCALE_MODELS, s.model))} · short side ${neon(s.shortSide)} · ` +
    `${neon(label(VIDEO_UPSCALE_FORMATS, s.format))} · quality ${neon(s.quality)} · ` +
    (s.minFps ? `at least ${neon(s.minFps)} fps` : 'frame rate kept');
}

export function videoUpscalePayload(settings) {
  const s = { ...DEFAULT_VIDEO_UPSCALE, ...settings };
  return { model: s.model, short_side: s.shortSide, quality: s.quality, format: s.format, min_fps: s.minFps };
}

// The full state as a /video-settings line. Optimisations are written as they go on the
// wire (videoOptsPayload), so a losing stacked accelerator reads "off".
export function videoSettingsCommandLine(settings, lock, steps) {
  const s = settings || DEFAULT_VIDEO_SETTINGS;
  const onOff = v => (v ? 'on' : 'off');
  const parts = [
    '/video-settings',
    '-duration', fmtDuration(s.duration), '-frames', s.frames, '-fps', s.fps,
    '-lock', lock || 'fps',
    '-size', `${s.width}x${s.height}`,
    '-audio', onOff(s.audio !== false),
    '-upscale', onOff(s.autoUpscale === true),
    '-steps', steps == null ? 'default' : steps,
  ];
  const payload = videoOptsPayload(s);
  VIDEO_OPTIMIZATIONS.forEach(o => parts.push(`-${o.key}`, onOff(payload[o.key])));
  return parts.join(' ');
}

// Find the bounding box of pixels that differ between two same-size RGBA images
// — used by the face-detail-super tile picker to locate the face a detailer
// changed, by diffing a result against the original. `a` and `b` are RGBA byte
// arrays (Uint8ClampedArray, length w*h*4). Returns a padded, clamped
// {x, y, w, h} in pixels, or null when nothing meaningful differs (or the inputs
// don't match) — the caller then falls back to showing the whole image.
//   threshold: summed |ΔR|+|ΔG|+|ΔB| above which a pixel counts as changed.
//   pad:       fraction of the box size added on every side.
//   minFrac:   ignore boxes smaller than this fraction of the image area (noise).
export function computeDiffBox(a, b, w, h, { threshold = 40, pad = 0.15, minFrac = 0.0004 } = {}) {
  if (!a || !b || a.length !== b.length || a.length !== w * h * 4) return null;
  let minX = w, minY = h, maxX = -1, maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const d = Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
      if (d > threshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;                       // nothing changed
  const bw = maxX - minX + 1, bh = maxY - minY + 1;
  if (bw * bh < minFrac * w * h) return null;      // too small — treat as noise
  const px = Math.round(bw * pad), py = Math.round(bh * pad);
  const x0 = Math.max(0, minX - px);
  const y0 = Math.max(0, minY - py);
  const x1 = Math.min(w, maxX + 1 + px);
  const y1 = Math.min(h, maxY + 1 + py);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

// --- Generation progress (the {type:"tick"} SSE payload) --------------------
// ComfyUI's WebSocket feed is folded server-side (comfy_progress.py) into a
// snapshot that rides the 2s tick already being sent. Both helpers take that
// raw tick object and are total: a tick from a run whose listener never
// connected carries no fields at all, and both answer null so the caller leaves
// the indeterminate marquee alone.

// Overall completion as a 0..100 number, or null when the tick carries none.
export function progressPercent(tick) {
  if (!tick || typeof tick.percent !== 'number' || !isFinite(tick.percent)) return null;
  return Math.max(0, Math.min(100, tick.percent));
}

// The line under the bar: which node is running and how far through it is.
// Falls back to the queue depth, which is all that's known before execution
// starts, and to null when even that is absent.
export function progressCaption(tick) {
  if (!tick) return null;
  const parts = [];
  if (tick.phase) {
    parts.push(tick.steps > 1 ? `${tick.phase} — step ${tick.step}/${tick.steps}` : tick.phase);
  }
  if (tick.node_total) parts.push(`node ${Math.min(tick.node_index, tick.node_total)}/${tick.node_total}`);
  if (parts.length) return parts.join(' · ');
  if (tick.queue > 0) return `Waiting — ${tick.queue} ahead in queue`;
  return null;
}

// ---------------------------------------------------------------------------
// Archive browser paths (/archive-explore)
// ---------------------------------------------------------------------------
// The archive is a tree ("staging/<folder>/<file>"), unlike the flat gallery, so
// the browser needs to walk paths client-side. These are the pure parts, kept
// here so they can be unit-tested — everything in archive.js is DOM and, by the
// precedent of this codebase's node-environment Jest setup, untestable.
// The server validates every path again with safe_join; these helpers are for
// building sane URLs and a breadcrumb, not for security.

// Strip leading/trailing slashes and collapse empty segments, so "" and "/" and
// "staging/" all normalise to the same thing.
function archiveSegments(path) {
  return String(path || '').split('/').filter(Boolean);
}

// The path one level up: '' at the root's children, null at the root itself
// (nothing to climb to). Mirrors the `parent` the server returns.
export function archiveParentPath(path) {
  const parts = archiveSegments(path);
  if (!parts.length) return null;
  return parts.slice(0, -1).join('/');
}

// The breadcrumb trail, root first: [{name, path}, …]. The root is always
// present, so a browser at "" still renders one clickable crumb.
export function archiveBreadcrumb(path, rootName = 'archive') {
  const parts = archiveSegments(path);
  const crumbs = [{ name: rootName, path: '' }];
  parts.forEach((name, i) => {
    crumbs.push({ name, path: parts.slice(0, i + 1).join('/') });
  });
  return crumbs;
}

// Append a child name to a folder path. Returns null for anything that would
// escape the folder — '..', an absolute path, or an embedded traversal — so a
// malformed listing can't produce a URL that walks out of the archive.
export function joinArchivePath(base, name) {
  const child = String(name || '');
  if (!child || child.startsWith('/') || archiveSegments(child).includes('..')) return null;
  const parts = archiveSegments(base);
  if (parts.includes('..')) return null;
  return parts.concat(archiveSegments(child)).join('/');
}

// --- right-click "Inspect" (mediamenu.js) ------------------------------------

export function fmtBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < units.length - 1);
  return `${n.toFixed(n < 10 ? 1 : 0)} ${units[i]}`;
}

function fmtMtime(seconds) {
  const d = new Date(Number(seconds) * 1000);
  if (isNaN(d)) return '';
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
         `${p(d.getHours())}:${p(d.getMinutes())}`;
}

const META_SECTION_HEADINGS = { prompt: 'Prompts', sampling: 'Sampling', model: 'Models', size: 'Size' };

// Build the Inspect table from GET /api/image-metadata/<name>. Returns the HTML plus
// `copies`, the text behind each 📋 button: a button carries only data-copy-idx, so
// a multi-megabyte workflow never lands in a DOM attribute. Every value is escaped.
export function renderMetadataTable(data) {
  const copies = [];
  const copyBtn = text => {
    copies.push(String(text));
    return `<button class="meta-copy" data-copy-idx="${copies.length - 1}" title="Copy">📋</button>`;
  };
  const row = (label, valueHtml, copyText, cls = '') =>
    `<tr${cls ? ` class="${cls}"` : ''}><th>${label}</th><td>${valueHtml}</td>` +
    `<td class="meta-copy-cell">${copyText == null ? '' : copyBtn(copyText)}</td></tr>`;
  const heading = text => `<tr class="meta-heading"><th colspan="3">${escapeHtml(text)}</th></tr>`;
  const pre = text => `<pre class="meta-text">${escapeHtml(text)}</pre>`;

  const file = data.file || {};
  const rows = [heading('File')];
  rows.push(row('Name', escapeHtml(file.name || ''), file.name || ''));
  rows.push(row('Size', escapeHtml(fmtBytes(file.size)), null));
  if (file.mtime != null) rows.push(row('Modified', escapeHtml(fmtMtime(file.mtime)), null));
  if (data.seed != null) rows.push(row('Recorded seed', `<code>${escapeHtml(data.seed)}</code>`, data.seed));

  let section = null;
  for (const r of data.summary || []) {
    if (r.section !== section) {
      section = r.section;
      rows.push(heading(META_SECTION_HEADINGS[section] || section));
    }
    // The node title is what tells two CLIPTextEncode prompts apart ("Positive" /
    // "Negative"); the class is only worth repeating when the title hides it.
    const origin = r.title && r.title !== r.class_type ? `${r.title} · ${r.class_type}` : r.class_type;
    const label = `${escapeHtml(r.label)}<div class="meta-node">#${escapeHtml(r.node)} ${escapeHtml(origin || '')}</div>`;
    const value = r.section === 'prompt' ? pre(r.value) : `<code>${escapeHtml(r.value)}</code>`;
    rows.push(row(label, value, r.value));
  }

  const other = Object.entries(data.other || {});
  if (other.length) {
    rows.push(heading('Other metadata'));
    for (const [k, v] of other) rows.push(row(escapeHtml(k), pre(v), v));
  }

  const graphs = [['prompt', 'Prompt graph (API)'], ['workflow', 'Workflow (UI)']]
    .filter(([k]) => data[k] != null);
  if (graphs.length) {
    rows.push(heading('Graphs'));
    for (const [k, label] of graphs) {
      // Compact JSON on the clipboard (pastes straight into ComfyUI), pretty in view.
      const pretty = JSON.stringify(data[k], null, 2);
      const count = Array.isArray(data[k]) ? data[k].length
        : Array.isArray(data[k].nodes) ? data[k].nodes.length : Object.keys(data[k]).length;
      rows.push(row(escapeHtml(label),
        `<details><summary>${count} node${count === 1 ? '' : 's'} · ${escapeHtml(fmtBytes(pretty.length))}</summary>${pre(pretty)}</details>`,
        JSON.stringify(data[k])));
    }
  }

  const empty = !(data.summary || []).length && !other.length && !graphs.length;
  const note = empty
    ? '<div class="meta-empty">No ComfyUI metadata is embedded in this file.</div>'
    : '';
  return {
    html: `<div class="meta-title">🔎 ${escapeHtml(file.name || '')}</div>${note}` +
          `<table class="meta-table">${rows.join('')}</table>`,
    copies,
  };
}
