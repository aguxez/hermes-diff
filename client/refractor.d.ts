// refractor 3.6 ships no bundled types. highlight() returns the children
// array (not a root node), which is what react-diff-view's tokenize expects.
// `registered` is a FUNCTION (lang: string) => boolean; `register` takes a
// Prism grammar function (which arrives as `.default` on lang-module
// namespaces under Bun's ESM interop).
declare module 'refractor/core' {
  export interface HastNode {
    type: string;
    tagName?: string;
    properties?: Record<string, unknown>;
    value?: string;
    children?: HastNode[];
  }
  export function highlight(code: string, language: string): HastNode[];
  export function registered(language: string): boolean;
  export function register(grammar: unknown): void;
  export function listLanguages(): string[];
  const refractor: {
    highlight: typeof highlight;
    registered: typeof registered;
    register: typeof register;
    listLanguages: typeof listLanguages;
  };
  export default refractor;
}

declare module 'refractor/lang/*' {
  interface LanguageGrammar {
    displayName?: string;
    aliases?: string[];
    default?: unknown;
    [key: string]: unknown;
  }
  const grammar: LanguageGrammar;
  export default grammar;
}
