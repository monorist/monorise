// tsx ships these types behind its package `exports`, which this package's
// `moduleResolution: "node"` doesn't read. Only what generate.ts uses.
declare module 'tsx/esm/api' {
  type Unregister = () => Promise<void>;
  export function register(options: {
    namespace: string;
    onImport?: (url: string) => void;
  }): Unregister & {
    // biome-ignore lint/suspicious/noExplicitAny: as a native import() is typed
    import: (specifier: string, parentURL: string) => Promise<any>;
    unregister: Unregister;
  };
}
