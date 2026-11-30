
import { expect, describe, it, afterEach } from 'vitest'
import os from 'node:os'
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

describe('default wildcard glob boundary', () => {
  it('scopes wildcard globs to outermost workspace, linked packages, and node_modules while skipping unreadable or unrelated host directories', async () => {
    const hostRoot = await fse.realpath(
      await fse.mkdtemp(path.join(os.tmpdir(), 'nde-glob-boundary-')),
    );
    const unreadableDir = path.join(hostRoot, 'unreadable-host-dir');
    await fse.ensureDir(unreadableDir);
    await fse.outputFile(path.join(unreadableDir, 'secret.txt'), 'locked');

    const outsideHostPkgDir = path.join(hostRoot, 'outside-host-pkg');
    await fse.outputJSON(path.join(outsideHostPkgDir, 'package.json'), {
      name: 'outside-host-pkg',
      version: '9.9.9',
    });
    await fse.outputFile(path.join(outsideHostPkgDir, 'leak.txt'), 'outside');

    // External linked repository outside the monorepo (`link:` / `pnpm link` workflow)
    const linkedSdkDir = path.join(hostRoot, 'linked-sdk');
    await fse.outputJSON(path.join(linkedSdkDir, 'package.json'), {
      name: '@ext/linked-sdk',
      version: '3.2.1',
      main: 'index.js',
    });
    await fse.outputFile(
      path.join(linkedSdkDir, 'assets/prompt.txt'),
      'from-linked-sdk',
    );
    await fse.outputFile(
      path.join(linkedSdkDir, 'index.js'),
      "const fs = require('node:fs');\n" +
        "const path = require('node:path');\n" +
        "exports.load = name => fs.readFileSync(path.join(__dirname, 'assets', name + '.txt'), 'utf8');\n",
    );

    // External shared pnpm store outside the monorepo
    const externalStorePkgDir = path.join(
      hostRoot,
      'external-pnpm-store/.pnpm/ext-store-pkg@2.0.0/node_modules/ext-store-pkg',
    );
    await fse.outputJSON(path.join(externalStorePkgDir, 'package.json'), {
      name: 'ext-store-pkg',
      version: '2.0.0',
      main: 'index.js',
    });
    await fse.outputFile(
      path.join(externalStorePkgDir, 'templates/banner.txt'),
      'from-ext-store',
    );
    await fse.outputFile(
      path.join(externalStorePkgDir, 'index.js'),
      "const fs = require('node:fs');\n" +
        "const path = require('node:path');\n" +
        "exports.banner = name => fs.readFileSync(path.join(__dirname, 'templates', name + '.txt'), 'utf8');\n",
    );

    // Outer monorepo with nested inner workspaces (within 6 levels of hostRoot)
    const workspaceRoot = path.join(hostRoot, 'monorepo');
    await fse.ensureDir(path.join(workspaceRoot, '.git'));
    await fse.outputFile(
      path.join(workspaceRoot, 'pnpm-workspace.yaml'),
      "packages:\n  - 'packages/*'\n  - 'domains/**'\n",
    );
    const sharedLibDir = path.join(workspaceRoot, 'packages/shared-lib');
    await fse.outputJSON(path.join(sharedLibDir, 'package.json'), {
      name: '@ws/shared-lib',
      version: '1.0.0',
      main: 'index.js',
    });
    await fse.outputFile(
      path.join(sharedLibDir, 'templates/hello.txt'),
      'from-workspace',
    );
    await fse.outputFile(
      path.join(sharedLibDir, 'templates/skip.txt'),
      'should-be-ignored-by-user-option',
    );
    await fse.outputFile(
      path.join(sharedLibDir, 'index.js'),
      "const fs = require('node:fs');\n" +
        "const path = require('node:path');\n" +
        "exports.read = name => fs.readFileSync(path.join(__dirname, 'templates', name + '.txt'), 'utf8');\n",
    );

    // Inner nested workspace manifest to verify outermost workspace resolution within .git
    const nestedDomainRoot = path.join(workspaceRoot, 'domains/insurance');
    await fse.outputJSON(path.join(nestedDomainRoot, 'package.json'), {
      name: 'insurance-domain',
      private: true,
      workspaces: ['apps/web'],
    });

    const appDir = path.join(nestedDomainRoot, 'apps/web');
    const sourceDir = path.join(appDir, 'output');
    await fse.outputJSON(path.join(appDir, 'package.json'), {
      name: '@ws/web',
      version: '0.1.0',
      dependencies: {
        '@ws/shared-lib': 'workspace:*',
        '@ext/linked-sdk': 'link:../../../../../linked-sdk',
        'ext-store-pkg': '2.0.0',
      },
    });
    await fse.ensureSymlink(
      sharedLibDir,
      path.join(appDir, 'node_modules/@ws/shared-lib'),
    );
    await fse.ensureSymlink(
      linkedSdkDir,
      path.join(appDir, 'node_modules/@ext/linked-sdk'),
    );
    await fse.ensureSymlink(
      externalStorePkgDir,
      path.join(appDir, 'node_modules/ext-store-pkg'),
    );

    await fse.outputFile(
      path.join(sourceDir, 'index.js'),
      "const fs = require('node:fs');\n" +
        "const path = require('node:path');\n" +
        "const shared = require('@ws/shared-lib');\n" +
        "const linked = require('@ext/linked-sdk');\n" +
        "const ext = require('ext-store-pkg');\n" +
        `exports.handler = name => ({ shared: shared.read(name), linked: linked.load(name), ext: ext.banner(name), host: fs.readFileSync(path.join(${JSON.stringify(hostRoot)}, name)), root: fs.readFileSync(path.resolve('/', name)) });\n`,
    );

    await fse.chmod(unreadableDir, 0o000);
    try {
      await nodeDepEmit({
        appDir,
        sourceDir,
        traceOptions: {
          ignore: [path.join(sharedLibDir, 'templates/skip*')],
        },
      });

      expect(
        await fse.pathExists(
          path.join(
            sourceDir,
            'node_modules/@ws/shared-lib/templates/hello.txt',
          ),
        ),
      ).toBe(true);
      expect(
        await fse.pathExists(
          path.join(
            sourceDir,
            'node_modules/@ws/shared-lib/templates/skip.txt',
          ),
        ),
      ).toBe(false);
      expect(
        await fse.pathExists(
          path.join(
            sourceDir,
            'node_modules/@ext/linked-sdk/assets/prompt.txt',
          ),
        ),
      ).toBe(true);
      expect(
        await fse.pathExists(
          path.join(
            sourceDir,
            'node_modules/ext-store-pkg/templates/banner.txt',
          ),
        ),
      ).toBe(true);
      expect(
        await fse.pathExists(
          path.join(sourceDir, 'node_modules/outside-host-pkg'),
        ),
      ).toBe(false);
    } finally {
      await fse.chmod(unreadableDir, 0o755);
      await fse.remove(hostRoot);
    }
  });
});


