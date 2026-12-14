import { useCallback, useRef, useState, type PointerEvent } from 'react';
import { createCameraControls, focusPoint, frameCrop } from '@/lib/cameraControls';

type Pointer = { x: number; y: number };
const initial = { factor: 1, digital: 1 };

export function useCameraControls() {
  const controller = useRef<ReturnType<typeof createCameraControls> | null>(null);
  const [zoom, setZoom] = useState(initial);
  const [changing, setChanging] = useState(false);
  const [canFocus, setCanFocus] = useState(false);
  const [target, setTarget] = useState<Pointer | null>(null);
  const [focusUnavailable, setFocusUnavailable] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pointers = useRef(new Map<number, Pointer>());
  const tap = useRef<Pointer | null>(null);
  const pinch = useRef<{ distance: number; factor: number } | null>(null);
  const factor = useRef(1);
  const digital = useRef(1);

  const stop = useCallback(() => {
    controller.current?.stop();
    controller.current = null;
    pointers.current.clear();
    pinch.current = tap.current = null;
    if (timer.current) clearTimeout(timer.current);
  }, []);

  const start = useCallback((track: MediaStreamTrack) => {
    const supported = navigator.mediaDevices.getSupportedConstraints?.() as { pointsOfInterest?: boolean } | undefined;
    const controls = createCameraControls(track, !!supported?.pointsOfInterest);
    controller.current = controls;
    factor.current = digital.current = 1;
    setZoom(initial);
    setChanging(false);
    setTarget(null);
    setFocusUnavailable(false);
    setCanFocus(controls.canFocus);
    return controls.hasTorch;
  }, []);

  const crop = useCallback((video: HTMLVideoElement) => frameCrop(
    video.videoWidth, video.videoHeight, video.clientWidth || video.videoWidth,
    video.clientHeight || video.videoHeight, digital.current
  ), []);

  async function changeZoom(value: number) {
    const controls = controller.current;
    if (!controls) return;
    const next = Math.max(1, Math.min(3, Math.round(value * 100) / 100));
    if (next === factor.current) return;
    factor.current = next;
    setChanging(true);
    setTarget(null);
    const result = await controls.zoom(next);
    if (controller.current !== controls || !result || factor.current !== next) return;
    digital.current = result.digital;
    factor.current = result.factor;
    setZoom(result);
    setChanging(false);
  }

  function distance() {
    const [a, b] = pointers.current.values();
    return Math.hypot(a.x - b.x, a.y - b.y);
  }
  function down(event: PointerEvent<HTMLVideoElement>) {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const point = { x: event.clientX, y: event.clientY };
    pointers.current.set(event.pointerId, point);
    tap.current = pointers.current.size === 1 ? point : null;
    if (pointers.current.size === 2) pinch.current = { distance: Math.max(1, distance()), factor: factor.current };
  }
  function move(event: PointerEvent<HTMLVideoElement>) {
    if (!pointers.current.has(event.pointerId)) return;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (tap.current && Math.hypot(event.clientX - tap.current.x, event.clientY - tap.current.y) > 10) tap.current = null;
    if (pinch.current && pointers.current.size === 2) {
      void changeZoom(pinch.current.factor * distance() / pinch.current.distance);
    }
  }
  function end(event: PointerEvent<HTMLVideoElement>) {
    if (!pointers.current.delete(event.pointerId)) return;
    const isTap = tap.current && event.type === 'pointerup';
    tap.current = pinch.current = null;
    const controls = controller.current;
    const video = event.currentTarget;
    if (!isTap || !controls || !canFocus || changing || !video.videoWidth) return;
    const rect = (video.parentElement ?? video).getBoundingClientRect();
    const point = { x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height };
    if (timer.current) clearTimeout(timer.current);
    setTarget(point);
    timer.current = setTimeout(() => setTarget(null), 900);
    void controls.focus(focusPoint(crop(video), video.videoWidth, video.videoHeight, point)).then(ok => {
      if (controller.current === controls && !ok) {
        setTarget(null);
        setCanFocus(false);
        setFocusUnavailable(true);
      }
    });
  }
  return {
    start, stop, crop, zoom, changing, changeZoom, canFocus, target, focusUnavailable,
    torch: (enabled: boolean) => controller.current?.torch(enabled),
    gestures: { onPointerDown: down, onPointerMove: move, onPointerUp: end, onPointerCancel: end, onLostPointerCapture: end },
  };
}
