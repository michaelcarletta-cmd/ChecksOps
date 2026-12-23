// Messages (toasts) sit at the top of the screen, clear quickly and cannot get stuck. Sonner pauses its own timer while the
// pointer is over a toast; on a touch screen one tap counts as "over" and never ends, so toasts stayed for good.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { toast as sonner } from 'sonner';
import { createToastExpiry, toastLifetime, ERROR_TOAST_DURATION_MS, TOAST_DURATION_MS } from '../../src/lib/toastTiming.ts';
import { toast } from '../../src/hooks/use-toast.ts';

const TOASTER = readFileSync(new URL('../../src/components/ui/sonner.tsx', import.meta.url), 'utf8');

test('messages are short, errors a little longer, and a chosen time is kept', () => {
  assert.equal(TOAST_DURATION_MS, 3000);
  assert.equal(ERROR_TOAST_DURATION_MS, 5000);
  assert.equal(toastLifetime({ id: 1 }), 3000);
  assert.equal(toastLifetime({ id: 1, type: 'error' }), 5000);
  assert.equal(toastLifetime({ id: 1, type: 'error', duration: 30000 }), 30000);
  assert.equal(toastLifetime({ id: 1, duration: Infinity }), null);
  assert.equal(toastLifetime({ id: 1, type: 'loading' }), null);
  const before = sonner.getHistory().length;
  toast({ title: 'Saved' });
  toast({ title: 'Not saved', variant: 'destructive' });
  toast({ title: 'Read this', duration: 9000 });
  assert.deepEqual(sonner.getHistory().slice(before).map((t) => t.duration), [3000, 5000, 9000]);
});

test('every toast is closed on time by its own timer; an update starts again; loading waits', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const closed = [];
    const expiry = createToastExpiry((id) => closed.push(id));
    const saved = { id: 'saved' };
    const failed = { id: 'failed', type: 'error' };
    const busy = { id: 'busy', type: 'loading' };
    expiry.sync([failed, saved, busy]);
    mock.timers.tick(2000);
    expiry.sync([failed, saved, busy]); // A re-render does not restart the time.
    mock.timers.tick(1000);
    assert.deepEqual(closed, ['saved']);
    const done = { id: 'busy', type: 'success' };
    expiry.sync([failed, done]);
    mock.timers.tick(2000);
    assert.deepEqual(closed, ['saved', 'failed']);
    mock.timers.tick(1000);
    assert.deepEqual(closed, ['saved', 'failed', 'busy']);
    expiry.sync([{ id: 'gone' }]);
    expiry.sync([]); // Closed by a tap: its timer goes with it.
    expiry.sync([{ id: 'left' }]);
    expiry.clear();
    mock.timers.tick(60000);
    assert.deepEqual(closed, ['saved', 'failed', 'busy']);
  } finally {
    mock.timers.reset();
  }
});

test('the toaster is at the top below the status bar, times touch screens itself, and a tap closes a toast', () => {
  assert.match(TOASTER, /position="top-center"/);
  assert.match(TOASTER, /top: "calc\(0\.75rem \+ var\(--app-safe-top, 0px\)\)"/);
  assert.match(TOASTER, /mobileOffset=\{TOP_OFFSET\}/);
  assert.match(TOASTER, /if \(!canHover\(\)\) expiry\.sync\(toasts\);/);
  assert.match(TOASTER, /addEventListener\("click", onClick\)/);
  assert.match(TOASTER, /duration: data\?\.duration \?\? ERROR_TOAST_DURATION_MS/);
});
