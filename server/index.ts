/**
 * CLI entry of the local service (bundled to dist-server/server.mjs).
 *
 *   node dist-server/server.mjs [--port <n>] [--host <addr>] [--allow-remote]
 *                               [--allowed-host <name>]... [--dev]
 *                               [--static <dir>] [--verbose] [--quiet]
 */
import fs from 'node:fs';
import path from 'node:path';
import { configPath, ensureConfig, effectivePort } from '../scripts/lib/paths.mjs';
import { portBusyMessage, probeAgentOffice } from '../scripts/lib/preflight.mjs';
import { defaultStaticDir, startServer, type RunningServer } from './app.ts';
import { isLoopbackBindHost, normalizeAllowedHost } from './core/security.ts';
import { SERVER_VERSION } from './version.ts';

interface CliOptions {
  port?: number;
  host?: string;
  allowRemote: boolean;
  allowedHosts: string[];
  devMode: boolean;
  verbose: boolean;
  quiet: boolean;
  staticDir?: string;
  help: boolean;
  version: boolean;
}

const HELP = `Agent Office 3D — local monitoring service

Usage: node dist-server/server.mjs [options]

Options:
  --port <n>        Port to listen on (default: config port, 4317)
  --host <addr>     Interface to bind (default: 127.0.0.1)
  --allow-remote    Allow binding to a non-loopback interface (not recommended).
                    Accepts requests addressed to loopback names or IP addresses only.
  --allowed-host <name>
                    With --allow-remote: also accept this host name (repeatable)
  --dev             Trust the Vite dev server (port 5173); set by "npm run dev"
  --static <dir>    Directory with the built UI (default: dist/)
  --verbose         Log event kinds and counts (never contents)
  --quiet           Only log errors
  -h, --help        Show this help
  -v, --version     Show the version
`;

class CliError extends Error {}

export function parseArgs(argv: string[]): CliOptions {
  const out: CliOptions = {
    allowRemote: false,
    allowedHosts: [],
    devMode: false,
    verbose: false,
    quiet: false,
    help: false,
    version: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    const eq = raw.startsWith('--') ? raw.indexOf('=') : -1;
    const flag = eq > 0 ? raw.slice(0, eq) : raw;
    const inline = eq > 0 ? raw.slice(eq + 1) : undefined;
    const value = (): string => {
      if (inline !== undefined) return inline;
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) throw new CliError(`Missing value for ${flag}`);
      i += 1;
      return next;
    };
    switch (flag) {
      case '--port': {
        const v = value();
        const n = Number(v);
        if (!/^\d+$/.test(v) || n < 1 || n > 65535) throw new CliError(`Invalid --port: ${v} (expected 1-65535)`);
        out.port = n;
        break;
      }
      case '--host':
        out.host = value();
        break;
      case '--static':
        out.staticDir = value();
        break;
      case '--allow-remote':
        out.allowRemote = true;
        break;
      case '--allowed-host': {
        const v = value();
        const name = normalizeAllowedHost(v);
        if (!name) throw new CliError(`Invalid --allowed-host: ${v}`);
        out.allowedHosts.push(name);
        break;
      }
      case '--dev':
        out.devMode = true;
        break;
      case '--verbose':
        out.verbose = true;
        break;
      case '--quiet':
        out.quiet = true;
        break;
      case '-h':
      case '--help':
        out.help = true;
        break;
      case '-v':
      case '--version':
        out.version = true;
        break;
      default:
        throw new CliError(`Unknown option: ${raw}`);
    }
  }
  return out;
}

function banner(running: RunningServer, opts: CliOptions, uiBuilt: boolean): string {
  const lines = [
    '',
    `  Agent Office 3D v${SERVER_VERSION} — local service running`,
    '',
    `  Office:  ${running.url}/#/office`,
    `  Health:  ${running.url}/api/health`,
    '',
  ];
  if (isLoopbackBindHost(running.host)) {
    lines.push('  Listening on loopback only. Nothing leaves this machine.');
  } else {
    lines.push(`  WARNING: listening on ${running.host} (--allow-remote). Other devices on your network can reach it.`);
  }
  if (!uiBuilt) lines.push('  Note: the web UI is not built yet. Run "npm run build" (or use "npm start").');
  if (opts.verbose) lines.push('  Verbose: logging event kinds and counts (never contents).');
  lines.push('  Press Ctrl+C to stop.', '');
  return lines.join('\n');
}

