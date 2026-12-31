import { installFakeDom } from './helpers/fake_dom.js';
import { jest } from '@jest/globals';

installFakeDom();
const { state, SETTINGS, defaultSettings, resetSettings, saveSettings, loadSettings,
        takeSnapshot, applySnapshot, newReferences } = await import('../../static/js/state.js');
const { makeCommandHandler } = await import('../../static/js/commands.js');

// A non-default value for every setting. A new descriptor needs a sample here.
const references = () => {
  const r = newReferences();
  r.images[0] = '/images/face.png';
  r.videos[1] = '/references-file/v.mp4';
  r.videoTracks[1] = { video: true, audio: false };
  r.enabled.images[0] = false;
  return r;
};
const replacements = () => [{ find: 'a', replace: 'b' }];
const SAMPLES = {
  currentServer:              () => ({ name: 'box', address: 'box:8188', os: 'linux' }),
  currentWorkflow:            () => 'wf',
  currentFaceWorkflow:        () => 'face',
  currentUpscaleWorkflow:     () => 'upscale',
  currentImage2ImageWorkflow: () => 'i2i',
  currentImage2VideoWorkflow: () => 'i2v',
  currentText2VideoWorkflow:  () => 't2v',
  currentVideoUpscaleWorkflow: () => 'topaz',
  currentInpaintingWorkflow:  () => 'inpaint',
  currentRemovalWorkflow:     () => 'removal',
  t2vMode:                    () => true,
  currentResolution:          () => ({ width: 1024, height: 1024 }),
  currentGenerationSteps:     () => 30,
  currentDenoise:             () => ({ ...defaultSettings().currentDenoise, face: 0.9 }),
  currentVideoSettings:       () => ({ ...defaultSettings().currentVideoSettings, fps: 30 }),
  videoLock:                  () => 'duration',
  currentVideoSteps:          () => 8,
  videoUpscale:               () => ({ ...defaultSettings().videoUpscale, model: 'iris', minFps: 0 }),
  iterations:                 () => 4,
  sequenceLlm:                () => 'qwen4-256k:latest',
  sequenceReplacements:       replacements,
  image2imageReplacements:    replacements,
  image2imageOverridePrompt:  () => 'i2i prompt',
  image2videoReplacements:    replacements,
  image2videoOverridePrompt:  () => 'i2v prompt',
  faceDetailReplacements:     replacements,
  extraPrompt:                () => 'extra',
  references,
  faceSuperN:                 () => 3,
  faceMultiPrompts:           () => ['one', null, 'three', null],
  faceMultiMargin:            () => 55,
  autoFaceDetail:             () => true,
  autoVideoSequence:          () => true,
  videoStoryAuto:             () => true,
  defaultMacro:               () => 'warmup',
  lastFaceDetailPrompt:       () => 'a face',
  lastVideoMeta:              () => ({ description: 'd', soundscape: 's', music: 'N/A' }),
  lastInpaintingPrompt:       () => 'fill',
};

const samples = () => Object.fromEntries(SETTINGS.map(s => [s.field, SAMPLES[s.field]()]));
const fill = () => Object.assign(state, samples());

beforeEach(() => resetSettings(state));

