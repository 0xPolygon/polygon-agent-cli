/// <reference types="@cloudflare/vitest-pool-workers/types" />

import type * as Main from './relay.ts';

declare global {
  namespace Cloudflare {
    // Types `exports.default.fetch` from cloudflare:workers as the worker's own fetch handler.
    interface GlobalProps {
      mainModule: typeof Main;
    }
    interface Env {
      LOGIN_SESSION: DurableObjectNamespace;
    }
  }
}
