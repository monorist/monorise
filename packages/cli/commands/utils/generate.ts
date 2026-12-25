import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';
import {
  writeAnalyticsManifest,
  type AnalyticsConfig,
} from './analytics-manifest';
import {
  apiKeyPoliciesHandleParts,
  apiKeysFile,
  resolveApiKeysPath,
  routePermissionDeclarations,
  validateApiKeyPoliciesFile,
} from './api-key-policies';
import { apiKeyTypeDeclarations } from './api-key-types';
import { listConfigFiles } from './config-files';
import { detectCombinedPackage } from './detect-package';
import {
  searchDefaultsDeclaration,
  writeSearchManifest,
} from './search-manifest';

// The one generator for monorise's .monorise files: the shipped CLI
// (cli.ts) and the commands use it, so a check or a generated type can't
// exist in one and not the other.

let generation = 0;

/**
 * Loads modules for one generation in a tsx namespace of its own, so the
 * configs, and everything they import, are read as they are now. Node caches
 * an ES module for the life of the process, and `monorise dev` regenerates in
 * one long-lived process. Records the project files loaded (not
 * node_modules), which `monorise dev` watches.
 */
export type ConfigLoader = {
  // Typed as a native import(): what a config exports is checked at runtime.
  load: (file: string) => ReturnType<ReturnType<typeof register>['import']>;
  imported: Set<string>;
  done: () => Promise<void>;
};

export function freshConfigLoader(): ConfigLoader {
  const imported = new Set<string>();
  const scope = register({
    namespace: `monorise-generate-${process.pid}-${++generation}`,
    onImport: (url) => {
      if (!url.startsWith('file:')) return;
      const file = fileURLToPath(url);
      if (!file.split(path.sep).includes('node_modules')) imported.add(file);
    },
  });
  return {
    load: (file) => scope.import(pathToFileURL(file).href, import.meta.url),
    imported,
    done: () => scope.unregister(),
  };
}

function kebabToCamel(str: string): string {
  return str.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
}

function kebabToPascal(kebab: string): string {
  return kebab
    .split('-')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join('');
}

export async function generateConfigFile(
  configDir: string,
  monoriseOutputDir: string,
  projectRoot: string = process.cwd(),
  // the `search` settings of monorise.config.ts
  searchDefaults?: unknown,
  // generateFiles passes its own, to load monorise.config.ts in the same one
  loader?: ConfigLoader,
): Promise<string> {
  const ownLoader = loader ? undefined : freshConfigLoader();
  try {
    return await writeConfigFile(
      configDir,
      monoriseOutputDir,
      projectRoot,
      searchDefaults,
      (loader ?? ownLoader) as ConfigLoader,
    );
  } finally {
    await ownLoader?.done();
  }
}

