// Every slash command, assembled from the area modules. /help and the autocomplete
// list are both built from this, so a command is described where it is defined.

import { createRegistry } from './registry.js';
import { filesCommands } from './files.js';
import { galleryCommands } from './gallery.js';
import { generationSettingsCommands } from './generation_settings.js';
import { helpCommands } from './help.js';
import { imagesCommands } from './images.js';
import { llmCommands } from './llm.js';
import { sequenceCommands } from './sequence.js';
import { serverCommands } from './server.js';
import { sessionCommands } from './session.js';
import { textCommands } from './text.js';
import { videoCommands } from './video.js';
import { workflowsCommands } from './workflows.js';

export const registry = createRegistry([
  ...filesCommands,
  ...galleryCommands,
  ...generationSettingsCommands,
  ...helpCommands,
  ...imagesCommands,
  ...llmCommands,
  ...sequenceCommands,
  ...serverCommands,
  ...sessionCommands,
  ...textCommands,
  ...videoCommands,
  ...workflowsCommands,
]);
