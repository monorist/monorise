#!/usr/bin/env node

import 'tsx';
import { execSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import chokidar from 'chokidar';
import { runCodemodCommand } from './commands/codemod';
import { runDevtoolCommand } from './commands/devtool';
import { ownPackage } from './commands/utils/detect-package';
import { type GeneratedFrom, generateFiles } from './commands/utils/generate';
import { ROOT_TSCONFIG_TEMPLATE } from './templates/root-tsconfig';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TEMPLATES_DIR = path.join(__dirname, 'templates', 'files');

function readTemplate(filename: string): string {
  return fs.readFileSync(path.join(TEMPLATES_DIR, filename), 'utf-8');
}

function execCommand(
  command: string,
  cwd?: string,
  stdio: 'inherit' | 'pipe' = 'inherit',
): void {
  console.log(`Running: ${command}`);
  execSync(command, { cwd, stdio });
}

const MONORISE_LOGO = `



                                     ░░░░░░░
                                 ░░▒▒▒░░░░░░▒▒▒░
                               ░▒▒░           ░▒▒░
                             ░▒▒░               ░▒▒░
                            ░▒░                   ░▒▒░
                          ░▒▒░                      ▒▒▒░
                        ░▒░░░▒░                    ░▒░░▒▒░
                      ░▒▒░ ░▒▒▒░                  ░▒▒░  ░▒░░
                    ░▒▒  ░▒▒░ ░▒▒░              ░▒░  ░▒░  ░▒░
                  ░▒▒░  ░▒░  ░▒░░▒▒░░░      ░░▒▒░░▒░  ░▒▒   ░▒░
                ░░▒░  ░▒░   ░▒░  ░▒▒░░▒▒▒▒▒▒░░▒░  ░▒░░  ░▒░   ░▒░
               ░▒░  ░░▒░   ░▒░  ░░░  ░▒░  ░░  ░▒░   ░▒░  ░▒░░  ░░▒░
             ░▒░   ░▒░   ░▒░    ░▒   ░░   ░▒░  ░▒░   ░▒░   ░▒░   ░░░░
           ░░░   ░░░░   ░░░    ░░    ▒░   ░░░   ░░░   ░░░    ░░░   ░░░░
         ░░░   ░░░░    ░░░    ░░░   ░░░    ░░    ░░░    ░░░   ░░░    ░░░░
       ░░░    ░░░    ░░░     ░░░    ░░     ░░     ░░░    ░░░    ░░░    ░░░
      ░░░   ░░░░    ░░░     ░░░     ░░     ░░░     ░░     ░░░    ░░░     ░░░
     ░░    ░░░    ░░░      ░░░     ░░░      ░░     ░░░      ░░░    ░░░    ░░░
    ░░    ░░      ░░       ░░      ░░       ░░░     ░░░      ░░░    ░░░░   ░░░
                                  ░░░        ░░      ░░░      ░░░     ░░░
    ░░░░░▒░░░░░░░░░▒░░░░░░░░░      ░         ░░       ░░░       ░░░     ░░
    ░░░                    ░░░░░░░░░         ░░░       ░░░
    ░░░                           ░░░░░░      ░░            ░░░░░▒░░░░░░▒░░░░
     ░░░░░░░░░░░░░░░░░                 ░░░░░          ░░░░░░░░            ░░
      ░░░░░░░     ░░░░░░░░░░░░░░           ░░░░    ░░░░░                ░▒░
        ░░░                   ░░░░░░░         ░░░░░░             ░░░░░░░░
          ░░░░░░░░░░░░              ░░░░░░   ░░░░         ░░░░░░░░░░░░░
            ░▒▒░░░░░░░░░░░▒▒░░          ░░▒▒▒░░       ░▒▒░░       ░░░░
              ░▒░            ░░▒▒░        ░▒░      ░▒▒░         ░░▒░
                ░▒░    ░░░░▒▒▒▒▒▒▒▒▒▒░░ ░▒░      ▒▒░        ░░▒▒▒░
                 ░▒▒▒▒▒░░░          ░░░▒▒▒▒▒░  ▒▒░      ░▒▒▒▒▒▒░
                   ░▒▒░                     ░▒▒▒▒     ▒▒▒  ▒▒▒
                     ░▒▒▒▒▒▒▒▒▒▒▒▒▒▒▒░░         ░▒▒▒▒▒░  ░▒▒
                       ▒▒▒          ░░▒▒▒▒▒▒░      ▒▒▒ ░▒▒
                         ▒▒▒               ░▒▒▒▒    ░▒▒▒░
                           ▒▓▓▓▒▒▒▓▓▒▒▒░       ▒▒▒░░▒▒░
                             ▒▓░      ░▒▒▓▓▒░    ▒▓▓░
                              ░▒▓░         ░▒▓▒░▒▓▒
                                ░▒▓▒░       ░▒▓▓▒
                                   ░▒▒▓▓▓▓▓▓▒▒░



`;

async function runInitCommand(rootPath?: string) {
  console.log(MONORISE_LOGO);

  // Determine project name and root
  let projectName = 'my-app';
  let projectRoot: string;

  if (rootPath) {
    projectRoot = path.resolve(rootPath);
    projectName = path.basename(projectRoot);
  } else {
    // Prompt for project name (simple approach for now)
    const args = process.argv.slice(2);
    const nameIndex = args.indexOf('--name');
    if (nameIndex > -1 && args[nameIndex + 1]) {
      projectName = args[nameIndex + 1];
    }
    projectRoot = path.resolve(projectName);
  }

  console.log(`\n🚀 Creating Monorise project: ${projectName}\n`);

  // Check if directory exists
  if (fs.existsSync(projectRoot)) {
    console.error(`Error: Directory ${projectName} already exists.`);
    process.exit(1);
  }

  // Step 1: Create project directory structure
  console.log('📁 Creating project structure...');
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(path.join(projectRoot, 'apps'), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, 'services', 'core'), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, 'monorise', 'configs'), {
    recursive: true,
  });
  fs.mkdirSync(path.join(projectRoot, 'monorise', 'mutuals'), {
    recursive: true,
  });

  // Step 2: Create root package.json
  console.log('📦 Initializing root package.json...');
  const rootPackageJson = {
    name: projectName,
    version: '0.0.0',
    type: 'module',
    private: true,
    workspaces: ['apps/*', 'services/*'],
  };
  fs.writeFileSync(
    path.join(projectRoot, 'package.json'),
    JSON.stringify(rootPackageJson, null, 2),
  );

  // Step 3: Create root tsconfig.json
  console.log('⚙️  Creating root tsconfig.json...');
  fs.writeFileSync(
    path.join(projectRoot, 'tsconfig.json'),
    JSON.stringify(ROOT_TSCONFIG_TEMPLATE, null, 2),
  );

  // Step 4: Create Next.js app in apps/web
  console.log('\n📱 Creating Next.js app in apps/web...');
  const nextAppDir = path.join(projectRoot, 'apps', 'web');
  try {
    execCommand(
      `npx create-next-app@latest web --typescript --tailwind --eslint --app --no-src-dir --import-alias "#/*" --no-turbopack --yes`,
      path.join(projectRoot, 'apps'),
    );
  } catch (error) {
    console.error('Failed to create Next.js app:', error);
    process.exit(1);
  }

  // Step 5: Install SST v4
  console.log('\n☁️  Installing SST v4...');
  try {
    execCommand('npm install sst@^4 --save-dev', projectRoot);
  } catch (error) {
    console.error('Failed to install SST:', error);
    process.exit(1);
  }

  // Step 6: Install dependencies
  console.log(
    '\n📦 Installing dependencies (monorise, hono, zod, shadcn utilities)...',
  );
  try {
    execCommand(
      `npm install ${ownPackage(__dirname)} hono zod clsx class-variance-authority radix-ui lucide-react tailwind-merge react-hook-form @hookform/resolvers`,
      projectRoot,
    );
  } catch (error) {
    console.error('Failed to install dependencies:', error);
    process.exit(1);
  }

  // Step 7: Create monorise.config.ts, and the API key policies it points to
  console.log('⚙️  Creating monorise.config.ts...');
  fs.writeFileSync(
    path.join(projectRoot, 'monorise.config.ts'),
    readTemplate('monorise.config.ts'),
  );
  fs.writeFileSync(
    path.join(projectRoot, 'monorise', 'api-keys.ts'),
    readTemplate('api-keys.ts'),
  );

  // Step 8: Create shared mutual (referenced by both User and Team)
  console.log('🔗 Creating the team-membership mutual...');
  fs.writeFileSync(
    path.join(projectRoot, 'monorise', 'mutuals', 'team-membership.ts'),
    readTemplate('team-membership.mutual.ts'),
  );

  // Step 9: Create starter entities (User <-> Team mutual relationship)
  console.log('👤 Creating starter User entity...');
  fs.writeFileSync(
    path.join(projectRoot, 'monorise', 'configs', 'user.ts'),
    readTemplate('user-entity.ts'),
  );
  console.log('👥 Creating starter Team entity...');
  fs.writeFileSync(
    path.join(projectRoot, 'monorise', 'configs', 'team.ts'),
    readTemplate('team-entity.ts'),
  );

  // Step 10: Create services/core/routes.ts
  console.log('🔧 Creating services/core/routes.ts...');
  fs.writeFileSync(
    path.join(projectRoot, 'services', 'core', 'routes.ts'),
    readTemplate('core-routes.ts'),
  );

  // Step 11: Create services package.json
  const servicesPackageJson = {
    name: '@my-app/services',
    version: '0.0.0',
    type: 'module',
  };
  fs.writeFileSync(
    path.join(projectRoot, 'services', 'core', 'package.json'),
    JSON.stringify(servicesPackageJson, null, 2),
  );

  // Step 12: Create sst.config.ts with monorise
  console.log('⚙️  Creating sst.config.ts with Monorise...');
  const sstConfigPath = path.join(projectRoot, 'sst.config.ts');
  fs.writeFileSync(
    sstConfigPath,
    readTemplate('sst.config.ts').replace('{{PROJECT_NAME}}', projectName),
  );

  // Step 13: Install SST providers (after sst.config.ts exists)
  console.log('\n☁️  Installing SST providers...');
  try {
    execCommand('npx sst install', projectRoot);
  } catch (error) {
    console.warn('Warning: SST install failed, continuing anyway...');
  }

  // Step 14: Create example page in apps/web
  console.log('📄 Creating example page in apps/web...');
  const webSrcAppDir = path.join(projectRoot, 'apps', 'web', 'src', 'app');
  const webAppDir = path.join(projectRoot, 'apps', 'web', 'app');
  // The generated API routes, once written.
  let apiRoutes: { proxy: string; ticket: string } | undefined;
  const pagePath = fs.existsSync(webSrcAppDir)
    ? path.join(webSrcAppDir, 'page.tsx')
    : fs.existsSync(webAppDir)
      ? path.join(webAppDir, 'page.tsx')
      : null;

  if (pagePath) {
    try {
      fs.writeFileSync(pagePath, readTemplate('example-page.tsx'));
      console.log(
        `Created example page at ${path.relative(projectRoot, pagePath)}`,
      );
    } catch (error) {
      console.warn('Warning: Could not create example page:', error);
    }
  } else {
    console.warn(
      'Warning: Could not find apps/web/src/app or apps/web/app directory',
    );
  }

  // Step 15: Create global components, lib/utils, UI components, and globals.css
  const webRoot = fs.existsSync(webSrcAppDir)
    ? path.join(projectRoot, 'apps', 'web', 'src')
    : fs.existsSync(webAppDir)
      ? path.join(projectRoot, 'apps', 'web')
      : null;

  if (webRoot) {
    const appDir = fs.existsSync(webSrcAppDir) ? webSrcAppDir : webAppDir;

    // Create directories
    fs.mkdirSync(path.join(webRoot, 'components', 'ui'), { recursive: true });
    fs.mkdirSync(path.join(webRoot, 'lib'), { recursive: true });

    // Global components
    console.log('🌐 Creating global components...');
    fs.writeFileSync(
      path.join(webRoot, 'components', 'global-initializer.tsx'),
      readTemplate('global-initializer.tsx'),
    );
    fs.writeFileSync(
      path.join(webRoot, 'components', 'global-loader.tsx'),
      readTemplate('global-loader.tsx'),
    );

    // lib/utils.ts
    console.log('🔧 Creating lib/utils.ts...');
    fs.writeFileSync(
      path.join(webRoot, 'lib', 'utils.ts'),
      readTemplate('lib-utils.ts'),
    );

    // Shadcn UI components
    console.log('🎨 Creating shadcn UI components...');
    fs.writeFileSync(
      path.join(webRoot, 'components', 'ui', 'button.tsx'),
      readTemplate('ui-button.tsx'),
    );
    fs.writeFileSync(
      path.join(webRoot, 'components', 'ui', 'card.tsx'),
      readTemplate('ui-card.tsx'),
    );
    fs.writeFileSync(
      path.join(webRoot, 'components', 'ui', 'input.tsx'),
      readTemplate('ui-input.tsx'),
    );
    fs.writeFileSync(
      path.join(webRoot, 'components', 'ui', 'label.tsx'),
      readTemplate('ui-label.tsx'),
    );

    // Replace globals.css with shadcn theme
    console.log('🎨 Setting up shadcn globals.css...');
    const globalsCssPath = path.join(appDir, 'globals.css');
    fs.writeFileSync(globalsCssPath, readTemplate('globals.css'));

    // Update layout.tsx with GlobalInitializer, GlobalLoader, and loader-portal
    console.log('📐 Updating layout.tsx with global components...');
    const layoutPath = path.join(appDir, 'layout.tsx');
    if (fs.existsSync(layoutPath)) {
      try {
        let layoutContent = fs.readFileSync(layoutPath, 'utf8');

        // Add imports after existing imports
        const globalImports = `import GlobalInitializer from '#/components/global-initializer';\nimport GlobalLoader from '#/components/global-loader';`;
        // Insert after the last import statement
        const lastImportIndex = layoutContent.lastIndexOf('import ');
        const lineEnd = layoutContent.indexOf('\n', lastImportIndex);
        layoutContent =
          layoutContent.slice(0, lineEnd + 1) +
          globalImports +
          '\n' +
          layoutContent.slice(lineEnd + 1);

        // Add loader-portal div and global components inside <body>
        layoutContent = layoutContent.replace(
          /(<body[^>]*>)/,
          `$1\n        <div id="loader-portal" />\n        <GlobalInitializer />\n        <GlobalLoader />`,
        );

        fs.writeFileSync(layoutPath, layoutContent);
      } catch (error) {
        console.warn('Warning: Could not update layout.tsx:', error);
      }
    }

    // Replace postcss.config.mjs with @tailwindcss/postcss
    const postcssPath = path.join(
      projectRoot,
      'apps',
      'web',
      'postcss.config.mjs',
    );
    if (fs.existsSync(postcssPath)) {
      fs.writeFileSync(
        postcssPath,
        `const config = {\n  plugins: {\n    '@tailwindcss/postcss': {},\n  },\n};\n\nexport default config;\n`,
      );
    }

    // Create the API proxy route, and the WebSocket ticket route the proxy
    // leaves to its own route
    console.log('🔀 Creating API proxy routes...');
    const coreApiDir = path.join(appDir, 'api', 'core');
    const proxyDir = path.join(coreApiDir, '[...path]');
    const ticketDir = path.join(
      coreApiDir,
      'ws',
      'ticket',
      '[entityType]',
      '[entityId]',
    );
    fs.mkdirSync(proxyDir, { recursive: true });
    fs.mkdirSync(ticketDir, { recursive: true });
    fs.writeFileSync(
      path.join(proxyDir, 'route.ts'),
      readTemplate('proxy-route.ts'),
    );
    fs.writeFileSync(
      path.join(ticketDir, 'route.ts'),
      readTemplate('ws-ticket-route.ts'),
    );
    apiRoutes = {
      proxy: path.relative(projectRoot, path.join(proxyDir, 'route.ts')),
      ticket: path.relative(projectRoot, path.join(ticketDir, 'route.ts')),
    };
  }

  // Step 16: Update apps/web tsconfig.json with monorise path alias
  console.log('⚙️  Updating apps/web tsconfig.json...');
  const webTsconfigPath = path.join(
    projectRoot,
    'apps',
    'web',
    'tsconfig.json',
  );
  if (fs.existsSync(webTsconfigPath)) {
    try {
      const webTsconfigContent = fs.readFileSync(webTsconfigPath, 'utf8');
      const webTsconfig = JSON.parse(webTsconfigContent);

      if (!webTsconfig.compilerOptions) {
        webTsconfig.compilerOptions = {};
      }
      if (!webTsconfig.compilerOptions.paths) {
        webTsconfig.compilerOptions.paths = {};
      }

      // Add path aliases
      webTsconfig.compilerOptions.paths['#/shared/*'] = ['../../shared/*'];
      webTsconfig.compilerOptions.paths['#/monorise/*'] = ['../../.monorise/*'];
      // Exact-match alias so `import { Entity } from '#/monorise'` resolves to
      // the generated config.ts. Not index.ts: Vite 8 (Rolldown) names a chunk
      // whose module is index.ts after its folder, emitting `.monorise-*.js`,
      // which static servers that skip dot-files answer with 404.
      webTsconfig.compilerOptions.paths['#/monorise'] = [
        '../../.monorise/config',
      ];
      const hasSrcDir = fs.existsSync(
        path.join(projectRoot, 'apps', 'web', 'src'),
      );
      webTsconfig.compilerOptions.paths['#/*'] = [
        hasSrcDir ? './src/*' : './*',
      ];

      fs.writeFileSync(webTsconfigPath, JSON.stringify(webTsconfig, null, 2));
    } catch (error) {
      console.warn('Warning: Could not update apps/web tsconfig.json:', error);
    }
  }

  // Step 16: Run initial monorise build to generate .monorise files
  console.log('\n🔨 Running initial Monorise build...');
  try {
    execCommand('npx monorise build', projectRoot);
  } catch (error) {
    console.warn(
      'Warning: Initial monorise build failed. You can run it manually later.',
    );
  }

  console.log('\n' + '='.repeat(60));
  console.log('✅ Monorise project created successfully!');
  console.log('='.repeat(60));
  console.log(`\n📁 Project structure:`);
  console.log(`  ${projectName}/`);
  console.log(`  ├── apps/web/           # Next.js frontend`);
  console.log(`  ├── services/core/      # Backend routes (Hono)`);
  console.log(`  ├── monorise/configs/   # Entity definitions (User, Team)`);
  console.log(`  ├── monorise/mutuals/   # Shared mutual relationship configs`);
  console.log(`  └── .monorise/          # Generated files`);
  console.log(`\n📂 Where to start coding:`);
  console.log(`  • Edit your data model → monorise/configs/user.ts`);
  console.log(`    (Add fields like phone, role, status to the User entity)`);
  console.log(
    `  • Build your UI → ${pagePath ? path.relative(projectRoot, pagePath) : 'apps/web/app/page.tsx'}`,
  );
  console.log(`    (React components using useEntities and createEntity)`);
  console.log(`  • Add backend logic → services/core/routes.ts`);
  console.log(`    (Custom API endpoints with Hono)`);
  console.log(
    `  • See the User <-> Team relationship → monorise/mutuals/team-membership.ts`,
  );
  console.log(`    (the link between them, used by both entity configs)`);
  console.log(`\n🚀 Next steps:`);
  console.log(`  cd ${projectName}`);
  console.log(`  npx sst dev`);
  console.log(`\n🔒 Before real users sign in:`);
  if (apiRoutes) {
    console.log(
      `  • The generated API routes don't check who is asking. Add your sign-in to both:`,
    );
    console.log(
      `      Requests → ${apiRoutes.proxy} (https://monorise.dev/proxy)`,
    );
    console.log(`      Live updates → ${apiRoutes.ticket}`);
  }
  console.log(`  • Set your own API keys: https://monorise.dev/api-keys`);
  console.log('\n📚 Documentation: https://monorise.dev');
  console.log('');
}

