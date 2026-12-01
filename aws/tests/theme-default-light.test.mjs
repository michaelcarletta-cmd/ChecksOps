import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const source = fs.readFileSync(path.join(ROOT, 'src/hooks/useTheme.tsx'), 'utf8');

test('a browser with no saved choice opens the platform in light mode', () => {
  assert.match(source, /export const DEFAULT_THEME: ThemeMode = "light";/);
  assert.match(source, /return DEFAULT_THEME;/);
  assert.match(source, /theme: DEFAULT_THEME,/);
});

test('only an explicit choice is stored, under a key the old dark default never wrote', () => {
  assert.match(source, /export const THEME_STORAGE_KEY = "checksops-theme-choice";/);
  // The old key was written on every load, so reading it would keep everyone on dark.
  assert.doesNotMatch(source, /getItem\("checksops-theme"\)|= "checksops-theme";/);
  const effect = source.slice(source.indexOf('useEffect(() => {'), source.indexOf('}, [theme]);'));
  assert.ok(effect.includes('root.classList.add(theme)'));
  assert.ok(!effect.includes('setItem'), 'applying the theme must not record it as a choice');
  const writes = source.match(/storeThemeChoice\(/g) || [];
  assert.equal(writes.length, 3, 'one definition, one call in setTheme, one in toggleTheme');
});

test('the theme switch still flips between light and dark', () => {
  assert.match(source, /prev === "dark" \? "light" : "dark"/);
  const toggle = fs.readFileSync(path.join(ROOT, 'src/components/ThemeToggle.tsx'), 'utf8');
  assert.match(toggle, /onClick=\{toggleTheme\}/);
});
