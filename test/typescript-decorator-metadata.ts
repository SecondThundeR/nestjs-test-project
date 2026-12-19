import ts from 'typescript';
import type { Plugin } from 'vitest/config';

export function decoratorMetadata(): Plugin {
  let program: ts.Program | undefined;

  return {
    name: 'typescript-decorator-metadata',
    enforce: 'pre',
    hotUpdate() {
      program = undefined;
    },
    transform(code, id) {
      if (
        !/\/(apps|libs)\/[^/]+\/src\/.+\.ts$/.test(id) ||
        id.endsWith('.spec.ts') ||
        !/^\s*@/m.test(code)
      )
        return;
      if (!program) {
        const config = ts.getParsedCommandLineOfConfigFile(
          'tsconfig.json',
          {
            declaration: false,
            incremental: false,
            // Keep compiler helpers in tslib so coverage maps to application code.
            importHelpers: true,
            noEmit: false,
          },
          {
            ...ts.sys,
            onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
              throw new Error(
                ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
              );
            },
          },
        );
        if (!config) throw new Error('Unable to load tsconfig.json');
        program = ts.createProgram(config.fileNames, config.options);
      }
      const source = program.getSourceFile(id);
      if (!source) return;
      let output = '';
      let map = '';
      program.emit(source, (fileName, content) => {
        if (fileName.endsWith('.js')) output = content;
        if (fileName.endsWith('.js.map')) map = content;
      });
      if (!output || !map) throw new Error(`TypeScript did not emit ${id}`);
      const sourceMap = JSON.parse(map);
      sourceMap.sources = [source.fileName];
      sourceMap.sourcesContent = [code];
      return { code: output, map: sourceMap };
    },
  };
}