async function writeConfigFile(
  configDir: string,
  monoriseOutputDir: string,
  projectRoot: string,
  searchDefaults: unknown,
  loader: ConfigLoader,
): Promise<string> {
  const configOutputPath = path.join(monoriseOutputDir, 'config.ts');
  const initialConfigContent = `
export enum Entity {}
export default {};
`;
  fs.writeFileSync(configOutputPath, initialConfigContent);
  fs.writeFileSync(
    path.join(monoriseOutputDir, 'index.ts'),
    `export * from './config';\nexport { default } from './config';\n`,
  );

  const files = listConfigFiles(
    configDir,
    (file) => file.endsWith('.ts') && file !== 'index.ts',
  );

  // entity name → the file that defines it
  const names = new Map<string, string>();
  const nameRegex = /^[a-z]+(-[a-z]+)*$/;
  const imports: string[] = [];

  const enumEntries: string[] = [];
  const typeEntries: string[] = [];
  const schemaMapEntries: string[] = [];
  const configEntries: string[] = [];
  const schemaEntries: string[] = [];
  const allowedEntityEntries: string[] = [];
  const entityWithEmailAuthEntries: string[] = [];
  const analyticsConfigs: AnalyticsConfig[] = [];
  const apiKeyTypeEntities: Parameters<typeof apiKeyTypeDeclarations>[0] = [];
  const searchConfigs: { name: string; search?: unknown }[] = [];

  // Map of normalized pair key → first seen mutualRef for duplicate detection
  const seenMutualPairs = new Map<
    string,
    { mutualRef: any; file: string; fieldKey: string }
  >();

  const relativePathToConfigDir = path.relative(monoriseOutputDir, configDir);
  const importPathPrefix = relativePathToConfigDir
    ? `${relativePathToConfigDir}/`
    : './';

  for (const file of files) {
    const fullPath = path.join(configDir, file);
    const module = await loader.load(fullPath);
    const config = module.default;

    if (typeof config?.name !== 'string') {
      throw new Error(
        `${file} must default export an entity config. Every .ts file in configDir and its subdirectories, except index.ts, is loaded as one, so keep shared modules outside configDir.`,
      );
    }

    if (!nameRegex.test(config.name)) {
      throw new Error(
        `Invalid name format: ${config.name} in ${file}. Must be kebab-case.`,
      );
    }

    const firstFile = names.get(config.name);
    if (firstFile) {
      throw new Error(
        `Duplicate name found: ${config.name} in ${file} and ${firstFile}`,
      );
    }
    names.set(config.name, file);
    analyticsConfigs.push(config as AnalyticsConfig);
    searchConfigs.push(config);

    // Named after the entity rather than the file: entity names are unique,
    // but files in different subdirectories can share a name. The suffix keeps
    // a name like `class`, `new` or `config` from producing a reserved word,
    // or a name this file already declares.
    const variableName = `${kebabToCamel(config.name)}Config`;
    imports.push(
      `import ${variableName} from '${importPathPrefix}${file.replace(/\.ts$/, '')}';`,
    );

    const enumKey = config.name.toUpperCase().replace(/-/g, '_');
    enumEntries.push(`${enumKey} = '${config.name}'`);
    typeEntries.push(
      `export type ${kebabToPascal(config.name)}Type = z.infer<(typeof ${variableName})['finalSchema']>;`,
    );
    schemaMapEntries.push(
      `[Entity.${enumKey}]: ${kebabToPascal(config.name)}Type;`,
    );

    configEntries.push(`[Entity.${enumKey}]: ${variableName},`);
    schemaEntries.push(`[Entity.${enumKey}]: ${variableName}.finalSchema,`);

    allowedEntityEntries.push(`Entity.${enumKey}`);
    apiKeyTypeEntities.push({ name: config.name, enumKey, config });

    if (config.authMethod?.email) {
      entityWithEmailAuthEntries.push(`Entity.${enumKey}`);
    }

    // Check each mutual config, and the pairs they're wired for
    if (config.mutual?.mutualFields) {
      for (const [fieldKey, fieldConfig] of Object.entries(
        config.mutual.mutualFields,
      ) as [string, any][]) {
        // Entered whenever there's something to validate: either a `mutualDataSchema` (the
        // common case) or an `asEntity` (which — when the config was actually built through
        // createMutualConfig — always implies a derived `mutualDataSchema` too, but a hand-rolled
        // config bypassing the factory could set `asEntity` alone). Gating on `mutualDataSchema`
        // alone (as before) let exactly that hand-rolled shape — `asEntity` set,
        // `mutualDataSchema` entirely omitted — skip this whole block silently, with no
        // build-time error. The check immediately below closes that gap.
        if (
          fieldConfig.mutual?.mutualDataSchema ||
          fieldConfig.mutual?.asEntity
        ) {
          const targetName = fieldConfig.entityType as string;

          // A hand-rolled `MutualConfig` object (bypassing `createMutualConfig`) can set
          // `asEntity` while leaving `mutualDataSchema` out entirely — not merely mismatched,
          // just absent. `createMutualConfig` itself always derives and populates
          // `mutualDataSchema` from `asEntity.finalSchema` when `asEntity` is set, so a config
          // reaching here with `asEntity` but no `mutualDataSchema` could only have been built by
          // hand. Every check below assumes `mutualDataSchema` exists, so this must fire before
          // any of them run.
          if (
            fieldConfig.mutual.asEntity &&
            !fieldConfig.mutual.mutualDataSchema
          ) {
            throw new Error(
              `Mutual config has 'asEntity' set but 'mutualDataSchema' is missing in ${file} ` +
                `(field: ${fieldKey}): when built through createMutualConfig, mutualDataSchema is ` +
                `always derived automatically from asEntity.finalSchema. This config was built by ` +
                `hand, bypassing that factory — use createMutualConfig instead of constructing the ` +
                `MutualConfig object directly.`,
            );
          }

          // `asEntity` and an independently-authored `mutualDataSchema` are mutually
          // exclusive (createMutualConfig derives mutualDataSchema from asEntity.finalSchema
          // when asEntity is set — see packages/base/utils). createMutualConfig itself already
          // guards this at config-definition time, but that guard only fires when the config
          // was actually built through the factory — a hand-rolled config object satisfying
          // the MutualConfig shape without calling createMutualConfig would bypass it, so this
          // build-time check catches that case too, with file/field context the factory's own
          // error can't provide (a shared mutual config doesn't know which entity file/field
          // imported it). Detected by reference: a factory-built config's mutualDataSchema IS
          // asEntity.finalSchema (same object) whenever asEntity is set — a mismatch means an
          // independent mutualDataSchema also exists.
          if (
            fieldConfig.mutual.asEntity &&
            fieldConfig.mutual.mutualDataSchema !==
              fieldConfig.mutual.asEntity.finalSchema
          ) {
            throw new Error(
              `Mutual config has both 'asEntity' and an independently-authored 'mutualDataSchema' ` +
                `in ${file} (field: ${fieldKey}): when 'asEntity' is set, mutualDataSchema is derived ` +
                `automatically from asEntity.finalSchema — remove one of them.`,
            );
          }

          // Validate declared entities match how the mutual is actually wired,
          // so the two can't silently drift apart.
          const declaredEntities = fieldConfig.mutual.entities as
            | [string, string]
            | undefined;
          if (
            declaredEntities &&
            [...declaredEntities].sort().join('::') !==
              [config.name, targetName].sort().join('::')
          ) {
            throw new Error(
              `Mutual config entities mismatch in ${file} (field: ${fieldKey}): ` +
                `declared entities [${declaredEntities.join(', ')}] but wired as [${config.name}, ${targetName}].`,
            );
          }

          // Duplicate detection: normalize pair alphabetically
          const pairKey = [config.name, targetName].sort().join('::');
          const existing = seenMutualPairs.get(pairKey);
          if (existing && existing.mutualRef !== fieldConfig.mutual) {
            throw new Error(
              `Conflicting mutual configs for entity pair [${config.name}, ${targetName}]: ` +
                `found in ${file} (field: ${fieldKey}) and ${existing.file} (field: ${existing.fieldKey}). ` +
                `Use the same createMutualConfig instance for both sides.`,
            );
          }
          seenMutualPairs.set(pairKey, {
            mutualRef: fieldConfig.mutual,
            file,
            fieldKey,
          });
        }
      }
    }
  }

  // Detect whether the consumer uses the combined 'monorise' package or scoped '@monorise/*' packages
  const usesCombinedPackage = detectCombinedPackage(projectRoot);

  // Build module augmentation block
  const augmentationBlock = (moduleName: string) => `
declare module '${moduleName}' {
  export enum Entity {
    ${enumEntries.join(',\n    ')}
  }

  ${typeEntries.join('\n  ')}

  export interface EntitySchemaMap {
    ${schemaMapEntries.join('\n    ')}
  }
${apiKeyTypeDeclarations(apiKeyTypeEntities)}
}`;

  // Augment the correct module based on which package is installed
  const moduleAugmentations = usesCombinedPackage
    ? augmentationBlock('monorise/base')
    : augmentationBlock('@monorise/base');

  const configOutputContent = `
import type { z } from 'zod';
${imports.join('\n')}

export enum Entity {
  ${enumEntries.join(',\n  ')}
}

${typeEntries.join('\n')}

export interface EntitySchemaMap {
  ${schemaMapEntries.join('\n  ')}
}

const EntityConfig = {
  ${configEntries.join('\n  ')}
};

const FormSchema = {
  ${schemaEntries.join('\n  ')}
};

const AllowedEntityTypes = [
  ${allowedEntityEntries.join(',\n  ')}
];

const EmailAuthEnabledEntities: Entity[] = [${entityWithEmailAuthEntries.join(', ')}];

${searchDefaultsDeclaration(searchDefaults)}

export {
  EntityConfig,
  FormSchema,
  AllowedEntityTypes,
  EmailAuthEnabledEntities,
  SearchDefaults,
};

const config = {
  EntityConfig,
  FormSchema,
  AllowedEntityTypes,
  EmailAuthEnabledEntities,
  SearchDefaults,
};

export default config;
${moduleAugmentations}
`;

  fs.writeFileSync(configOutputPath, configOutputContent);
  writeAnalyticsManifest(monoriseOutputDir, analyticsConfigs);
  await writeSearchManifest(
    monoriseOutputDir,
    projectRoot,
    searchConfigs,
    searchDefaults,
  );
  console.log('Successfully generated config.ts!');

  // Also generate index.ts re-exporting everything from config.ts, so consumers
  // can import from '#/monorise' directly instead of '#/monorise/config'.
  // config.ts keeps being generated for backward compatibility.
  const indexOutputPath = path.join(monoriseOutputDir, 'index.ts');
  fs.writeFileSync(
    indexOutputPath,
    `export * from './config';\nexport { default } from './config';\n`,
  );
  console.log('Successfully generated index.ts!');

  return configOutputPath;
}

