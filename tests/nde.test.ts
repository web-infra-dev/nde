
import { expect, describe, it, afterEach } from 'vitest'
import { tmpdir } from 'node:os'
import path from 'node:path'
import fse from 'fs-extra'
import { nodeDepEmit } from '../src';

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

it.each(['absolute', 'relative'])('emits dependencies when the trace base is %s', async (kind) => {
  const workspace = await fse.realpath(
    await fse.mkdtemp(path.join(tmpdir(), 'ndepe-trace-base-')),
  );
  try {
    const appDir = path.join(workspace, 'apps/web');
    const sourceDir = path.join(appDir, 'output');
    const dependency = path.join(workspace, 'node_modules/test-dependency');
    const dependencyCode = 'module.exports = 42;';
    await fse.outputJSON(path.join(appDir, 'package.json'), {
      name: 'web',
      dependencies: { 'test-dependency': '1.0.0' },
    });
    await fse.outputJSON(path.join(dependency, 'package.json'), {
      name: 'test-dependency',
      version: '1.0.0',
      main: 'index.js',
    });
    await fse.outputFile(path.join(dependency, 'index.js'), dependencyCode);
    await fse.outputFile(
      path.join(sourceDir, 'index.js'),
      "module.exports = require('test-dependency');",
    );

    const base = kind === 'absolute' ? workspace : path.relative(process.cwd(), workspace);
    await nodeDepEmit({ appDir, sourceDir, traceOptions: { base } });

    expect(
      await fse.readFile(path.join(sourceDir, 'node_modules/test-dependency/index.js'), 'utf8'),
    ).toBe(dependencyCode);
  } finally {
    await fse.remove(workspace);
  }
});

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


