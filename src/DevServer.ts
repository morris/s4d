import mime from 'mime';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import * as stream from 'node:stream';
import WebSocket, { WebSocketServer } from 'ws';

export interface DevServerOptions {
  webroot: string;
  port: number;
  host?: string;
  spa?: boolean;
}

export class DevServer {
  protected webroot: string;
  protected port: number;
  protected host?: string;
  protected spa?: boolean;

  protected server: http.Server;
  protected webSocketServer: WebSocketServer;
  protected fileWatcher?: fs.FSWatcher;

  constructor(options: DevServerOptions) {
    this.webroot = options.webroot;
    this.port = options.port;
    this.host = options.host;
    this.spa = options.spa;

    this.server = http.createServer((req, res) =>
      this.handleRequest(req, res).catch((err) =>
        this.handleError(req, res, err),
      ),
    );
    this.webSocketServer = new WebSocketServer({ server: this.server });

    this.webSocketServer.on('error', () => {
      // Already handled by server, ignore.
    });
  }

  static async cli(argv: string[]) {
    for (let i = 0; i < argv.length; ++i) {
      switch (argv[i]) {
        case '-h':
        case '--help':
          console.log(this.help());

          return;
      }
    }

    let webroot: string | undefined;
    let port = 8080;
    let host = 'localhost';
    let spa = false;

    try {
      for (let i = 0; i < argv.length; ++i) {
        switch (argv[i]) {
          case '--port':
            if (i + 1 >= argv.length) {
              throw new Error('--port requires an argument');
            }

            port = parseInt(argv[++i], 10);

            if (!(port >= 0 && port <= 65535)) {
              throw new Error(`Invalid port "${port}"`);
            }

            break;
          case '--host':
            if (i + 1 >= argv.length) {
              throw new Error('--host requires an argument');
            }

            host = argv[++i];
            break;
          case '--spa':
            spa = true;
            break;
          default:
            if (webroot) {
              throw new Error(`Unexpected argument "${argv[i]}"`);
            }

            webroot = argv[i];
        }
      }

      if (!webroot) {
        throw new Error('Webroot is required');
      }
    } catch (err) {
      console.error(`Error: ${(err as Error).message}\n`);
      console.error(this.help());

      return 1;
    }

    const devServer = new DevServer({ webroot, port, host, spa });

    await devServer.start();

    console.error(`Development server started: ${devServer.getBaseURL()}`);
  }

  static help() {
    return `s4d [options] <webroot>

  --help, -h      Show this help.
  --host <host>   Set hostname. Default is "localhost".
                  Set "0.0.0.0" to expose over network.
  --port <port>   Set port. Default is 8080.
  --spa           Single-page application mode.
                  Serves /index.html for URLs that cannot be resolved to a file.

`;
  }

  async start() {
    try {
      await this.startWatching();
      await this.startServer();
    } catch (err) {
      await this.close().catch(() => {});

      throw err;
    }
  }

  async startServer() {
    return new Promise<void>((resolve, reject) => {
      this.server.on('listening', () => {
        const address = this.server.address();

        if (address && typeof address === 'object') {
          this.port = address.port;
          resolve();
        } else {
          reject(new Error(`Unexpected server address: ${address}`));
        }
      });

      this.server.once('error', reject);

      this.server.listen(this.port, this.host);
    });
  }

  getBaseURL() {
    let hostname = this.host || 'localhost';

    if (hostname === '0.0.0.0' || hostname === '::') {
      hostname = 'localhost';
    } else if (hostname.includes(':')) {
      hostname = `[${hostname}]`;
    }

    return `http://${hostname}:${this.port}`;
  }

  async handleRequest(req: http.IncomingMessage, res: http.ServerResponse) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('content-type', 'text/plain');
      res.setHeader('allow', 'GET, HEAD');
      res.writeHead(405);
      res.end('Method not allowed');

