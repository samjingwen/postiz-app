// AGPL-3.0-only. Local Postiz change, 2026-12-23.
// Re-emit a reviewed backend-only patch with the same Nest path transformer.
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { tsconfigPathsBeforeHookFactory } = require('@nestjs/cli/lib/compiler/hooks/tsconfig-paths.hook');

const app = process.argv[2];
if (!['backend', 'orchestrator'].includes(app)) throw Error('Unexpected application');
process.chdir(`/app/apps/${app}`);
const parsed = ts.getParsedCommandLineOfConfigFile(path.resolve('tsconfig.release.json'), {}, ts.sys);
if (parsed.errors.length) throw Error('Invalid release configuration');
const sources = [
  'database/prisma/posts/direct',
  'database/prisma/posts/direct.claims',
  'database/prisma/posts/direct.attempt',
  'database/prisma/posts/posts.service',
  'integrations/social/facebook.direct',
  'integrations/social/meta.direct.transport',
  'database/prisma/posts/direct.repository',
].map(name => `/app/libraries/nestjs-libraries/src/${name}.ts`);
if (app === 'orchestrator') {
  sources.push(
    '/app/apps/orchestrator/src/workflows/index.ts',
    '/app/apps/orchestrator/src/workflows/post-workflows/direct.page.reel.v1.ts'
  );
}
const program = ts.createProgram(sources, { ...parsed.options, rootDir: '/app' });
const before = [tsconfigPathsBeforeHookFactory(parsed.options)];
for (const source of sources) {
  const file = program.getSourceFile(source);
  if (!file || program.getSyntacticDiagnostics(file).length) throw Error('Invalid source');
  const js = path.resolve('dist', path.relative('/app', source)).replace(/\.ts$/, '.js');
  const outputs = new Set([js, js + '.map']);
  const result = program.emit(file, (name, code) => {
    if (!outputs.delete(name)) throw Error('Unexpected output');
    if (source.endsWith('/direct.repository.ts')) {
      if (name === js && fs.readFileSync(name, 'utf8') !== code) throw Error('Control mismatch');
    } else {
      fs.writeFileSync(name, code);
    }
  }, undefined, false, { before });
  if (result.emitSkipped || result.diagnostics.length || outputs.size) throw Error('Emission failed');
}