async function main(): Promise<void> {
  let opts: CliOptions;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`${(err as Error).message}\n\n${HELP}`);
    process.exit(2);
  }
  if (opts.help) {
    console.log(HELP);
    return;
  }
  if (opts.version) {
    console.log(SERVER_VERSION);
    return;
  }

  let cfg: { host?: string; port: number; token: string };
  try {
    cfg = ensureConfig();
  } catch (err) {
    console.error(`Could not read or create the Agent Office 3D config: ${(err as Error).message}`);
    process.exit(1);
  }

  // Container/proxy deployment (all optional, env only):
  //   AGENT_OFFICE_TOKEN          ingest token (hex, 32-128 chars) instead of config.json
  //   AGENT_OFFICE_VIEWER_USER / AGENT_OFFICE_VIEWER_PASSWORD   login for the UI and /ws
  //   AGENT_OFFICE_ALLOWED_HOSTS  comma-separated host names (implies --allow-remote)
  const envToken = process.env.AGENT_OFFICE_TOKEN?.trim();
  if (envToken) {
    if (!/^[a-f0-9]{32,128}$/.test(envToken)) {
      console.error('AGENT_OFFICE_TOKEN must be 32-128 lowercase hex characters.');
      process.exit(2);
    }
    cfg.token = envToken;
  }
  const viewerPassword = process.env.AGENT_OFFICE_VIEWER_PASSWORD ?? '';
  const viewerAuth = viewerPassword
    ? { user: process.env.AGENT_OFFICE_VIEWER_USER?.trim() || 'office', password: viewerPassword }
    : undefined;
  for (const h of (process.env.AGENT_OFFICE_ALLOWED_HOSTS ?? '').split(',')) {
    const name = normalizeAllowedHost(h);
    if (name) {
      opts.allowedHosts.push(name);
      opts.allowRemote = true;
    }
  }

  let aliases: Record<string, { name: string; role?: string }> | undefined;
  if (process.env.AGENT_OFFICE_ALIASES) {
    try {
      const raw = JSON.parse(process.env.AGENT_OFFICE_ALIASES) as Record<string, unknown>;
      aliases = {};
      for (const [folder, v] of Object.entries(raw)) {
        const o = (typeof v === 'string' ? { name: v } : v) as { name?: unknown; role?: unknown };
        if (typeof o?.name === 'string' && o.name.trim()) {
          aliases[folder] = {
            name: o.name.trim().slice(0, 40),
            role: typeof o.role === 'string' ? o.role.trim().slice(0, 60) : undefined,
          };
        }
      }
    } catch {
      console.error('AGENT_OFFICE_ALIASES is not valid JSON (ignored).');
    }
  }

  const port = opts.port ?? effectivePort(cfg);
  const host = opts.host ?? cfg.host ?? '127.0.0.1';
  const staticDir = opts.staticDir ? path.resolve(opts.staticDir) : defaultStaticDir();
  const uiBuilt = fs.existsSync(path.join(staticDir, 'index.html'));

  let running: RunningServer;
  try {
    running = await startServer({
      port,
      host,
      token: cfg.token,
      staticDir,
      quiet: opts.quiet,
      verbose: opts.verbose,
      allowRemote: opts.allowRemote,
      allowedHosts: opts.allowedHosts,
      devMode: opts.devMode,
      viewerAuth,
      aliases,
    });
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'EADDRINUSE') {
      const probe = await probeAgentOffice(`http://127.0.0.1:${port}`, 1500);
      if (probe.kind === 'agent-office') {
        console.error(`\n  Agent Office 3D is already running on port ${port}. Open http://127.0.0.1:${port}/#/office\n`);
      } else {
        const lines = portBusyMessage(port, { configFile: configPath() }).split('\n');
        console.error(`\n${lines.map((l) => `  ${l}`).join('\n')}\n`);
      }
    } else if (e.code === 'EACCES') {
      console.error(`\n  Permission denied while binding to ${host}:${port}. Try another port with --port <n>.\n`);
    } else {
      console.error(`\n  Could not start Agent Office 3D: ${e.message}\n`);
    }
    process.exit(1);
  }

  if (!opts.quiet) console.log(banner(running, opts, uiBuilt));

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) {
      process.exit(130);
    }
    stopping = true;
    if (!opts.quiet) console.log(`\n  ${signal} received — stopping Agent Office 3D...`);
    const force = setTimeout(() => process.exit(0), 3000);
    force.unref();
    running.close().then(
      () => process.exit(0),
      () => process.exit(0),
    );
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  if (process.platform === 'win32') process.on('SIGBREAK', () => shutdown('SIGBREAK'));
}

void main();