async function runDevCommand(
  { configDir, apiKeysFile, importedFiles }: GeneratedFrom,
  rootPath?: string,
) {
  console.log(MONORISE_LOGO);
  console.log(
    `Watching for changes in ${apiKeysFile ? `${configDir} and ${apiKeysFile}` : configDir}...`,
  );
  const watched = apiKeysFile ? [configDir, apiKeysFile] : configDir;
  const watcher = chokidar.watch(watched, {
    ignored: (watchedPath: string) => {
      const fileName = path.basename(watchedPath);
      return (
        fileName === 'index.ts' || // Old name, still ignore in case it exists
        fileName === 'config.ts' || // Generated config file
        fileName === 'processors.ts' || // Generated processors file
        fileName === 'app.ts' || // Generated app file
        fileName.startsWith('.') ||
        watchedPath.endsWith('.js') ||
        watchedPath.endsWith('.jsx') ||
        watchedPath.endsWith('.d.ts')
      );
    },
    persistent: true,
    ignoreInitial: true,
  });

  // The project files the configs import from outside configDir, such as
  // shared mutual configs and monorise.config.ts: an edit to one regenerates
  // too. Never the generated .monorise files, which each generation rewrites.
  const watchImports = (files: string[]) => {
    const outside = files.filter(
      (file) =>
        path.relative(configDir, file).startsWith('..') &&
        !file.split(path.sep).includes('.monorise'),
    );
    if (outside.length) watcher.add(outside);
  };
  watchImports(importedFiles);

  const regenerate = async (filePath: string, what: string) => {
    console.log(`File ${filePath} has been ${what}. Regenerating...`);
    try {
      watchImports((await generateFiles(rootPath)).importedFiles);
    } catch (err) {
      console.error('Regeneration failed:', err);
    }
  };
  watcher.on('add', (filePath) => regenerate(filePath, 'added'));
  watcher.on('change', (filePath) => regenerate(filePath, 'changed'));
  watcher.on('unlink', (filePath) => regenerate(filePath, 'removed'));

  process.on('SIGINT', () => {
    console.log('Monorise dev terminated. Closing watcher and sst dev...');
    watcher.close();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    console.log('Monorise dev terminated. Closing watcher and sst dev...');
    watcher.close();
    process.exit(0);
  });
}

