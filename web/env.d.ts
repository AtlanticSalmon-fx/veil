/** package.json version, set by vite.config.ts. */
declare const __VEIL_VERSION__: string;

declare module "*.vue" {
  import type { DefineComponent } from "vue";
  const component: DefineComponent<object, object, unknown>;
  export default component;
}

/** Stylesheets imported for their side effect (main.ts); Vite bundles them. */
declare module "*.css";
