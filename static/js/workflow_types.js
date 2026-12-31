// The workflow kinds, one descriptor each. The session settings, the
// /<command> and /<command>-reset pickers, the /workflows table and the /settings
// summary are all built from this list. The server's half is config.WORKFLOW_KINDS.
// Pure: no imports, so state.js can build the settings table from it.
//
//   kind        the server's key; its template folder and variant URL
//   field       property of `state` holding the pick (null = server default)
//   sessionKey  name in a saved session. Saved chats depend on it.
//   command     picker command; <command>-reset clears the pick
//   noun        names the kind in picker messages ('' for text to image)
//   title       starts "… workflow set to" / "… reset to default"
//   tableLabel, summaryLabel   row names in /workflows and /settings
//   help, resetHelp            /help text (HTML) and autocomplete summary

export const WORKFLOW_TYPES = [
  {
    kind: 'generation', field: 'currentWorkflow', sessionKey: 'workflow',
    command: '/t2i-workflow', noun: '', title: 'Workflow',
    tableLabel: 'Text → image', summaryLabel: 'Workflow',
    summary: 'choose an image generation workflow template (no arg = picker)',
    help: 'choose an image generation workflow template (no arg = picker)',
    resetHelp: 'reset the main generation workflow to its default',
  },
  {
    kind: 'image2image', field: 'currentImage2ImageWorkflow', sessionKey: 'image2imageWorkflow',
    command: '/i2i-workflow', noun: 'image2image', title: 'Image2image workflow',
    tableLabel: 'Image → image', summaryLabel: 'Image2image workflow',
    summary: 'choose an image2image workflow (no arg = picker)',
    help: 'choose which image2image workflow <code>/i2i</code> uses (no arg = picker)',
    resetHelp: 'reset the image2image workflow to its default',
  },
  {
    kind: 'image2video', field: 'currentImage2VideoWorkflow', sessionKey: 'image2videoWorkflow',
    command: '/i2v-workflow', noun: 'image2video', title: 'Image2video workflow',
    tableLabel: 'Image → video', summaryLabel: 'Image2video workflow',
    summary: 'choose an image2video workflow (no arg = picker)',
    help: 'choose which image2video workflow <code>/i2v</code> uses (no arg = picker)',
    resetHelp: 'reset the image2video workflow to its default',
  },
  {
    kind: 'text2video', field: 'currentText2VideoWorkflow', sessionKey: 'text2videoWorkflow',
    command: '/t2v-workflow', noun: 'text2video', title: 'Text2video workflow',
    tableLabel: 'Text → video', summaryLabel: 'Text2video workflow',
    summary: 'choose a text2video workflow (no arg = picker)',
    help: 'choose which text2video workflow <code>/t2v</code> uses (no arg = picker)',
    resetHelp: 'reset the text2video workflow to its default',
  },
  {
    kind: 'vid-upscaler', field: 'currentVideoUpscaleWorkflow', sessionKey: 'videoUpscaleWorkflow',
    command: '/video-upscale-workflow', noun: 'video upscaler', title: 'Video upscale workflow',
    tableLabel: 'Video upscale', summaryLabel: 'Video upscale workflow',
    summary: 'choose a video upscaler workflow (no arg = picker)',
    help: 'choose which workflow <code>/video-upscale</code> and automatic upscaling use (no arg = picker)',
    resetHelp: 'reset the video upscaler workflow to its default',
  },
  {
    kind: 'facedetailer', field: 'currentFaceWorkflow', sessionKey: 'faceWorkflow',
    command: '/face-detail-workflow', noun: 'face-detailer', title: 'Face-detailer workflow',
    tableLabel: 'Face-detail', summaryLabel: 'Face-detail workflow',
    summary: 'choose a face-detailer workflow (no arg = picker)',
    help: 'choose which face-detailer workflow the face icons use (no arg = picker)',
    resetHelp: 'reset the face-detailer workflow to its default',
  },
  {
    kind: 'upscaler', field: 'currentUpscaleWorkflow', sessionKey: 'upscaleWorkflow',
    command: '/upscale-workflow', noun: 'upscaler', title: 'Upscale workflow',
    tableLabel: 'Upscale', summaryLabel: 'Upscale workflow',
    summary: 'choose an upscaler workflow (no arg = picker)',
    help: 'choose which upscaler workflow the <code>/upscale</code> command and ⬆ button use (no arg = picker)',
    resetHelp: 'reset the upscaler workflow to its default',
  },
  {
    kind: 'inpainting', field: 'currentInpaintingWorkflow', sessionKey: 'inpaintingWorkflow',
    command: '/inpaint-workflow', noun: 'inpainting', title: 'Inpainting workflow',
    tableLabel: 'Inpaint', summaryLabel: 'Inpainting workflow',
    summary: 'choose an inpainting workflow (no arg = picker)',
    help: 'choose which inpainting workflow the 🩹 button uses (no arg = picker)',
    resetHelp: 'reset the inpainting workflow to its default',
  },
  {
    kind: 'removal', field: 'currentRemovalWorkflow', sessionKey: 'removalWorkflow',
    command: '/removal-workflow', noun: 'removal', title: 'Removal workflow',
    tableLabel: 'Removal', summaryLabel: 'Removal workflow',
    summary: 'choose an object-removal workflow (no arg = picker)',
    help: 'choose which object-removal workflow the removal button uses (no arg = picker)',
    resetHelp: 'reset the removal workflow to its default',
  },
];

const byKind = new Map(WORKFLOW_TYPES.map(t => [t.kind, t]));

export function workflowType(kind) {
  const type = byKind.get(kind);
  if (!type) throw new Error(`unknown workflow kind: ${kind}`);
  return type;
}

// Matches WorkflowKind.listing_url in config.py.
export function listingUrl(kind) {
  return kind === 'generation' ? '/api/workflows' : `/api/${kind}-workflows`;
}
