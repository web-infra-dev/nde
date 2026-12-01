
import { expect, describe, it, afterEach } from 'vitest'
import os from 'node:os'
import path from 'node:path'
import type { NodeFileTraceResult } from '@vercel/nft';
import fse from 'fs-extra'
import { nodeDepEmit } from '../src';
import { traceFiles as defaultTraceFiles } from '../src/utils';

const emptyTraceResult: NodeFileTraceResult = {
  fileList: new Set(),
  esmFileList: new Set(),
  warnings: new Set(),
  reasons: new Map(),
};

const withTempDir = async (
  run: (tempDir: string) => Promise<void>,
): Promise<void> => {
  const tempDir = await fse.realpath(
    await fse.mkdtemp(path.join(os.tmpdir(), 'nde-trace-root-')),
  );
  try {
    await run(tempDir);
  } finally {
    await fse.remove(tempDir);
  }
};

describe('handle dependencies', () => {
  const project1Dir = path.join(__dirname, 'fixtures/project1');
  const srcDir = path.join(project1Dir, 'src');
  const outputNodeModulesDir = path.join(srcDir, 'node_modules');
  const ndeDir = path.join(outputNodeModulesDir, '.ndepe');
  const outputPkgPath = path.join(srcDir, 'package.json');
  afterEach(async () => {
    await fse.remove(outputNodeModulesDir);
    await fse.remove(outputPkgPath);
  })
  it('basic usage', async() => {
    await nodeDepEmit({
      appDir: project1Dir,
      sourceDir: srcDir,
    })
    const items = await fse.readdir(ndeDir)
    expect(items).toMatchObject([ 'depd@1.1.2', 'depd@2.0.0' ]);
    const pkgJson = await fse.readJSON(outputPkgPath)
    expect(pkgJson).toMatchSnapshot();
  })
})

describe('handle workspace packages with directory entry points', () => {
  const project2Dir = path.join(__dirname, 'fixtures/project2');
  const srcDir = path.join(project2Dir, 'src');
  const outputNodeModulesDir = path.join(srcDir, 'node_modules');
  const outputPkgPath = path.join(srcDir, 'package.json');

  afterEach(async () => {
    await fse.remove(outputNodeModulesDir);
    await fse.remove(outputPkgPath);
  })

  it('should handle package.json without name field (directory entry points)', async () => {
    // This test reproduces the bug where a package.json without a "name" field
    // (used for directory entry points) causes a TypeError because path.join receives undefined
    await expect(nodeDepEmit({
      appDir: project2Dir,
      sourceDir: srcDir,
    })).resolves.not.toThrow();

    // Verify the output package.json was created
    const pkgJsonExists = await fse.pathExists(outputPkgPath);
    expect(pkgJsonExists).toBe(true);
  })
})