export async function generateHandleFile(
  monoriseConfig: { customRoutes?: string; configDir: string },
  projectRoot: string,
  monoriseOutputDir: string,
  apiKeysPath?: string,
): Promise<string> {
  const handleOutputPath = path.join(monoriseOutputDir, 'handle.ts');
  const customRoutesPath = monoriseConfig.customRoutes;

  let routesImportLine = '';
  let appHandlerPayload = '{}'; // Default to an empty object for appHandler if no custom routes

  if (customRoutesPath) {
    const absoluteCustomRoutesPath = path.resolve(
      projectRoot,
      customRoutesPath,
    );

    if (
      !fs.existsSync(absoluteCustomRoutesPath) &&
      !fs.existsSync(`${absoluteCustomRoutesPath}.ts`) &&
      !fs.existsSync(`${absoluteCustomRoutesPath}.js`)
    ) {
      throw new Error(
        `Custom routes file not found: '${absoluteCustomRoutesPath}'. Please ensure 'customRoutes' in monorise.config.ts points to a valid file.`,
      );
    }

    let relativePathToRoutes = path.relative(
      monoriseOutputDir,
      absoluteCustomRoutesPath,
    );
    relativePathToRoutes = relativePathToRoutes.replace(
      /\.(ts|js|mjs|cjs)$/,
      '',
    );

    // If custom routes are provided, include the import statement and pass 'routes' to appHandler
    routesImportLine = `import routes from '${relativePathToRoutes}';`;
    appHandlerPayload = '{ routes }';
  }
  // If customRoutesPath is not provided, routesImportLine remains empty and appHandlerPayload remains `{}`

  // Detect whether the consumer uses the combined 'monorise' package or scoped '@monorise/*' packages
  const usesCombinedPackage = detectCombinedPackage(projectRoot);
  const coreImportPath = usesCombinedPackage
    ? 'monorise/core'
    : '@monorise/core';
  const apiKeyPolicies = apiKeyPoliciesHandleParts(
    monoriseOutputDir,
    apiKeysPath,
  );

  const combinedContent = `
import CoreFactory, { analyticsMaterializationProcessor, analyticsModelProcessor, analyticsQueryHandler as createAnalyticsQueryHandler, analyticsViewProcessor } from '${coreImportPath}';
import config from './config';
import analyticsManifest from './analytics-manifest.json';
${routesImportLine ? `${routesImportLine}\n` : ''}${apiKeyPolicies.importLine ? `${apiKeyPolicies.importLine}\n` : ''}const coreFactory = new CoreFactory(${apiKeyPolicies.coreFactoryArg});

export const replicationHandler = coreFactory.replicationProcessor;
export const searchReindexHandler = coreFactory.searchReindexProcessor;
export const analyticsHandler = coreFactory.analyticsProcessor;
export const analyticsBackfillHandler = coreFactory.analyticsBackfillProcessor;
export const analyticsMaterializationHandler = analyticsMaterializationProcessor(analyticsManifest);
export const analyticsQueryHandler = createAnalyticsQueryHandler();
export const analyticsModelHandler = analyticsModelProcessor;
export const analyticsViewHandler = analyticsViewProcessor;
export const mutualHandler = coreFactory.mutualProcessor;
export const tagHandler = coreFactory.tagProcessor;
export const treeHandler = coreFactory.prejoinProcessor;
export const appHandler = coreFactory.appHandler(${appHandlerPayload});

// WebSocket handlers (wrapped with DependencyContainer for SST to resolve)
export const wsConnect = coreFactory.wsConnect;
export const wsDisconnect = coreFactory.wsDisconnect;
export const wsDefault = coreFactory.wsDefault;
export const wsBroadcast = coreFactory.wsBroadcast;
`;
  fs.writeFileSync(handleOutputPath, combinedContent);
  console.log('Successfully generated handle.ts!');

  generateFunctionEntries(
    monoriseOutputDir,
    usesCombinedPackage ? 'monorise/core' : '@monorise/core',
    customRoutesPath && path.resolve(projectRoot, customRoutesPath),
    apiKeysPath,
  );

  return handleOutputPath;
}

