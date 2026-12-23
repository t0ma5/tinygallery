import { renderPage } from '../../lib/og.js';
import { withClient } from '../../lib/clients.js';

// Same page as the static one, plus link-preview tags.
export const onRequestGet = withClient(renderPage);