describe('traceOptions.base', () => {
  it('supports default, empty, relative, and absolute trace roots', async () => {
    await withTempDir(async tempDir => {
      const appDir = path.join(tempDir, 'app');
      const sourceDir = path.join(appDir, 'dist');
      const tracedBases: string[] = [];
      await fse.outputFile(
        path.join(sourceDir, 'index.js'),
        'module.exports = 1;',
      );

      for (const base of [undefined, '', '.', tempDir]) {
        await nodeDepEmit({
          appDir,
          sourceDir,
          traceOptions: { base },
          traceFiles: async options => {
            tracedBases.push(options.base || '');
            return emptyTraceResult;
          },
        });
      }

      expect(tracedBases).toEqual([path.resolve('/'), process.cwd(), process.cwd(), tempDir]);
    });
  });

  it('uses the same relative trace root for tracing and dependency copying', async () => {
    await withTempDir(async traceRoot => {
      const appDir = path.join(traceRoot, 'apps/app');
      const sourceDir = path.join(appDir, 'dist');
      const dependencyDir = path.join(traceRoot, 'node_modules/test-dependency');
      let tracedBase: string | undefined;

      await fse.outputJSON(path.join(dependencyDir, 'package.json'), {
        name: 'test-dependency',
        version: '1.0.0',
        main: 'index.js',
      });
      await fse.outputFile(
        path.join(dependencyDir, 'index.js'),
        'module.exports = "test";',
      );
      await fse.outputFile(
        path.join(sourceDir, 'index.js'),
        'module.exports = require("test-dependency");',
      );

      await nodeDepEmit({
        appDir,
        sourceDir,
        traceOptions: { base: path.relative(process.cwd(), traceRoot) },
        traceFiles: async options => {
          tracedBase = options.base;
          return defaultTraceFiles(options);
        },
      });

      expect(tracedBase).toBe(traceRoot);
      await expect(
        fse.readFile(
          path.join(sourceDir, 'node_modules/test-dependency/index.js'),
          'utf8',
        ),
      ).resolves.toBe('module.exports = "test";');
    });
  });

  it('recomputes wildcard dependencies when the tracing base expands', async () => {
    await withTempDir(async workspace => {
      const appDir = path.join(workspace, 'apps/web');
      const depDir = path.join(appDir, 'node_modules/dep');
      const assetsDir = path.join(workspace, 'packages/assets');
      await fse.outputJSON(path.join(depDir, 'package.json'), { name: 'dep', version: '1.0.0' });
      await fse.outputFile(path.join(depDir, 'index.js'),
        "exports.load = name => require('../../../../packages/assets/' + name + '.js');");
      await fse.outputJSON(path.join(assetsDir, 'package.json'), { name: 'assets', version: '1.0.0' });
      await fse.outputFile(path.join(assetsDir, 'data.js'), 'module.exports = 1;');

      const build = async (base: string, output: string) => {
        const sourceDir = path.join(appDir, output);
        await fse.outputFile(path.join(sourceDir, 'index.js'), "require('dep');");
        await nodeDepEmit({
          appDir,
          sourceDir,
          traceOptions: { base },
          cacheOptions: { cacheDir: '.cache', analysisCache: true, fileCache: false, symlinkCache: false },
        });
        return fse.pathExists(path.join(sourceDir, 'node_modules/assets/data.js'));
      };

      expect(await build(appDir, 'narrow')).toBe(false);
      expect(await build(workspace, 'wide')).toBe(true);
    });
  });

});

describe('traceOptions.base compatibility', () => {
  it('limits tracing to the configured base', async () => {
    const hostRoot = await fse.realpath(
      await fse.mkdtemp(path.join(os.tmpdir(), 'nde-legacy-base-')),
    );
    try {
      const outsideDir = path.join(hostRoot, 'host-logs');
      await fse.outputFile(path.join(outsideDir, 'app.log'), 'host');
      const workspaceRoot = path.join(hostRoot, 'repo');
      const appDir = path.join(workspaceRoot, 'apps/web');
      const sourceDir = path.join(appDir, 'output');
      const depDir = path.join(appDir, 'node_modules/dep');
      await fse.outputJSON(path.join(depDir, 'package.json'), {
        name: 'dep',
        version: '1.0.0',
        main: 'index.js',
      });
      await fse.outputFile(path.join(depDir, 'index.js'), 'module.exports = 1;\n');
      await fse.outputFile(
        path.join(sourceDir, 'index.js'),
        "const fs = require('node:fs');\n" +
          "const path = require('node:path');\n" +
          "require('dep');\n" +
          `exports.read = name => fs.readFileSync(path.join(${JSON.stringify(outsideDir)}, name));\n`,
      );

      let traced: string[] = [];
      await nodeDepEmit({
        appDir,
        sourceDir,
        traceOptions: { base: workspaceRoot },
        traceFiles: async args => {
          const result = await defaultTraceFiles(args);
          traced = [...result.fileList].map(file => path.resolve(args.base ?? '/', file));
          return result;
        },
      });

      expect(traced).not.toContain(path.join(outsideDir, 'app.log'));
      const pkgJson = await fse.readJSON(path.join(sourceDir, 'package.json'));
      expect(pkgJson.dependencies).toEqual({ dep: '1.0.0' });
    } finally {
      await fse.remove(hostRoot);
    }
  });
});
