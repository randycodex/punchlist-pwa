import { afterEach, expect, it, vi } from 'vitest';
import { uploadConcurrency, waitingForWifi } from '@/lib/syncNetwork';

afterEach(() => { vi.unstubAllGlobals(); });

it('keeps cellular uploads enabled by default and limits weak networks', () => {
  vi.stubGlobal('localStorage', { getItem: () => null });
  const connection = { type: 'cellular', effectiveType: '4g', saveData: false };
  vi.stubGlobal('navigator', { connection });
  expect(waitingForWifi()).toBe(false);
  expect(uploadConcurrency(4)).toBe(2);
  connection.effectiveType = '2g';
  expect(uploadConcurrency(4)).toBe(1);
  connection.type = 'wifi';
  connection.effectiveType = '4g';
  expect(uploadConcurrency(4)).toBe(4);
  connection.saveData = true;
  expect(uploadConcurrency(4)).toBe(1);
});

it('respects Wi-Fi preference through network transitions', () => {
  vi.stubGlobal('localStorage', { getItem: () => 'true' });
  const connection = { type: 'cellular' };
  vi.stubGlobal('navigator', { connection });
  expect(waitingForWifi()).toBe(true);
  connection.type = 'wifi';
  expect(waitingForWifi()).toBe(false);
});
