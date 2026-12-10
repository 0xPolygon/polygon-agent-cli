import { describe, expect, it } from 'vitest';

import {
  BROWSER_PAY_TOOLS,
  BROWSER_TOOLS,
  CARD_TOOLS,
  policyOf,
  profileForClient,
  PROFILES
} from './profiles.ts';

const LOCAL = ['http://localhost:9999/callback'];

describe('client profiles', () => {
  it('maps a configured client id to its profile', () => {
    expect(profileForClient('{"cli_muse":"muse"}', 'cli_muse', LOCAL)).toBe('muse');
  });

  it('treats an app on this machine as standard', () => {
    expect(profileForClient('{"cli_muse":"muse"}', 'cli_other', LOCAL)).toBe('standard');
    expect(profileForClient(undefined, 'cli_1', ['cursor://anysphere.cursor/callback'])).toBe(
      'standard'
    );
  });

  it('has the owner approve each spend of a hosted app it does not know', () => {
    const at = (uri: string) => profileForClient(undefined, 'cli_1', [uri]);
    expect(at('https://claude.ai/api/mcp/auth_callback')).toBe('standard');
    expect(at('https://app.example/callback')).toBe('unknown');
    // Only the real host, over https, counts as known.
    expect(at('https://claude.ai.example/cb')).toBe('unknown');
    expect(at('https://claude.ai:8443/cb')).toBe('unknown');
    expect(at('http://claude.ai/cb')).toBe('unknown');
    expect(at('not a url')).toBe('unknown');
    expect(PROFILES.unknown).toMatchObject({ movesMoney: true, ownerApproves: true });
  });

  it('ignores unknown profiles and bad config', () => {
    expect(profileForClient('{"cli_1":"admin"}', 'cli_1', LOCAL)).toBe('standard');
    expect(profileForClient('not json', 'cli_1', LOCAL)).toBe('standard');
  });

  it('gives a client that returns to ChatGPT the OpenAI profile', () => {
    expect(
      profileForClient(undefined, 'cli_1', [
        'https://chatgpt.com/connector_platform_oauth_redirect'
      ])
    ).toBe('openai');
    expect(profileForClient(undefined, 'cli_1', ['https://chat.openai.com/aip/callback'])).toBe(
      'openai'
    );
    // Only the real host counts.
    expect(profileForClient(undefined, 'cli_1', ['https://chatgpt.com.evil.test/cb'])).toBe(
      'unknown'
    );
    expect(profileForClient(undefined, 'cli_1', ['http://chatgpt.com/cb'])).toBe('unknown');
  });

  it('lets configuration name a ChatGPT client explicitly', () => {
    expect(profileForClient('{"cli_1":"muse"}', 'cli_1', ['https://chatgpt.com/cb'])).toBe('muse');
  });

  it('gives connections from before profiles the standard policy', () => {
    expect(policyOf(undefined)).toBe(PROFILES.standard);
    expect(policyOf('nope')).toBe(PROFILES.standard);
  });

  it('has the owner approve each ChatGPT spend, with bundles, and lets Muse spend like a standard client', () => {
    expect(PROFILES.openai).toMatchObject({ movesMoney: true, ownerApproves: true });
    expect(PROFILES.openai.tools).toEqual([...PROFILES.standard.tools, 'propose_bundle']);
    expect(PROFILES.muse).toEqual({
      ...PROFILES.standard,
      tools: PROFILES.standard.tools.filter(
        (t) =>
          !([...BROWSER_TOOLS, ...BROWSER_PAY_TOOLS, ...CARD_TOOLS] as readonly string[]).includes(
            t
          )
      )
    });
  });

  it('gives standard clients every tool and an allowance', () => {
    expect(PROFILES.standard).toMatchObject({ movesMoney: true, ownerApproves: false });
    expect(PROFILES.standard.tools).toEqual([
      'get_wallet',
      'get_allowance',
      'send',
      'swap_quote',
      'swap',
      'swap_status',
      'pay_service',
      'earn_vaults',
      'earn_deposit',
      'earn_withdraw',
      'polymarket_markets',
      'polymarket_account',
      'polymarket_deposit',
      'polymarket_buy',
      'polymarket_sell',
      'polymarket_cancel',
      'polymarket_redeem',
      'polymarket_withdraw',
      'get_action',
      ...BROWSER_TOOLS,
      ...BROWSER_PAY_TOOLS,
      ...CARD_TOOLS
    ]);
    expect(PROFILES.openai.tools).toEqual(expect.arrayContaining([...CARD_TOOLS]));
    expect(PROFILES.muse.tools).not.toEqual(expect.arrayContaining([...CARD_TOOLS]));
  });
});
