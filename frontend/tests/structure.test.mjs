import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

test('manifest entries, popup assets and worker module graph resolve after relocation', () => {
  const root = new URL('../../extension/', import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL('manifest.json', root), 'utf8'));
  const popup = new URL(manifest.action.default_popup, root);
  assert.ok(existsSync(popup));
  const html = readFileSync(popup, 'utf8');
  for (const [, asset] of html.matchAll(/(?:src|href)="([^"#]+\.(?:js|css))"/g)) {
    assert.ok(existsSync(new URL(asset, popup)), asset);
  }
  const visited = new Set();
  function visit(url) {
    if (visited.has(url.href)) return;
    visited.add(url.href);
    assert.ok(existsSync(url), url.href);
    for (const [, dependency] of readFileSync(url, 'utf8').matchAll(/from\s+['"](\.[^'"]+\.js)['"]/g)) {
      visit(new URL(dependency, url));
    }
  }
  visit(new URL(manifest.background.service_worker, root));
  assert.ok(visited.has(new URL('delivery/live-page.js', root).href));
  assert.ok(visited.has(new URL('verification/chat-identity-page.js', root).href));
});
