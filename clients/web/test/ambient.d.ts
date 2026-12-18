declare var process: {
  readonly env: Record<string, string | undefined>;
  readonly platform: string;
  cwd(): string;
};

declare module 'node:test' {
  export interface TestContext {
    skip(message?: string): void;
  }
  export function test(
    name: string,
    fn: (t: TestContext) => void | Promise<void>,
  ): void;
}

declare module 'node:assert/strict' {
  const assert: {
    (value: unknown, message?: string | Error): asserts value;
    ok(value: unknown, message?: string | Error): asserts value;
    equal<T>(actual: unknown, expected: T, message?: string | Error): asserts actual is T;
    notEqual(actual: unknown, expected: unknown, message?: string | Error): void;
    deepEqual<T>(actual: unknown, expected: T, message?: string | Error): asserts actual is T;
    match(value: string, regExp: RegExp, message?: string | Error): void;
    throws(fn: () => unknown, error?: RegExp | Function | Object, message?: string | Error): void;
    rejects(
      block: Promise<unknown> | (() => Promise<unknown>),
      error?: RegExp | Function | Object,
      message?: string | Error,
    ): Promise<void>;
    fail(message?: string | Error): never;
  };
  export default assert;
}

declare module 'node:fs' {
  export interface Dirent {
    name: string;
    isDirectory(): boolean;
    isFile(): boolean;
  }
  export interface Stats {
    size: number;
    isFile(): boolean;
    isDirectory(): boolean;
  }
  export function existsSync(path: string): boolean;
  export function statSync(path: string): Stats;
  export function readFileSync(path: string, encoding: 'utf8'): string;
  export function readFileSync(path: string): Uint8Array;
  export function writeFileSync(path: string, data: string | Uint8Array, encoding?: 'utf8'): void;
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void;
  export function mkdtempSync(prefix: string): string;
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
  export function cpSync(src: string, dest: string, options?: { recursive?: boolean }): void;
  export function symlinkSync(target: string, path: string, type?: string): void;
  export function readdirSync(
    path: string,
    options?: { withFileTypes?: boolean },
  ): string[] | Dirent[];
}

declare module 'node:path' {
  export function dirname(p: string): string;
  export function join(...paths: string[]): string;
  export function resolve(...paths: string[]): string;
}

declare module 'node:os' {
  export function tmpdir(): string;
}

declare module 'node:url' {
  export function fileURLToPath(url: string | URL): string;
  export function pathToFileURL(path: string): URL;
}

declare module 'node:child_process' {
  export interface ExecFileSyncOptions {
    cwd?: string;
    encoding?: 'utf8';
    env?: Record<string, string | undefined>;
    shell?: boolean;
  }
  export function execFileSync(
    file: string,
    args?: readonly string[],
    options?: ExecFileSyncOptions,
  ): string;
}

declare module '*.mjs';
