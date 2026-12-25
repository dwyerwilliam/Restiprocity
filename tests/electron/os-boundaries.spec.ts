import fs from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { TLSSocket } from 'node:tls';
import { type ElectronApplication, type Page } from 'playwright';
import { closeApp, expect, launchApp, test } from './fixtures/electronApp';

async function withApp(run: (context: { app: ElectronApplication; page: Page; dir: string }) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'restiprocity-os-'));
  let app: ElectronApplication | undefined;
  try {
    app = await launchApp({ args: ['.'], cwd: path.resolve(__dirname, '../..'), env: { ...process.env, RESTIPROCITY_TEST_USER_DATA: dir } });
    const page = await app.firstWindow();
    await page.waitForFunction(() => typeof window.api?.collectionList === 'function', undefined, { timeout: 60_000 });
    await run({ app, page, dir });
  } finally {
    if (app) await closeApp(app);
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('a server that asks for a client certificate never gets one picked from the system store', async () => {
  const tls = path.join(__dirname, 'fixtures', 'tls');
  const presented: boolean[] = [];
  const server = https.createServer({
    key: await fs.readFile(path.join(tls, 'restiprocity-test.key.pem')),
    cert: await fs.readFile(path.join(tls, 'restiprocity-test.cert.pem')),
    requestCert: true,
    rejectUnauthorized: false,
  }, (request, response) => {
    presented.push(Object.keys((request.socket as TLSSocket).getPeerCertificate() ?? {}).length > 0);
    // Without a type the app would offer the response as a download and wait on the Save dialog.
    response.setHeader('Content-Type', 'text/plain');
    response.end('no certificate needed');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await withApp(async ({ app, page }) => {
      // Electron offers this event only when the store holds a matching certificate, so the choice is put to the app here.
      const answer = await app.evaluate(({ app: electronApp }) => {
        let prevented = false;
        const answers: unknown[][] = [];
        electronApp.emit('select-client-certificate', { preventDefault: () => { prevented = true; } }, null,
          'https://api.restiprocity.test/', [{ subjectName: 'user' }], (...args: unknown[]) => { answers.push(args); });
        return { prevented, answers };
      });
      expect(answer).toEqual({ prevented: true, answers: [[]] });

      const now = Date.now();
      const result = await page.evaluate(request => window.api.sendRequest({ operationId: 'client-cert', request }), {
        id: 'client-cert', name: 'client-cert', method: 'GET' as const, url: `https://127.0.0.1:${(server.address() as AddressInfo).port}/`,
        headers: [], parameters: [], body: { type: 'none' as const }, auth: { type: 'none' as const },
        settings: { followRedirect: true, timeout: 5000, allowInsecureCertificates: true, cookiesEnabled: false }, scripts: {}, createdAt: now, updatedAt: now,
      });
      expect(result.kind).toBe('response');
      expect(presented).toEqual([false]);
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('cURL import reads the clipboard, and a failed clipboard write is reported instead of a copy', async () => withApp(async ({ app, page }) => {
  // The system clipboard is replaced in the main process, so the shared desktop clipboard is not touched.
  await app.evaluate(({ clipboard }) => {
    clipboard.readText = async () => "  curl -X POST 'https://api.restiprocity.test/items' -H 'X-Test: one'  ";
    clipboard.writeText = async () => { throw new Error('The clipboard is busy.'); };
  });
  const imported = await page.evaluate(() => window.api.importCurlFromClipboard());
  expect(imported).toMatchObject({ method: 'POST', url: 'https://api.restiprocity.test/items' });
  const copied = await page.evaluate(request => window.api.copyRequestAsCurl({ request }), imported);
  expect(copied).toEqual({ copied: false, message: 'The clipboard is busy.' });
}));

test('the import dialog returns to the folder used last', async () => withApp(async ({ app, page, dir }) => {
  const file = path.join(dir, 'not-a-collection.json');
  await fs.writeFile(file, '{}');
  await app.evaluate(({ dialog }, chosen) => {
    (globalThis as any).__openPaths = [];
    dialog.showOpenDialog = (async (...args: any[]) => {
      (globalThis as any).__openPaths.push(args.at(-1).defaultPath ?? null);
      return { canceled: false, filePaths: [chosen] };
    }) as typeof dialog.showOpenDialog;
  }, file);
  await page.evaluate(() => window.api.importCollectionFile());
  await page.evaluate(() => window.api.importCollectionFile());
  expect(await app.evaluate(() => (globalThis as any).__openPaths)).toEqual([null, dir]);
}));