      return;
    }

    let pathname: string;

    try {
      pathname = decodeURIComponent(
        new URL(req.url ?? '/', 'http://localhost').pathname,
      );
    } catch {
      res.setHeader('content-type', 'text/plain');
      res.writeHead(400);
      res.end('Bad request');

      return;
    }

    let file = path.join(this.webroot, path.resolve('.', pathname));

    if (file.match(/__DEV__\.js$/)) {
      const clientScript = this.getClientScript();
      const etag = `W/"${clientScript.length.toString(16)}"`;

      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304);
        res.end();

        return;
      }

      res.setHeader('content-type', 'application/javascript');
      res.setHeader('etag', etag);
      res.writeHead(200);

      if (req.method === 'HEAD') {
        res.end();

        return;
      }

      res.end(clientScript);

      return;
    }

    let stats = await this.stat(file);

    if (stats?.isDirectory()) {
      file = path.join(file, 'index.html');
      stats = await this.stat(file);
    }

    if (!stats && this.spa && !pathname.includes('.')) {
      file = path.join(this.webroot, 'index.html');
      stats = await this.stat(file);
    }

    if (!stats) {
      res.setHeader('content-type', 'text/plain');
      res.writeHead(404);
      res.end('Not found');

      return;
    }

    const etag = `W/"${stats.size.toString(16)}-${stats.mtimeMs.toString(16)}"`;

    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304);
      res.end();

      return;
    }

    // Open before sending headers so read errors can still produce a 500
    const handle = await fs.promises.open(file);

    // Always close the handle ourselves; if the client is already gone,
    // pipeline fails before the read stream could auto-close it
    try {
      const contentType = mime.getType(file) ?? 'application/octet-stream';

      res.setHeader('content-type', contentType);
      res.setHeader('etag', etag);
      res.writeHead(200);

      if (req.method === 'HEAD') {
        res.end();

        return;
      }

      try {
        await stream.promises.pipeline(
          handle.createReadStream({ autoClose: false }),
          res,
          { end: false },
        );
      } catch (err) {
        // Client aborted the request (e.g. page reload); nothing to report
        if (res.destroyed) return;

        throw err;
      }

      if (path.extname(file) === '.html') {
        res.end('<script type="module" src="__DEV__.js"></script>');
      } else {
        res.end();
      }
    } finally {
      await handle.close();
    }
  }

  handleError(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    err: unknown,
  ) {
    console.error(`${req.method} ${req.url} - ${err}`);

    if (res.headersSent) {
      res.destroy();
    } else {
      res.setHeader('content-type', 'text/plain');
      res.writeHead(500);
      res.end('Internal server error');
    }
  }

  async startWatching() {
    this.fileWatcher = fs.watch(this.webroot, { recursive: true });

    this.fileWatcher.on('change', (_, filename) => {
      if (typeof filename === 'string') {
        const url = '/' + filename.split(path.sep).join('/');

        this.broadcast({ type: 'change', url });
      }
    });

    this.fileWatcher.on('error', (err) => {
      console.error(`File watcher error, live reload disabled - ${err}`);
    });
  }

  broadcast(message: Record<string, unknown>) {
    for (const webSocket of this.webSocketServer.clients) {
      if (webSocket.readyState === WebSocket.OPEN) {
        webSocket.send(JSON.stringify(message));
      }
    }
  }

  getClientScript() {
    return `if (!navigator.webdriver) {
      const wsProtocol = location.protocol === 'http:' ? 'ws://' : 'wss://';
      const socket = new WebSocket(wsProtocol + location.host);

      const hotURLs = new Set();

      socket.addEventListener('message', (message) => {
        if (!message.data) return;

        const data = JSON.parse(message.data);

        if (hotURLs.has(data.url)) {
          return;
        }

        if (hotURLs.size === 0) {
          setTimeout(() => hotURLs.clear(), 50);
        }

        hotURLs.add(data.url);

        let reload = true;

        // Hot reload stylesheets
        document.querySelectorAll('link[rel=stylesheet]').forEach((el) => {
          const href = untaintURL(el.getAttribute('href'));

          if (matchesURL(href, data.url)) {
            reload = false;

            el.setAttribute('href', taintURL(href));
          }
        });

        // Hot reload images
        const refetchImages = new Map();

        document.querySelectorAll('img').forEach(async (el) => {
          const src = el.getAttribute('src');
          const srcset = el.getAttribute('srcset');

          if (
            matchesURL(src, data.url) ||
            srcsetMatchesURL(srcset, data.url)
          ) {
            reload = false;

            let promise = refetchImages.get(data.url);

            if (!promise) {
              promise = fetch(data.url, { cache: 'reload' });
              refetchImages.set(data.url, promise);
            }

            await promise;

            if (src) el.setAttribute('src', src);
            if (srcset) el.setAttribute('srcset', srcset);
          }
        });

        // Otherwise, reload page
        if (reload) {
          location.reload();
        }
      });

      socket.addEventListener('open', () => {
        console.info('Development server connected');
      });

      socket.addEventListener('close', () => {
        console.warn('Development server disconnected');
      });
    }

    function srcsetMatchesURL(srcset, target) {
      if (!srcset) return false;

      return srcset
        .split(',')
        .some((candidate) => matchesURL(candidate.trim().split(/\\s+/)[0], target));
    }

    function matchesURL(candidate, target) {
      if (!candidate) return false;

      try {
        const resolved = new URL(candidate, location.href);

        return (
          resolved.origin === location.origin &&
          decodeURIComponent(resolved.pathname) === target
        );
      } catch {
        return false;
      }
    }

    function taintURL(url) {
      if (url?.includes("?")) {
        return url + '&t=' + Math.random();
      } else {
        return url + '?t=' + Math.random();
      }
    }

    function untaintURL(url) {
      return url?.replace(/[?&]t=[\\d.]+/, '');
    }`;
  }

  async stat(file: string) {
    return fs.promises.stat(file).catch(() => null);
  }

  async close() {
    if (this.fileWatcher) this.fileWatcher.close();

    for (const webSocket of this.webSocketServer.clients) {
      webSocket.terminate();
    }

    await Promise.all([
      new Promise<void>((resolve, reject) =>
        this.server.close((err) => (err ? reject(err) : resolve())),
      ),
      new Promise<void>((resolve, reject) =>
        this.webSocketServer.close((err) => (err ? reject(err) : resolve())),
      ),
    ]);
  }
}
