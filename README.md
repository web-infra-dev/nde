# Ndepe

`Ndepe` is a utility that analyzes your Node.js project's source code to extract the necessary dependencies and files required for deployment and emits these files to a designed node_modules directory that can be used for the deployment. `Ndepe` can simplify the deployment flow and greatly reduce the size of the deployment package.


## Features

- **Efficient File Extraction and Size Reduction**: Automatically detects and extracts only the files required by your project,generate to designed, production-ready node_modules directory, significantly reducing deployment package size. It can be used with some popular Node.js frameworks such as Express, Koa and NestJS e.g..
- **Monorepo Tool Agnostic**: Compatible with any monorepo tool (e.g., pnpm, Rush, Nx, Turborepo) and offers faster deployment compared to deployment capability of monorepo tools.
- **Rich Configuration and Extensibility**: Supports customizable file inclusion rules, cache configuration, and other extensible options to meet diverse project needs.

## Usage

```
import { nodeDepEmit } from 'ndepe'

nodeDepEmit({
  appDir: appDirectory, // the directory of the project root
  sourceDir: sourceDirectory,  // the directory of the entry files, usually the product outputs (e.g. compiled js)
})

```

### Trace root

Use `traceRoot` to set the `@vercel/nft` dependency tracing boundary:

```js
nodeDepEmit({
  appDir: appDirectory,
  sourceDir: sourceDirectory,
  traceRoot: '../..',
})
```

Relative paths are resolved from `appDir`; absolute paths are used as the root
candidate. Configured roots are canonicalized before tracing. An empty string
resolves to `appDir`, and omitting `traceRoot` keeps the existing `/` default.

The root must contain the application output and all runtime workspace packages
and dependencies. It is an analysis boundary, not a security sandbox. `traceOptions.base`
is still accepted and used as the trace root when `traceRoot` is not set; other
nft options and filesystem hooks are forwarded.