/**
 * One entry file per function in `.monorise/handlers/`, each importing only
 * its own Core entry, so a function's bundle carries only what it runs (the
 * analytics SDK clients only in analytics functions, the app's routes only
 * in the app's). MonoriseCore points each function here. handle.ts still
 * exports every handler, for anything that points at it.
 */
export function generateFunctionEntries(
  monoriseOutputDir: string,
  coreImportPath: string,
  customRoutesPath: string | undefined,
  apiKeysPath: string | undefined,
): string[] {
  const handlersDir = path.join(monoriseOutputDir, 'handlers');
  fs.mkdirSync(handlersDir, { recursive: true });

  const policies = apiKeyPoliciesHandleParts(handlersDir, apiKeysPath);
  const configImports = [
    "import config from '../config';",
    policies.importLine,
  ].filter(Boolean);
  const routesImport = customRoutesPath
    ? `import routes from '${relativeImport(handlersDir, customRoutesPath)}';`
    : '';

  // file name: [Core entry, export, the handler it builds, extra imports]
  const entries: Record<string, [string, string, string, string[]]> = {
    app: [
      'app',
      'createAppHandler',
      `createAppHandler(${policies.coreFactoryArg}${routesImport ? ', { routes }' : ''})`,
      [...configImports, routesImport].filter(Boolean),
    ],
    mutual: [
      'mutual',
      'createMutualHandler',
      `createMutualHandler(${policies.coreFactoryArg})`,
      configImports,
    ],
    tag: [
      'tag',
      'createTagHandler',
      `createTagHandler(${policies.coreFactoryArg})`,
      configImports,
    ],
    tree: [
      'tree',
      'createTreeHandler',
      `createTreeHandler(${policies.coreFactoryArg})`,
      configImports,
    ],
    replication: [
      'replication',
      'createReplicationHandler',
      `createReplicationHandler(${policies.coreFactoryArg})`,
      configImports,
    ],
    'search-reindex': [
      'search-reindex',
      'createSearchReindexHandler',
      `createSearchReindexHandler(${policies.coreFactoryArg})`,
      configImports,
    ],
    'ws-connect': [
      'websocket',
      'createWsConnect',
      `createWsConnect(${policies.coreFactoryArg})`,
      configImports,
    ],
    'ws-disconnect': [
      'websocket',
      'createWsDisconnect',
      `createWsDisconnect(${policies.coreFactoryArg})`,
      configImports,
    ],
    'ws-default': [
      'websocket',
      'createWsDefault',
      `createWsDefault(${policies.coreFactoryArg})`,
      configImports,
    ],
    'ws-broadcast': [
      'websocket',
      'createWsBroadcast',
      `createWsBroadcast(${policies.coreFactoryArg})`,
      configImports,
    ],
    analytics: [
      'analytics',
      'createAnalyticsHandler',
      `createAnalyticsHandler(${policies.coreFactoryArg})`,
      configImports,
    ],
    'analytics-backfill': [
      'analytics-backfill',
      'createAnalyticsBackfillHandler',
      `createAnalyticsBackfillHandler(${policies.coreFactoryArg})`,
      configImports,
    ],
    'analytics-materialization': [
      'analytics-materialization',
      'createAnalyticsMaterializationHandler',
      'createAnalyticsMaterializationHandler(analyticsManifest)',
      ["import analyticsManifest from '../analytics-manifest.json';"],
    ],
    'analytics-query': [
      'analytics-query',
      'createAnalyticsQueryHandler',
      'createAnalyticsQueryHandler()',
      [],
    ],
    'analytics-model': [
      'analytics-model',
      'analyticsModelHandler',
      'analyticsModelHandler',
      [],
    ],
    'analytics-view': [
      'analytics-view',
      'analyticsViewHandler',
      'analyticsViewHandler',
      [],
    ],
  };

  const written: string[] = [];
  for (const [file, [entry, name, build, imports]] of Object.entries(entries)) {
    const outputPath = path.join(handlersDir, `${file}.ts`);
    fs.writeFileSync(
      outputPath,
      [
        '// Generated by monorise. Do not edit.',
        `import { ${name} } from '${coreImportPath}/handlers/${entry}';`,
        ...imports,
        '',
        `export const handler = ${build};`,
        '',
      ].join('\n'),
    );
    written.push(outputPath);
  }
  return written;
}

