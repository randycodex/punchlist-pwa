import { afterEach, expect, it, vi } from 'vitest';
import { createCameraControls, focusPoint, frameCrop } from '@/lib/cameraControls';
import { createScaledImageData } from '@/lib/photoPayload';

afterEach(() => vi.unstubAllGlobals());

function camera(behavior: 'apply' | 'ignore' | 'reject' = 'apply') {
  const settings = { zoom: 1, torch: false };
  const applyConstraints = vi.fn(async ({ advanced: [controls] }) => {
    if (behavior === 'reject') throw new Error('Unsupported');
    if (behavior === 'apply') Object.assign(settings, controls);
  });
  const track = {
    getCapabilities: () => ({ zoom: { min: 1, max: 2, step: 0.1 }, torch: true, focusMode: ['continuous'] }),
    getSettings: () => settings,
    applyConstraints,
  } as unknown as MediaStreamTrack;
  return { controls: createCameraControls(track, true), settings, applyConstraints };
}

it('combines camera zoom with only the remaining crop, preserving flashlight and autofocus', async () => {
  const { controls, settings } = camera();
  expect(await controls.torch(true)).toBe(true);
  expect(await controls.zoom(3)).toEqual({ factor: 3, digital: 1.5 });
  expect(await controls.focus({ x: 0.4, y: 0.5 })).toBe(true);
  expect(settings).toMatchObject({ zoom: 2, torch: true, focusMode: 'continuous', pointsOfInterest: [{ x: 0.4, y: 0.5 }] });
  expect(await controls.zoom(1)).toEqual({ factor: 1, digital: 1 });
  expect(settings.zoom).toBe(1);
});

it.each(['ignore', 'reject'] as const)('uses digital zoom when browser behavior is %s', async behavior => {
  const { controls } = camera(behavior);
  expect(await controls.zoom(2)).toEqual({ factor: 2, digital: 2 });
  expect(await controls.zoom(1)).toEqual({ factor: 1, digital: 1 });
});

it('uses only crop controls when capabilities are missing', async () => {
  const controls = createCameraControls({} as MediaStreamTrack, false);
  expect(controls.canFocus).toBe(false);
  expect(controls.hasTorch).toBe(false);
  expect(await controls.zoom(2.5)).toEqual({ factor: 2.5, digital: 2.5 });
});

it('coalesces rapid gestures and cancels queued changes on close', async () => {
  const { controls, settings, applyConstraints } = camera();
  await Promise.all([controls.zoom(1.2), controls.zoom(1.5), controls.zoom(2)]);
  expect(settings.zoom).toBe(2);
  expect(applyConstraints).toHaveBeenCalledTimes(2);
  const queued = controls.zoom(1);
  controls.stop();
  expect(await queued).toBeNull();
  expect(settings.zoom).toBe(2);
});

it('matches centered cover preview, focus coordinates, saved frame and thumbnail', () => {
  const crop = frameCrop(1920, 1080, 400, 800, 2);
  expect(crop).toEqual({ x: 825, y: 270, width: 270, height: 540 });
  expect(focusPoint(crop, 1920, 1080, { x: 0, y: 1 })).toEqual({ x: 825 / 1920, y: 0.75 });
  const drawImage = vi.fn();
  vi.stubGlobal('document', { createElement: () => ({
    getContext: () => ({ drawImage }), toDataURL: () => 'data:image/jpeg;base64,AA==',
  }) });
  const video = {} as HTMLVideoElement;
  for (const size of [1280, 360]) createScaledImageData(video, crop.width, crop.height, size, 0.72, crop);
  expect(drawImage.mock.calls).toEqual([
    [video, 825, 270, 270, 540, 0, 0, 270, 540],
    [video, 825, 270, 270, 540, 0, 0, 180, 360],
  ]);
});
