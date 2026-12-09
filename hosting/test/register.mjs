// Lets Node import .html files as text, the way Wrangler's Text module rule does.
import { register } from 'node:module';
register('./html-loader.mjs', import.meta.url);