// A relative import path from one folder to a file, without its extension.
function relativeImport(fromDir: string, file: string): string {
  const relative = path
    .relative(fromDir, file)
    .replace(/\.(ts|js|mjs|cjs)$/, '');
  return relative.startsWith('.') ? relative : `./${relative}`;
}

// What `monorise dev` watches: the entity configs, the policy file, which
// lives outside them, and the project files the configs import.
export type GeneratedFrom = {
  configDir: string;
  apiKeysFile?: string;
  importedFiles: string[];
};

export async function generateFiles(rootPath?: string): Promise<GeneratedFrom> {
  const loader = freshConfigLoader();
  try {
    return await generate(loader, rootPath);
  } finally {
    await loader.done();
  }
}

async function generate(
  loader: ConfigLoader,
  rootPath?: string,
): Promise<GeneratedFrom> {
  const baseDir = rootPath ? path.resolve(rootPath) : process.cwd();
  const configFilePathTS = path.join(baseDir, 'monorise.config.ts');
  const configFilePathJS = path.join(baseDir, 'monorise.config.js');

  let configFilePath: string;
  if (fs.existsSync(configFilePathTS)) {
    configFilePath = configFilePathTS;
  } else if (fs.existsSync(configFilePathJS)) {
    configFilePath = configFilePathJS;
  } else {
    throw new Error(
      'Neither monorise.config.ts nor monorise.config.js found in the root of the project.',
    );
  }

  const projectRoot = path.dirname(configFilePath);
  const monoriseConfigModule = await loader.load(configFilePath);
  const monoriseConfig = monoriseConfigModule.default;

  const configDir = path.resolve(projectRoot, monoriseConfig.configDir);
  const monoriseOutputDir = path.join(projectRoot, '.monorise');

  fs.mkdirSync(monoriseOutputDir, { recursive: true });

  // Resolved first, so a misplaced policy file fails before it is loaded as
  // an entity config.
  const apiKeysPath = resolveApiKeysPath(
    projectRoot,
    monoriseConfig.apiKeys,
    configDir,
  );
  const configOutputPath = await generateConfigFile(
    configDir,
    monoriseOutputDir,
    projectRoot,
    monoriseConfig.search,
    loader,
  );
  if (apiKeysPath) {
    const policies = await validateApiKeyPoliciesFile(
      apiKeysPath,
      configOutputPath,
    );
    fs.appendFileSync(
      configOutputPath,
      routePermissionDeclarations(policies, [
        detectCombinedPackage(projectRoot) ? 'monorise/base' : '@monorise/base',
      ]),
    );
  }
  await generateHandleFile(
    monoriseConfig,
    projectRoot,
    monoriseOutputDir,
    apiKeysPath,
  );

  return {
    configDir,
    apiKeysFile: apiKeysPath && apiKeysFile(apiKeysPath),
    importedFiles: [...loader.imported],
  };
}

export default generateFiles;