async function runBuildCommand(rootPath?: string) {
  console.log('Starting sst build...');
  await generateFiles(rootPath);
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];

  let rootPath: string | undefined;
  const rootFlagIndex = args.indexOf('--config-root');
  if (rootFlagIndex > -1 && args[rootFlagIndex + 1]) {
    rootPath = args[rootFlagIndex + 1];
  }

  const option = (name: string) => {
    const index = args.indexOf(name);
    if (index < 0) return undefined;
    const value = args[index + 1];
    if (!value || value.startsWith('--')) {
      throw new Error(`${name} requires a value.`);
    }
    return value;
  };

  try {
    if (command === 'dev') {
      await runDevCommand(await generateFiles(rootPath), rootPath);
    } else if (command === 'build') {
      await runBuildCommand(rootPath);
    } else if (command === 'devtool') {
      const portValue = option('--port');
      await runDevtoolCommand({
        rootPath,
        apiUrl: option('--api-url'),
        apiKey: option('--api-key'),
        stage: option('--stage'),
        port: portValue === undefined ? undefined : Number(portValue),
        open: !args.includes('--no-open'),
      });
    } else if (command === 'codemod') {
      await runCodemodCommand(
        args
          .slice(1)
          .filter(
            (arg, i, rest) =>
              arg !== '--force' &&
              ![arg, rest[i - 1]].includes('--config-root'),
          ),
        rootPath,
        { force: args.includes('--force') },
      );
    } else if (command === 'init') {
      // init is greenfield-only — it always creates a fresh directory named via
      // --name, never an existing path. --config-root doesn't apply here.
      await runInitCommand();
    } else {
      console.error(
        'Unknown command. Usage:\n' +
          '  monorise dev [--config-root <path>]\n' +
          '  monorise build [--config-root <path>]\n' +
          '  monorise devtool [--stage <stage>] [--api-url <url>] [--api-key <key>] [--port <port>] [--no-open] [--config-root <path>]\n' +
          '  monorise codemod [<file or directory>...] [--force]\n' +
          '  monorise init [--name <project-name>]',
      );
      process.exit(1);
    }
  } catch (err) {
    console.error('Monorise process failed:', err);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Monorise encountered an unhandled error:', err);
  process.exit(1);
});
