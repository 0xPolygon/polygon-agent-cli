/// <reference types="@cloudflare/vitest-pool-workers/types" />

import type * as Main from './index.ts';

declare global {
  namespace Cloudflare {
    // Types `exports.default.fetch` from cloudflare:workers as the worker's own fetch handler.
    interface GlobalProps {
      mainModule: typeof Main;
    }
    // The bindings vitest.config.ts declares for the Workers project, typed non-optional.
    interface Env {
      AGENT_KEYS: DurableObjectNamespace;
      OAUTH_KV: KVNamespace;
      AGENT_CERT_SECRET: string;
      CREDENTIALS_KEY: string;
    }
  }
}
