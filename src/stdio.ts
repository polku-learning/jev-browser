import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { JevBrowser } from './browser.js';
import { installNodeRuntime } from './browser/node-runtime.js';
installNodeRuntime();
import { createMcpServer, type ToolProfile } from './mcp.js';
import { BrowserError, publicError } from './errors.js';
import { redactSecrets } from './redact.js';
import type { BrowserLaunchOptions } from './types.js';
import type { Capability } from './capabilities.js';

export function reportStdioError(error: unknown): void {
  process.stderr.write(`${JSON.stringify(redactSecrets(publicError(error)))}\n`);
}

export function assertNoMcpPositionals(positionals: readonly string[]): void {
  if (!positionals.length) return;
  const hint = positionals.length === 1 && positionals[0] === 'mcp'
    ? ' Omit the extra "mcp" subcommand when using jev-browser-mcp, or pass --url URL to open an initial page.'
    : positionals.length === 1
      ? ` Pass --url ${positionals[0]} to open an initial page.`
      : ' Pass --url URL to open an initial page.';
  throw new BrowserError(
    'INVALID_ARGUMENT',
    `Unexpected positional argument(s) in MCP mode: ${positionals.join(' ')}.${hint}`,
  );
}

export function startMcpStdio(options: BrowserLaunchOptions = {}, initialURL?: string, capabilities?: readonly Capability[], toolProfile?: ToolProfile, structuredContent?: boolean): void {
  let browser: Promise<JevBrowser> | undefined;
  let ownedBrowser: JevBrowser | undefined;
  let closing = false;
  const lost = new WeakSet<JevBrowser>();
  const getBrowser = async () => {
    if (closing) throw new BrowserError('CLOSED', 'This browser session is closed.');
    if (browser) {
      const current = browser, core = await current, ended = core.isClosed || lost.has(core);
      if (closing || ended && options.screenOnly)
        throw new BrowserError('CLOSED', 'This browser session is closed.');
      if (!ended) return core;
      if (browser === current) browser = undefined;
      await core.close().catch(() => undefined);
    }
    const launching = browser ??= JevBrowser.launch(options).then(async core => {
      ownedBrowser = core;
      if (closing) { await core.close(); throw new BrowserError('CLOSED', 'This browser session is closed.'); }
      core.page.context().once('close', () => { lost.add(core); });
      try { if (initialURL) await core.goto(initialURL); return core; }
      catch (error) { await core.close(); throw error; }
    });
    if (!options.screenOnly) launching.catch(() => { if (browser === launching) browser = undefined; });
    return launching;
  };
  const closeBrowser = async () => {
    closing = true;
    await ownedBrowser?.close();
    await browser?.catch(() => undefined);
  };
  const report = (error: unknown) => { reportStdioError(error); };
  const handle = serveStdio(() => {
    const server = createMcpServer(getBrowser, { screenOnly: options.screenOnly, capabilities, vision: options.vision !== undefined, toolProfile, structuredContent });
    server.server.onclose = () => { void closeBrowser().catch(report); };
    return server;
  }, { onerror: report });
  process.stdin.once('end', () => { void closeBrowser().catch(report); });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => {
    void handle.close().then(closeBrowser).catch(report);
  });
}
