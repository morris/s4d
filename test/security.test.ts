import { expect, test } from '@playwright/test';
import * as fs from 'node:fs';
import * as net from 'node:net';
import { DevServer } from '../src/index.js';

let devServer: DevServer;
let baseURL: string;
let port: number;

test.beforeAll(async () => {
  devServer = new DevServer({ webroot: 'test/fixture', port: 0 });
  await devServer.start();
  baseURL = devServer.getBaseURL();
  port = Number(new URL(baseURL).port);
});

test.afterAll(async () => {
  await devServer.close();
});

test('Decodes percent-encoded paths', async () => {
  const res = await fetch(`${baseURL}/spa%20ce.html`);
  expect(res.status).toBe(200);
  expect(await res.text()).toMatch('jam');

  const res2 = await fetch(`${baseURL}/${encodeURIComponent('ümlaut.txt')}`);
  expect(res2.status).toBe(200);
  expect(await res2.text()).toMatch('non-ascii');
});

test('Responds 500 and stays up when a file cannot be read', async () => {
  await fs.promises.chmod('test/fixture/unreadable.txt', 0o000);

  try {
    const res = await fetch(`${baseURL}/unreadable.txt`);
    expect(res.status).toBe(500);

    const res2 = await fetch(`${baseURL}/spa%20ce.html`);
    expect(res2.status).toBe(200);
  } finally {
    await fs.promises.chmod('test/fixture/unreadable.txt', 0o644);
  }
});

test('Responds 400 and stays up on an invalid request target', async () => {
  const response = await rawRequest(port, 'GET http://[ HTTP/1.1');
  expect(response).toMatch(/^HTTP\/1\.1 400/);

  const res = await fetch(`${baseURL}/index.html`);
  expect(res.status).toBe(200);
});

test('Responds 400 on malformed percent-encoding', async () => {
  const res = await fetch(`${baseURL}/%E0%A4%A`);
  expect(res.status).toBe(400);
});

test('Does not serve files outside the webroot', async () => {
  for (const target of [
    `/../security.test.ts`,
    `/%2e%2e/security.test.ts`,
    `/..%2Fsecurity.test.ts`,
    `/%2E%2E%2Fsecurity.test.ts`,
  ]) {
    const response = await rawRequest(port, `GET ${target} HTTP/1.1`);
    expect(response, target).not.toContain('outside');
    expect(response, target).toMatch(/^HTTP\/1\.1 404/);
  }
});

function rawRequest(port: number, requestLine: string) {
  return new Promise<string>((resolve, reject) => {
    const socket = net.connect(port, 'localhost', () => {
      socket.write(
        `${requestLine}\r\nHost: localhost\r\nConnection: close\r\n\r\n`,
      );
    });
    let data = '';
    socket.on('data', (chunk) => (data += chunk));
    socket.on('end', () => resolve(data));
    socket.on('error', reject);
  });
}
