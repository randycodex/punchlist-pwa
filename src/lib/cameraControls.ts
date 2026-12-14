type Point = { x: number; y: number };
type Controls = {
  zoom?: number;
  torch?: boolean;
  focusMode?: string;
  pointsOfInterest?: Point[];
};
type Capabilities = {
  zoom?: { min: number; max: number; step?: number };
  torch?: boolean | boolean[];
  focusMode?: string[];
  pointsOfInterest?: boolean;
};

// Mirror centered object-fit: cover, then apply only the zoom left over after camera zoom.
export function frameCrop(width: number, height: number, viewWidth: number, viewHeight: number, zoom: number) {
  const scale = Math.max(viewWidth / width, viewHeight / height) * zoom;
  const w = scale ? viewWidth / scale : width;
  const h = scale ? viewHeight / scale : height;
  return { x: (width - w) / 2, y: (height - h) / 2, width: w, height: h };
}

export function focusPoint(crop: ReturnType<typeof frameCrop>, width: number, height: number, point: Point) {
  return { x: (crop.x + point.x * crop.width) / width, y: (crop.y + point.y * crop.height) / height };
}

export function createCameraControls(track: MediaStreamTrack, supportsPoints: boolean) {
  let caps: Capabilities = {};
  try { caps = track.getCapabilities?.() as Capabilities ?? {}; } catch { /* Preview still works. */ }
  const settings = () => {
    try { return track.getSettings?.() as Controls ?? {}; } catch { return {} as Controls; }
  };
  const base = settings().zoom ?? 1;
  const range = caps.zoom;
  let useCameraZoom = !!range && range.max > base && base > 0 && settings().zoom !== undefined;
  const modes = caps.focusMode ?? [];
  const auto = modes.includes('continuous') ? 'continuous' : modes.includes('single-shot') ? 'single-shot' : undefined;
  let applied: Controls = {};
  let queue = Promise.resolve();
  let stopped = false;
  let revision = 0;

  // Applying constraints replaces previous controls on some devices. Serialize changes
  // and retain successful settings so zoom, focus and the flashlight can coexist.
  function update(change: Controls, current = () => true) {
    const task = queue.then(async () => {
      if (stopped || !current()) return false;
      const next = { ...applied, ...change };
      try {
        await track.applyConstraints({ advanced: [next as MediaTrackConstraintSet] });
        if (stopped) return false;
        applied = next;
        return true;
      } catch { return false; }
    });
    queue = task.then(() => {});
    return task;
  }
  if (auto) void update({ focusMode: auto });
  const canFocus = Boolean(auto && (caps.pointsOfInterest ?? supportsPoints));
  return {
    canFocus,
    hasTorch: Array.isArray(caps.torch) ? caps.torch.includes(true) && caps.torch.includes(false) : caps.torch === true,
    stop() { stopped = true; },
    async torch(enabled: boolean) {
      return await update({ torch: enabled }) && (settings().torch ?? enabled) === enabled;
    },
    async focus(point: Point) {
      if (!canFocus || !await update({ pointsOfInterest: [point], focusMode: auto })) return false;
      const actual = settings().pointsOfInterest?.[0];
      return !actual || Math.hypot(actual.x - point.x, actual.y - point.y) < 0.05;
    },
    async zoom(factor: number) {
      const id = ++revision;
      if (range && useCameraZoom) {
        const step = range.step || 0.01;
        const value = Math.min(range.max, base * factor);
        const target = factor === 1 ? base : Math.max(base, range.min + Math.floor((value - range.min) / step + 1e-6) * step);
        const ok = await update({ zoom: target }, () => id === revision);
        if (id !== revision || stopped) return null;
        if (!ok && (settings().zoom ?? base) === base) useCameraZoom = false;
      }
      // Browsers may silently ignore advanced constraints. Trust the readback.
      const hardware = base > 0 ? (settings().zoom ?? base) / base : 1;
      const digital = hardware > 0 ? Math.max(1, factor / hardware) : factor;
      return { factor: Math.max(factor, hardware), digital };
    },
  };
}
