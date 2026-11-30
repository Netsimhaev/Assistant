import { describe, expect, it } from 'vitest';
import { AGENT_ALLOWLISTS } from '../charter/capabilities.js';
import type { AgentId } from '../domain/audit.js';
import { mappedSdkTools, sdkToolsFor, translateToolName } from './tool-names.js';

const WEB_TOOLS: Record<string, string> = {
  mcp__web__search: 'web.search',
  mcp__web__navigate: 'browser.navigate',
  mcp__web__snapshot: 'browser.snapshot',
  mcp__web__nav_click: 'browser.nav_click',
  mcp__web__screenshot: 'browser.screenshot',
  mcp__web__request_human: 'browser.request_human',
};

describe('the research tools in the SDK map', () => {
  it('maps the six web tools and nothing else new', () => {
    for (const [sdkName, internal] of Object.entries(WEB_TOOLS)) {
      expect(translateToolName(sdkName)).toEqual({ internal, via: 'mcp', pathScoped: false });
    }
    // The whole map, frozen: `Read` from before, the six research tools, and
    // nothing more. A seventh name is a deliberate act and must change this.
    expect(mappedSdkTools()).toEqual(['Read', ...Object.keys(WEB_TOOLS)].sort());
  });

  it('denies the browser tools part 1 does not expose, even under the web server prefix', () => {
    for (const name of ['mcp__web__fill', 'mcp__web__click', 'mcp__web__submit_order', 'mcp__web__', 'mcp__web__constructor']) {
      expect(translateToolName(name)).toBeNull();
    }
  });

  it("sdkToolsFor('ops.web') is exactly the six, with no shell, egress or file tool", () => {
    const tools = sdkToolsFor('ops.web');
    expect(tools).toEqual(Object.keys(WEB_TOOLS).sort());
    for (const forbidden of ['Bash', 'WebFetch', 'WebSearch', 'Read', 'Write', 'Edit']) {
      expect(tools).not.toContain(forbidden);
    }
  });

  it('no other agent is handed a web tool, and know.reader keeps Read alone', () => {
    expect(sdkToolsFor('know.reader')).toEqual(['Read']);
    for (const agent of Object.keys(AGENT_ALLOWLISTS) as AgentId[]) {
      if (agent === 'ops.web') continue;
      for (const tool of sdkToolsFor(agent)) {
        expect(tool.startsWith('mcp__web__')).toBe(false);
      }
    }
  });
});