describe('the settings table', () => {
  test('has a sample for every descriptor, with unique fields and keys', () => {
    expect(Object.keys(SAMPLES).sort()).toEqual(SETTINGS.map(s => s.field).sort());
    expect(new Set(SETTINGS.map(s => s.key)).size).toBe(SETTINGS.length);
  });

  test.each(SETTINGS.map(s => [s.field, s]))('%s survives save, restore and compare', (field, s) => {
    expect(SAMPLES[field]()).not.toEqual(s.def());
    state[field] = SAMPLES[field]();
    const saved = JSON.parse(JSON.stringify(saveSettings(state)));
    resetSettings(state);
    loadSettings(state, saved);
    expect(state[field]).toEqual(SAMPLES[field]());
  });

  test.each(SETTINGS.map(s => [s.field, s]))('%s follows its absent-key rule', (field, s) => {
    state[field] = SAMPLES[field]();
    loadSettings(state, {});
    expect(state[field]).toEqual(s.absent === 'reset' ? s.def() : SAMPLES[field]());
  });

  test.each(SETTINGS.map(s => [s.field, s]))('%s survives a snapshot unless excluded', (field, s) => {
    state[field] = SAMPLES[field]();
    const snapshot = takeSnapshot(state);
    resetSettings(state);
    applySnapshot(state, snapshot);
    expect(state[field]).toEqual(s.snapshot ? SAMPLES[field]() : s.def());
  });

  // These names are in chats already saved to disk.
  test('keeps the wire names', () => {
    expect(Object.fromEntries(SETTINGS.filter(s => s.field !== s.key).map(s => [s.field, s.key]))).toEqual({
      currentServer:              'server',
      currentWorkflow:            'workflow',
      currentFaceWorkflow:        'faceWorkflow',
      currentUpscaleWorkflow:     'upscaleWorkflow',
      currentImage2ImageWorkflow: 'image2imageWorkflow',
      currentImage2VideoWorkflow: 'image2videoWorkflow',
      currentText2VideoWorkflow:  'text2videoWorkflow',
      currentVideoUpscaleWorkflow: 'videoUpscaleWorkflow',
      currentInpaintingWorkflow:  'inpaintingWorkflow',
      currentRemovalWorkflow:     'removalWorkflow',
      currentResolution:          'resolution',
      currentGenerationSteps:     'generationSteps',
      currentVideoSettings:       'videoSettings',
      currentVideoSteps:          'videoSteps',
    });
  });

  test('only the server is left out of snapshots', () => {
    expect(SETTINGS.filter(s => !s.snapshot).map(s => s.field)).toEqual(['currentServer']);
  });

  test('saved and snapshotted values are not shared with the state', () => {
    fill();
    const saved = saveSettings(state);
    const snapshot = takeSnapshot(state);
    state.sequenceReplacements.push({ find: 'x', replace: 'y' });
    state.currentResolution.width = 1;
    state.references.images[0] = null;
    state.faceMultiPrompts[0] = 'changed';
    for (const copy of [saved, snapshot]) {
      expect(copy.sequenceReplacements).toHaveLength(1);
      expect(copy.resolution.width).toBe(1024);
      expect(copy.references.images[0]).toBe('/images/face.png');
      expect(copy.faceMultiPrompts[0]).toBe('one');
    }
  });
});

describe('old sessions', () => {
  test('refImageUrl becomes reference image 1', () => {
    state.references = references();
    loadSettings(state, { refImageUrl: '/images/old.png' });
    const expected = newReferences();
    expected.images[0] = '/images/old.png';
    expect(state.references).toEqual(expected);
  });

  test('references win over a leftover refImageUrl', () => {
    loadSettings(state, { references: references(), refImageUrl: '/images/old.png' });
    expect(state.references).toEqual(references());
  });

  test('partial denoise and video settings are filled from the defaults', () => {
    fill();
    loadSettings(state, { currentDenoise: { face: 0.5 }, videoSettings: { fps: 12 } });
    expect(state.currentDenoise).toEqual({ ...defaultSettings().currentDenoise, face: 0.5 });
    expect(state.currentVideoSettings).toEqual({ ...defaultSettings().currentVideoSettings, fps: 12 });
  });

  test('a chat saved before video upscaling loads with it off and at the defaults', () => {
    state.currentVideoSettings.autoUpscale = true;
    state.videoUpscale.model = 'nyx';
    loadSettings(state, { videoSettings: { fps: 12 } });
    expect(state.currentVideoSettings.autoUpscale).toBe(false);
    expect(state.videoUpscale).toEqual(defaultSettings().videoUpscale);
  });

  test('a saved null clears a setting', () => {
    fill();
    loadSettings(state, { workflow: null, resolution: null });
    expect(state.currentWorkflow).toBeNull();
    expect(state.currentResolution).toBeNull();
  });
});

describe('commands over the table', () => {
  const handler = () => makeCommandHandler({
    updateHeaderStatus: jest.fn(),
    detachActiveSequenceRun: jest.fn(),
    newTempSessionName: () => 'temp',
  });

  test('a new chat resets every setting', () => {
    fill();
    handler().newChat();
    for (const [field, value] of Object.entries(defaultSettings())) expect(state[field]).toEqual(value);
  });

  test('/settings-save and /settings-restore bracket a change', () => {
    fill();
    const { handleSlashCommand } = handler();
    handleSlashCommand('/settings-save');
    resetSettings(state);
    handleSlashCommand('/settings-restore');
    for (const s of SETTINGS) {
      expect(state[s.field]).toEqual(s.snapshot ? SAMPLES[s.field]() : s.def());
    }
  });
});
