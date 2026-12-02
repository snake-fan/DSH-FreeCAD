import { readFile, writeFile } from 'node:fs/promises';

const code = await readFile(new URL('../dist/client.cjs', import.meta.url), 'utf8');
await writeFile(new URL('../dist/client.js', import.meta.url),
  `window.__ModuleLoader__.load({id:"dsh-freecad",factory(require){\nvar module={exports:{}};var exports=module.exports;\n${code}\nreturn module.exports;\n}});\n`);
